import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, publicConfig, saveConfig } from './config.js';
import { getWhatsAppState, refreshGroups, resetWhatsApp, sendToGroup } from './whatsapp.js';
import { changesMessage, webuntisConfigured } from './webuntis.js';
import { normalizeServer, searchSchools } from './schoolsearch.js';
import { scheduleDailyPost } from './scheduler.js';
import { COMMANDS } from './commands.js';
import {
  teamsStatus, startDeviceLogin, startBrowserLogin, handleBrowserCallback,
  deriveRedirectUri, validateRedirectUri, disconnectTeams, searchTeamsFiles,
} from './teams.js';
import * as logger from './logger.js';
import { getInstanceWarning } from './lock.js';
import { createCsrfToken, checkCsrf } from './csrf.js';
import { loadUploads, publicUpload, saveUpload, deleteUpload, getUpload, MAX_UPLOAD_BYTES } from './uploads.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function startDashboard(port) {
  const app = express();
  app.disable('x-powered-by');

  // Sicherheits-Header + kein Caching für API-Antworten (QR/Config/Logs).
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Dashboard darf nur von der eigenen Projekt-Website eingebettet werden
      // (iframe auf klassenbot.vercel.app), sonst nirgends (Clickjacking-Schutz).
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self' https://klassenbot.vercel.app",
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });

  // Health-Check ohne Login (Keep-Alive). Verrät nur "läuft".
  app.get('/health', (req, res) => res.json({ ok: true }));

  // Passwortschutz. Ohne DASHBOARD_PASSWORD bindet das Dashboard nur an
  // 127.0.0.1 (lokal/Cloud Shell) – nie offen ins Netz.
  // Login: Benutzername egal (z. B. "admin"), Passwort = DASHBOARD_PASSWORD.
  const dashPassword = process.env.DASHBOARD_PASSWORD || '';
  const authFailures = new Map(); // ip -> {count, resetAt}
  if (dashPassword) {
    app.use((req, res, next) => {
      // Microsoft leitet den Browser nach dem Teams-Browser-Login hierher
      // zurück – ohne Dashboard-Login. Geschützt wird der Callback durch
      // den einmaligen, serverseitigen State + PKCE (siehe teams.js),
      // nicht durch das Dashboard-Passwort. Danach geht es per Redirect
      // aufs Dashboard, wo das Passwort wieder verlangt wird.
      if (req.method === 'GET' && req.path === '/api/teams/callback') return next();
      if (req.method === 'GET' && /^\/files\/[a-f0-9]{32}$/.test(req.path)) return next(); // unratbare ID = Download-Zugang für die Klasse
      const ip = req.ip || req.socket.remoteAddress || '?';
      const rec = authFailures.get(ip);
      if (rec && rec.count >= 20 && Date.now() < rec.resetAt) {
        return res.status(429).send('Zu viele Fehlversuche. Bitte 5 Minuten warten.');
      }
      const header = req.headers.authorization || '';
      const [scheme, encoded] = header.split(' ');
      if (scheme?.toLowerCase() === 'basic' && encoded) {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        if (colon >= 0 && timingSafeEqualStr(decoded.slice(colon + 1), dashPassword)) {
          authFailures.delete(ip);
          return next();
        }
      }
      const now = Date.now();
      if (authFailures.size > 1000) { // Speicher-Deckel gegen IP-Flutung
        for (const [k, v] of authFailures) if (now >= v.resetAt) authFailures.delete(k);
        if (authFailures.size > 1000) authFailures.clear();
      }
      if (!rec || now >= rec.resetAt) authFailures.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
      else rec.count++;
      if (authFailures.get(ip).count === 5) logger.warn(`Dashboard: 5 falsche Login-Versuche von ${ip}.`);
      res.set('WWW-Authenticate', 'Basic realm="Klassen-Bot"');
      return res.status(401).send('Login erforderlich');
    });
    logger.info('Dashboard-Passwortschutz aktiv (DASHBOARD_PASSWORD).');
  } else {
    logger.warn('Dashboard OHNE Passwort – nur über localhost erreichbar. Für öffentliches Hosting DASHBOARD_PASSWORD setzen!');
  }

  // CSRF-Schutz: Token (in die Seite eingebettet, Frontend schickt es als
  // X-CSRF-Token mit) + Origin-Check mit X-Forwarded-Host, damit das
  // Dashboard auch hinter Proxys wie Google Cloud Shell Web Preview
  // funktioniert (Origin = *.cloudshell.dev, Host = 127.0.0.1:3000).
  // Cross-Site-POSTs ohne Token bleiben abgelehnt. Details: src/csrf.js.
  const csrfToken = createCsrfToken();
  app.use((req, res, next) => {
    if (req.method !== 'POST') return next();
    const result = checkCsrf(req.headers, csrfToken);
    if (!result.ok) {
      return res.status(403).json({ ok: false, error: result.error });
    }
    next();
  });

  app.post('/api/uploads', express.raw({ type: '*/*', limit: MAX_UPLOAD_BYTES }), (req, res) => {
    try {
      const dec = (v) => { try { return decodeURIComponent(String(v || '')); } catch { return ''; } };
      const up = saveUpload(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), {
        filename: dec(req.headers['x-filename']), subject: dec(req.headers['x-subject']),
        date: dec(req.headers['x-date']), title: dec(req.headers['x-title']),
      });
      res.json({ ok: true, upload: up });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.use(express.json({ limit: '16kb' }));

  // Dashboard-Seite mit eingebettetem CSRF-Token ausliefern (statt statisch).
  let indexHtml = null;
  try {
    indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  } catch (e) {
    logger.error(`Dashboard-Seite konnte nicht gelesen werden: ${e.message}`);
  }
  const serveIndex = (req, res, next) => {
    if (!indexHtml) return next();
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.send(indexHtml.replaceAll('__CSRF_TOKEN__', csrfToken));
  };
  app.get('/', serveIndex);
  app.get('/index.html', serveIndex);
  app.use(express.static(publicDir));

  app.get('/api/status', (req, res) => {
    const whatsapp = getWhatsAppState();
    // QR-Bild ist der größte Polling-Brocken: unverändert -> weglassen,
    // das Dashboard behält sein Bild (Abgleich über qrHash).
    if (whatsapp.qrHash && req.query.qrHash === whatsapp.qrHash) {
      whatsapp.qrDataUrl = null;
      whatsapp.qrUnchanged = true;
    }
    res.json({
      whatsapp,
      config: publicConfig(),
      webuntisConfigured: webuntisConfigured(),
      teams: {
        ...teamsStatus(),
        // Redirect-URI für den Browser-Login, aus dieser Anfrage abgeleitet
        // (Proxy-aware). Das Frontend zeigt stattdessen seine eigene
        // location.origin, falls die genauer ist als die Server-Sicht.
        redirectUri: deriveRedirectUri(req.headers, getConfig().teams.redirectUri, port),
      },
      // Befehlsliste ist statisch: nur beim ersten Laden mitschicken.
      ...(req.query.commands === '0' ? {} : { commands: COMMANDS }),
      instanceWarning: getInstanceWarning(),
      // Fallback, falls die Seite aus einem alten Cache kam: Frontend
      // übernimmt das Token aus dem Status. Cross-Site lesbar ist das
      // nicht (kein CORS), also kein Leck.
      csrfToken,
    });
  });

  app.get('/api/logs', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 300);
    res.json({ logs: logger.getLogs(limit) });
  });

  app.get('/api/untis/schools', async (req, res) => {
    if (typeof req.query.q !== 'string' || req.query.q.trim().length < 2) {
      return res.status(400).json({ ok: false, error: 'Bitte mindestens 2 Zeichen eingeben.' });
    }
    try {
      const schools = await searchSchools(req.query.q.slice(0, 100));
      res.json({ ok: true, schools });
    } catch (e) {
      const status = e.code === 'TOO_MANY' ? 400 : 502;
      res.status(status).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/config', (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return res.status(400).json({ ok: false, error: 'Ungültige Konfiguration.' });
      }
      const current = getConfig();
      // Leere Felder = unverändert (schützt gespeicherte Werte vor
      // versehentlichem Leeren durchs Dashboard, z. B. Gruppe/Schule).
      const keepIfEmpty = (section, field) => {
        const sec = patch[section];
        if (sec && typeof sec === 'object' && !Array.isArray(sec)) {
          const v = sec[field];
          if ((v === '' || v === null || v === undefined) && current[section][field]) {
            delete sec[field];
          } else if (typeof v === 'string' && field !== 'password') {
            sec[field] = v.trim();
            if (!sec[field] && current[section][field]) delete sec[field];
          }
        }
      };
      keepIfEmpty('webuntis', 'password');
      keepIfEmpty('webuntis', 'school');
      keepIfEmpty('webuntis', 'server');
      keepIfEmpty('webuntis', 'username');
      keepIfEmpty('whatsapp', 'groupJid');
      keepIfEmpty('teams', 'clientId');
      keepIfEmpty('teams', 'tenantId');
      keepIfEmpty('teams', 'redirectUri');

      // Server nur als *.webuntis.com zulassen (Credential-Schutz).
      if (patch.webuntis?.server !== undefined) {
        const normalized = normalizeServer(patch.webuntis.server);
        if (!normalized) {
          return res.status(400).json({
            ok: false,
            error: 'Server ungültig: Es muss ein Schul-Server wie "hepta.webuntis.com" sein. Bitte Schulsuche nutzen.',
          });
        }
        patch.webuntis.server = normalized;
      }
      if (patch.teams?.redirectUri !== undefined && patch.teams.redirectUri !== '') {
        const normalized = validateRedirectUri(patch.teams.redirectUri);
        if (!normalized) {
          return res.status(400).json({
            ok: false,
            error: 'Redirect-URI ungültig: https://…/api/teams/callback (http nur bei localhost).',
          });
        }
        patch.teams.redirectUri = normalized;
      }
      if (patch.whatsapp?.groupJid !== undefined &&
          patch.whatsapp.groupJid !== '' &&
          !/^\d+@g\.us$/.test(patch.whatsapp.groupJid)) {
        return res.status(400).json({ ok: false, error: 'Ungültige WhatsApp-Gruppe.' });
      }

      saveConfig(patch); // validiert Schema, wirft bei Problemen
      scheduleDailyPost();
      logger.info('Konfiguration gespeichert.');
      res.json({ ok: true, config: publicConfig() });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/groups/refresh', async (req, res) => {
    try {
      const groups = await refreshGroups();
      res.json({ ok: true, groups });
    } catch (e) {
      res.status(409).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/whatsapp/reset', async (req, res) => {
    try {
      await resetWhatsApp();
      res.json({ ok: true, whatsapp: getWhatsAppState() });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/preview', async (req, res) => {
    try {
      res.json({ ok: true, message: await changesMessage(0) });
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  let lastTestSendAt = 0;
  app.post('/api/test-send', async (req, res) => {
    if (Date.now() - lastTestSendAt < 30000) {
      return res.status(429).json({ ok: false, error: 'Bitte 30 Sekunden zwischen Testnachrichten warten.' });
    }
    try {
      const msg = await changesMessage(0);
      await sendToGroup(getConfig().whatsapp.groupJid, `🧪 *Testnachricht*\n\n${msg}`);
      lastTestSendAt = Date.now();
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  // --- Microsoft Teams ---
  const teamsWithRedirect = (req) => ({
    ...teamsStatus(),
    redirectUri: deriveRedirectUri(req.headers, getConfig().teams.redirectUri, port),
  });
  app.get('/api/teams/status', (req, res) => res.json({ ok: true, teams: teamsWithRedirect(req) }));

  // Client-ID/Tenant (und ggf. Redirect-URI-Override) aus dem Dashboard
  // übernehmen. Leere Client-ID/Tenant = unverändert; ein mitgeschickter
  // Override wird exakt übernommen (leer = Override löschen).
  const saveTeamsFields = (body) => {
    const { clientId, tenantId, redirectUriOverride } = body ?? {};
    const patch = {};
    if (typeof clientId === 'string' && clientId.trim()) patch.clientId = clientId.trim();
    if (typeof tenantId === 'string' && tenantId.trim()) patch.tenantId = tenantId.trim();
    if (typeof redirectUriOverride === 'string') {
      const override = redirectUriOverride.trim();
      if (override && !validateRedirectUri(override)) {
        throw new Error('Redirect-URI-Override ungültig: https://…/api/teams/callback (http nur bei localhost).');
      }
      patch.redirectUri = override ? validateRedirectUri(override) : '';
    }
    if (Object.keys(patch).length) saveConfig({ teams: patch });
  };

  app.post('/api/teams/connect', async (req, res) => {
    try {
      saveTeamsFields(req.body);
      const login = await startDeviceLogin();
      res.json({ ok: true, ...login, teams: teamsWithRedirect(req) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  // Browser-Login (Auth Code + PKCE): Authorize-URL zurückgeben, das
  // Frontend leitet den Browser zu Microsoft weiter. Die Redirect-URI
  // kommt aus dem Override, sonst vom Frontend (location.origin – am
  // genauesten hinter Proxys), sonst aus den Request-Headern.
  app.post('/api/teams/connect-browser', (req, res) => {
    try {
      saveTeamsFields(req.body);
      const override = getConfig().teams.redirectUri?.trim() || '';
      const fromFrontend = validateRedirectUri(req.body?.redirectUri);
      const redirectUri = override
        ? validateRedirectUri(override)
        : fromFrontend ?? deriveRedirectUri(req.headers, '', port);
      const login = startBrowserLogin(redirectUri);
      res.json({ ok: true, ...login, teams: teamsWithRedirect(req) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  // Rückleitung von Microsoft. Kein Dashboard-Passwort (siehe Auth-
  // Middleware oben), Schutz über einmaligen State + PKCE. Keine
  // Fehlerdetails/Tokens in der Redirect-URL – nur ok/error, die
  // Meldung zeigt das Dashboard aus dem Status (lastError).
  app.get('/api/teams/callback', async (req, res) => {
    const result = await handleBrowserCallback(req.query).catch((e) => {
      logger.error(`Teams-Callback-Fehler: ${e.message}`);
      return { ok: false };
    });
    res.redirect(302, result.ok ? '/?teams=ok' : '/?teams=error');
  });

  app.post('/api/teams/disconnect', (req, res) => {
    disconnectTeams();
    res.json({ ok: true, teams: teamsStatus() });
  });

  app.get('/api/teams/files', async (req, res) => {
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.slice(0, 100) : 'Schularbeit';
    try {
      const files = await searchTeamsFiles(q);
      res.json({ ok: true, files });
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/uploads', (req, res) => res.json({ ok: true, uploads: loadUploads().map(publicUpload) }));
  app.post('/api/uploads/delete', (req, res) => {
    if (!deleteUpload(String(req.body?.id || ''))) return res.status(404).json({ ok: false, error: 'Datei nicht gefunden.' });
    res.json({ ok: true, uploads: loadUploads().map(publicUpload) });
  });
  app.get('/files/:id', (req, res) => {
    const u = getUpload(req.params.id);
    if (!u) return res.status(404).send('Datei nicht gefunden.');
    res.set({ 'Content-Type': u.contentType, 'Content-Disposition': `attachment; filename="${u.name.replace(/"/g, '')}"`, 'Cache-Control': 'private, max-age=3600' });
    res.sendFile(u.file);
  });
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Nicht gefunden.' }));

  // JSON-Fehler statt HTML-Stacktraces.
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Anfrage zu groß.' });
    }
    if (err instanceof SyntaxError) {
      return res.status(400).json({ ok: false, error: 'Ungültiges JSON.' });
    }
    logger.error(`Dashboard-Fehler: ${err?.message ?? err}`);
    res.status(500).json({ ok: false, error: 'Interner Fehler.' });
  });

  const requestedHost = process.env.HOST;
  let host = requestedHost || (dashPassword ? '0.0.0.0' : '127.0.0.1');
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!isLocal && !dashPassword && process.env.ALLOW_INSECURE_DASHBOARD !== '1') {
    logger.error(
      `HOST=${host} ohne DASHBOARD_PASSWORD ist unsicher – Dashboard bindet nur an 127.0.0.1. ` +
      'Passwort setzen oder ALLOW_INSECURE_DASHBOARD=1 (nicht empfohlen).'
    );
    host = '127.0.0.1';
  }
  const server = app.listen(port, host, () => {
    logger.info(`Dashboard läuft auf http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
  server.on('error', (e) => {
    logger.error(`Dashboard konnte nicht starten (Port ${port}): ${e.message}`);
  });
  return server;
}
