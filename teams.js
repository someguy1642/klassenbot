import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig, writeJsonAtomic } from './config.js';
import * as logger from './logger.js';

/**
 * Microsoft Teams / OneDrive über Microsoft Graph.
 * Login: Device-Code-Flow ODER Browser-Login (Authorization Code + PKCE),
 * beides Public Client, kein Secret. Tokens lokal in
 * data/teams-tokens.json (600). Suche über Microsoft Search API
 * (findet auch Teams-Kanaldateien in SharePoint), Fallback Drive-Suche.
 *
 * Warum zwei Logins? Manche Schul-Tenants blockieren per Conditional
 * Access gezielt den Device-Code-Flow. Der Browser-Login läuft wie ein
 * normaler Microsoft-Login im Browser und geht dann evtl. durch.
 * Dafür muss in der Entra-App eine Redirect-URI unter der Plattform
 * „Mobile and desktop applications“ eingetragen sein (NICHT „Web“ –
 * das wäre Confidential Client und verlangte ein Secret; NICHT „SPA“ –
 * das verlangt einen Browser-Origin beim Token-Tausch).
 *
 * ACHTUNG: Viele Schul-Tenants blockieren fremde Apps / verlangen
 * Admin-Consent. Dann bleibt data/schularbeiten.json der Fallback.
 */

const TOKEN_PATH = path.join(DATA_DIR, 'teams-tokens.json');
const SCOPES = 'offline_access User.Read Files.Read.All';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FETCH_TIMEOUT = 10000;

let pendingDeviceCode = null;
let pendingBrowserLogin = null; // {state, verifier, redirectUri, tenant, clientId, expiresAt, generation}
let cachedTokens = null;
let tokensLoaded = false;
let generation = 0; // steigt bei Disconnect/Neu-Login; alte Polls werden verworfen
let refreshPromise = null;
let lastError = null;

function validTenant(v) {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) return 'organizations';
  if (/^(organizations|common|consumers)$/.test(t)) return t;
  if (/^[0-9a-fA-F-]{36}$/.test(t)) return t; // GUID
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(t)) return t; // Domain
  return null;
}

function tenant() {
  return validTenant(getConfig().teams.tenantId) ?? 'organizations';
}
function clientId() {
  return getConfig().teams.clientId?.trim() || '';
}

// ---------------------------------------------------------------------------
// Browser-Login (Authorization Code + PKCE)
// ---------------------------------------------------------------------------

export const TEAMS_CALLBACK_PATH = '/api/teams/callback';
const BROWSER_LOGIN_TTL_MS = 10 * 60 * 1000;

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** PKCE-Paar erzeugen: verifier bleibt geheim auf dem Server. (Tests) */
export function createPkcePair() {
  const verifier = base64url(crypto.randomBytes(48)); // 64 Zeichen
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier) {
  return base64url(crypto.createHash('sha256').update(String(verifier)).digest());
}

export function createLoginState() {
  return base64url(crypto.randomBytes(32));
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Redirect-URI prüfen/normalisieren. Erlaubt ist nur der eigene
 * Callback-Pfad, https überall, http nur auf Loopback (wie bei Entra).
 * Rückgabe: normalisierte URI oder null.
 */
export function validateRedirectUri(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== TEAMS_CALLBACK_PATH) return null;
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'https:') {
    // ok
  } else if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) {
    // ok – Entra erlaubt http nur für localhost/Loopback
  } else {
    return null;
  }
  return url.href;
}

function firstHeader(value) {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Redirect-URI aus der Anfrage ableiten (Proxy-aware: X-Forwarded-Host/
 * -Proto, z. B. Google Cloud Shell Web Preview / Render). Ein gesetzter
 * Override aus der Config gewinnt. Fallback: localhost mit Dashboard-Port.
 */
export function deriveRedirectUri(headers = {}, override = '', fallbackPort = 3000) {
  const fromOverride = validateRedirectUri(override);
  if (fromOverride) return fromOverride;
  const forwardedHost = String(firstHeader(headers['x-forwarded-host']) ?? '').split(',')[0].trim().toLowerCase();
  const host = forwardedHost || String(firstHeader(headers.host) ?? '').trim().toLowerCase();
  if (host && /^[a-z0-9.\-[\]:]+$/.test(host)) {
    let proto = String(firstHeader(headers['x-forwarded-proto']) ?? '').split(',')[0].trim().toLowerCase();
    if (proto !== 'https' && proto !== 'http') {
      // Hinter einem Proxy (Forwarded-Host gesetzt) ist außen praktisch
      // immer https (Cloud Shell, Render); direkt lokal http.
      proto = forwardedHost ? 'https' : 'http';
    }
    const uri = validateRedirectUri(`${proto}://${host}${TEAMS_CALLBACK_PATH}`);
    if (uri) return uri;
  }
  return `http://localhost:${fallbackPort}${TEAMS_CALLBACK_PATH}`;
}

/**
 * Microsoft-Fehler in verständliches Deutsch übersetzen.
 * (error / error_description aus Authorize-Redirect oder Token-Antwort)
 */
export function friendlyAuthError(error, description = '') {
  const text = `${error ?? ''} ${description ?? ''}`;
  if (/AADSTS65001|admin.*consent|consent.*required/i.test(text)) {
    return 'Die Schule muss der App erst zustimmen (Admin-Consent). Bitte die Schul-IT fragen – ohne Freigabe geht der Teams-Login nicht.';
  }
  if (/AADSTS53003|AADSTS50105|AADSTS53000|conditional access|keinen Zugriff|Authentifizierungsflow.*eingeschränkt/i.test(text)) {
    return 'Der Schul-Tenant blockiert diesen Login (Conditional Access). Der Browser-Login wurde ebenfalls abgelehnt – dann kann nur die Schul-IT eine Ausnahme freigeben.';
  }
  if (/AADSTS50076|AADSTS50079|multi-factor|MFA/i.test(text)) {
    return 'Microsoft verlangt eine Zwei-Faktor-Bestätigung (MFA). Bitte Browser-Login erneut starten und die MFA-Bestätigung abschließen.';
  }
  if (/AADSTS50011|redirect URI.*does not match|redirect_uri/i.test(text)) {
    return 'Die Redirect-URI ist in der Entra-App nicht (genau so) eingetragen. Bitte die im Dashboard angezeigte URI unter „Mobile and desktop applications“ eintragen und erneut versuchen.';
  }
  if (/AADSTS7000218|client_assertion|client_secret/i.test(text)) {
    return 'Die Redirect-URI steht in der Entra-App unter der falschen Plattform („Web“ verlangt ein Secret). Bitte unter „Mobile and desktop applications“ eintragen – nicht „Web“, nicht „SPA“.';
  }
  if (/AADSTS700016|application.*not found|invalid_client/i.test(text)) {
    return 'Client-ID nicht gefunden / ungültig. Bitte Client-ID im Dashboard prüfen.';
  }
  if (/AADSTS50148|code_verifier|PKCE/i.test(text)) {
    return 'PKCE-Prüfung fehlgeschlagen. Bitte Browser-Login erneut starten (Code nur einmal verwenden).';
  }
  if (/access_denied/i.test(text)) {
    return 'Login abgebrochen oder Zustimmung verweigert. Bitte erneut versuchen und zustimmen.';
  }
  const detail = String(description || error || '').trim().slice(0, 300);
  return detail
    ? `Microsoft-Login fehlgeschlagen: ${detail}`
    : 'Microsoft-Login fehlgeschlagen. Bitte erneut versuchen.';
}

function loadTokens() {
  if (tokensLoaded) return cachedTokens;
  tokensLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8').replace(/^\uFEFF/, ''));
    cachedTokens = parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      logger.error(`Teams-Tokens kaputt (${e.message}) – bitte neu verbinden.`);
      try { fs.renameSync(TOKEN_PATH, `${TOKEN_PATH}.corrupt-${Date.now()}`); } catch { /* egal */ }
    }
    cachedTokens = null;
  }
  return cachedTokens;
}

function saveTokens(tokens) {
  writeJsonAtomic(TOKEN_PATH, tokens);
  cachedTokens = tokens;
  tokensLoaded = true;
}

export function teamsStatus() {
  const t = loadTokens();
  const connected = Boolean(t?.refresh_token || (t?.access_token && t.expires_at > Date.now()));
  return {
    configured: Boolean(clientId()),
    connected,
    account: t?.account ?? null,
    lastError,
    pending: pendingDeviceCode
      ? {
          userCode: pendingDeviceCode.userCode,
          verificationUri: pendingDeviceCode.verificationUri,
          expiresAt: pendingDeviceCode.expiresAt,
        }
      : null,
    browserPending: Boolean(pendingBrowserLogin && Date.now() < pendingBrowserLogin.expiresAt),
    redirectUriOverride: getConfig().teams.redirectUri?.trim() || '',
  };
}

export function disconnectTeams() {
  generation++;
  searchCache.clear();
  cachedTokens = null;
  tokensLoaded = true;
  lastError = null;
  try { fs.unlinkSync(TOKEN_PATH); } catch { /* egal */ }
  if (pendingDeviceCode?.timer) clearTimeout(pendingDeviceCode.timer);
  pendingDeviceCode = null;
  pendingBrowserLogin = null;
  logger.info('Teams getrennt (lokal; Token bei Microsoft bleibt bis zum Ablauf gültig).');
}

export function stopTeamsPolling() {
  generation++;
  if (pendingDeviceCode?.timer) clearTimeout(pendingDeviceCode.timer);
  pendingDeviceCode = null;
  pendingBrowserLogin = null;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function requireClientId() {
  const cid = clientId();
  if (!cid) {
    throw new Error(
      'Keine Microsoft-Client-ID eingetragen. Bitte zuerst im Dashboard ' +
      'die Client-ID deiner Azure-App eintragen (Anleitung in der README).'
    );
  }
  if (validTenant(getConfig().teams.tenantId) === null) {
    throw new Error('Tenant-ID ungültig. Leer lassen oder GUID/Domain eintragen.');
  }
  return cid;
}

/** Tokens aus einem erfolgreichen Login speichern (+ Konto best effort). */
async function saveLoginTokens(data, ten, cid, gen, { fetchAccount = true } = {}) {
  saveTokens({
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? null,
    expires_at: Date.now() + (data.expires_in || 3600) * 1000,
    account: null,
    tenant: ten,
    clientId: cid,
  });
  if (!data.refresh_token) logger.warn('Teams: Kein Refresh-Token erhalten – Login läuft nach Ablauf aus.');
  lastError = null;
  logger.info('Teams verbunden ✅');
  if (!fetchAccount) return;
  try {
    const me = await graphGet('/me?$select=displayName,userPrincipalName');
    const t = loadTokens();
    if (t && gen === generation) {
      t.account = me.userPrincipalName || me.displayName || null;
      saveTokens(t);
    }
  } catch { /* egal */ }
}

/**
 * Browser-Login starten: Authorize-URL mit PKCE (S256) + State bauen.
 * State/Verifier bleiben serverseitig, 10 Min. gültig, einmalig.
 * redirectUri muss schon validiert sein (siehe validateRedirectUri).
 */
export function startBrowserLogin(redirectUri, opts = {}) {
  // opts.clientId/tenant/ttlMs nur für Tests.
  const cid = opts.clientId || requireClientId();
  const uri = validateRedirectUri(redirectUri);
  if (!uri) {
    throw new Error(
      'Redirect-URI ungültig. Erlaubt ist https://…/api/teams/callback ' +
      '(http nur bei localhost). Bitte Override im Dashboard prüfen.'
    );
  }
  const ten = opts.tenant ? (validTenant(opts.tenant) ?? 'organizations') : tenant();
  const { verifier, challenge } = createPkcePair();
  const state = createLoginState();
  const gen = ++generation;
  // Ein laufender Device-Code wird durch den Browser-Login ersetzt.
  if (pendingDeviceCode?.timer) clearTimeout(pendingDeviceCode.timer);
  pendingDeviceCode = null;
  pendingBrowserLogin = {
    state,
    verifier,
    redirectUri: uri,
    tenant: ten,
    clientId: cid,
    expiresAt: Date.now() + (opts.ttlMs ?? BROWSER_LOGIN_TTL_MS),
    generation: gen,
  };
  lastError = null;
  const params = new URLSearchParams({
    client_id: cid,
    response_type: 'code',
    redirect_uri: uri,
    response_mode: 'query',
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  logger.info('Teams-Browser-Login gestartet, warte auf Rückleitung von Microsoft.');
  return {
    authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(ten)}/oauth2/v2.0/authorize?${params}`,
    redirectUri: uri,
    expiresAt: pendingBrowserLogin.expiresAt,
  };
}

/**
 * Callback von Microsoft verarbeiten (?code&state oder ?error&state).
 * Wirft nie; Rückgabe { ok, error? } mit deutscher Meldung.
 * opts.fetchJson / opts.fetchAccount nur für Tests.
 */
export async function handleBrowserCallback(query = {}, opts = {}) {
  const fail = (message) => {
    lastError = message;
    logger.error(`Teams-Browser-Login fehlgeschlagen: ${message}`);
    return { ok: false, error: message };
  };
  const pending = pendingBrowserLogin;
  const state = typeof query.state === 'string' ? query.state : '';
  if (!pending || !state || !timingSafeEqualStr(state, pending.state)) {
    return fail('Ungültiger oder abgelaufener Login-Versuch (State stimmt nicht). Bitte im Dashboard den Browser-Login erneut starten.');
  }
  // State ist gültig: Versuch ist ab hier verbraucht (einmalig),
  // egal ob Microsoft einen Code oder einen Fehler geschickt hat.
  pendingBrowserLogin = null;
  if (Date.now() > pending.expiresAt) {
    return fail('Login-Versuch abgelaufen (10 Minuten). Bitte im Dashboard den Browser-Login erneut starten.');
  }
  if (query.error) {
    return fail(friendlyAuthError(query.error, query.error_description));
  }
  const code = typeof query.code === 'string' ? query.code : '';
  if (!code) {
    return fail('Microsoft hat keinen Code zurückgeschickt. Bitte Browser-Login erneut starten.');
  }
  const doFetch = opts.fetchJson ?? fetchJson;
  let res, data;
  try {
    ({ res, data } = await doFetch(
      `https://login.microsoftonline.com/${encodeURIComponent(pending.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: pending.clientId,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.verifier,
          scope: SCOPES,
        }),
      }
    ));
  } catch (e) {
    return fail(`Microsoft-Token-Endpunkt nicht erreichbar (${e.message}). Bitte erneut versuchen.`);
  }
  if (pending.generation !== generation) {
    return fail('Login wurde inzwischen getrennt/ersetzt. Bitte Browser-Login erneut starten.');
  }
  if (!res.ok || !data.access_token) {
    return fail(friendlyAuthError(data.error, data.error_description));
  }
  try {
    await saveLoginTokens(data, pending.tenant, pending.clientId, pending.generation, {
      fetchAccount: opts.fetchAccount !== false,
    });
  } catch (e) {
    return fail(`Teams-Tokens konnten nicht gespeichert werden (${e.message}).`);
  }
  return { ok: true };
}

/** Device-Code-Flow starten. Doppelstart gibt den laufenden Code zurück. */
export async function startDeviceLogin() {
  if (pendingDeviceCode && Date.now() < pendingDeviceCode.expiresAt) {
    return {
      userCode: pendingDeviceCode.userCode,
      verificationUri: pendingDeviceCode.verificationUri,
      expiresAt: pendingDeviceCode.expiresAt,
    };
  }
  const cid = requireClientId();
  const gen = ++generation;
  pendingBrowserLogin = null; // Device-Code ersetzt einen Browser-Login
  const ten = tenant();
  const { res, data } = await fetchJson(
    `https://login.microsoftonline.com/${encodeURIComponent(ten)}/oauth2/v2.0/devicecode`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, scope: SCOPES }),
    }
  );
  if (!res.ok || !data.device_code) {
    throw new Error(
      `Microsoft-Login konnte nicht starten: ${data.error_description || data.error || ('HTTP ' + res.status)}. ` +
      'Client-ID und Tenant prüfen; in der Azure-App muss "Öffentliche Clientflows zulassen" aktiv sein.'
    );
  }
  lastError = null;
  pendingDeviceCode = {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://microsoft.com/devicelogin',
    expiresAt: Date.now() + (data.expires_in ?? 900) * 1000,
    interval: Math.max(data.interval ?? 5, 5),
    timer: null,
    tenant: ten,
    clientId: cid,
    generation: gen,
  };
  schedulePoll(pendingDeviceCode.interval * 1000);
  logger.info('Teams-Device-Login gestartet, warte auf Code-Eingabe.');
  return {
    userCode: pendingDeviceCode.userCode,
    verificationUri: pendingDeviceCode.verificationUri,
    expiresAt: pendingDeviceCode.expiresAt,
  };
}

function schedulePoll(delayMs) {
  if (!pendingDeviceCode) return;
  pendingDeviceCode.timer = setTimeout(() => pollDeviceCode().catch(() => {}), delayMs);
  pendingDeviceCode.timer.unref?.();
}

function failLogin(message) {
  lastError = message;
  logger.error(`Teams-Login fehlgeschlagen: ${message}`);
  pendingDeviceCode = null;
}

async function pollDeviceCode() {
  const pending = pendingDeviceCode;
  if (!pending) return;
  if (Date.now() > pending.expiresAt) {
    failLogin('Code abgelaufen. Bitte erneut auf „Mit Microsoft verbinden“ klicken.');
    return;
  }
  try {
    const { res, data } = await fetchJson(
      `https://login.microsoftonline.com/${encodeURIComponent(pending.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: pending.clientId,
          device_code: pending.deviceCode,
        }),
      }
    );
    if (pending.generation !== generation || pendingDeviceCode !== pending) return; // getrennt/ersetzt
    if (res.ok && data.access_token) {
      pendingDeviceCode = null;
      await saveLoginTokens(data, pending.tenant, pending.clientId, pending.generation);
      return;
    }
    if (data.error === 'authorization_pending') {
      schedulePoll(pending.interval * 1000);
      return;
    }
    if (data.error === 'slow_down') {
      pending.interval += 5;
      schedulePoll(pending.interval * 1000);
      return;
    }
    if (res.status >= 500 || res.status === 429 || !data.error) {
      schedulePoll(10000); // vorübergehend, bis Ablauf weiterprobieren
      return;
    }
    failLogin(friendlyAuthError(data.error, data.error_description));
  } catch (e) {
    if (pending.generation !== generation || pendingDeviceCode !== pending) return;
    logger.warn(`Teams-Login Poll-Fehler: ${e.message} (neuer Versuch in 10s)`);
    schedulePoll(10000);
  }
}

async function accessToken(forceRefresh = false) {
  const t = loadTokens();
  if (!t) throw new Error('Teams ist nicht verbunden (Dashboard → Teams → verbinden).');
  if (!forceRefresh && t.access_token && t.expires_at > Date.now() + 60000) return t.access_token;
  if (!t.refresh_token) {
    lastError = 'Teams-Token abgelaufen – bitte im Dashboard neu verbinden.';
    throw new Error(lastError);
  }
  if (refreshPromise) return refreshPromise;
  const gen = generation;
  refreshPromise = (async () => {
    const ten = validTenant(t.tenant) ?? tenant();
    const cid = t.clientId || clientId();
    const { res, data } = await fetchJson(
      `https://login.microsoftonline.com/${encodeURIComponent(ten)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: cid,
          refresh_token: t.refresh_token,
          scope: SCOPES,
        }),
      }
    );
    if (!res.ok || !data.access_token) {
      if (data.error === 'invalid_grant' && gen === generation) {
        cachedTokens = null;
        try { fs.unlinkSync(TOKEN_PATH); } catch { /* egal */ }
      }
      lastError = 'Teams-Token konnte nicht erneuert werden – bitte im Dashboard neu verbinden.';
      throw new Error(`${lastError} (${data.error || res.status})`);
    }
    const tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || t.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      account: t.account ?? null,
      tenant: ten,
      clientId: cid,
    };
    if (gen === generation) {
      try { saveTokens(tokens); } catch (e) { logger.error(`Teams-Tokens speichern fehlgeschlagen: ${e.message}`); }
    }
    lastError = null;
    return data.access_token;
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

/** Wartezeit vor Graph-Retry: Retry-After respektieren, gedeckelt. (Tests) */
export function graphRetryDelayMs(retryAfterHeader, attempt) {
  const secs = Number(retryAfterHeader);
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 5000);
  return Math.min(1000 * 2 ** attempt, 5000);
}

async function graphRequest(pathname, { method = 'GET', body } = {}, retried = false, attempt = 0) {
  const token = await accessToken(retried);
  let res;
  try {
    res = await fetch(GRAPH + pathname, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
  } catch (e) {
    // Netzfehler/Timeout: einmal wiederholen (Suche/Lesen ist idempotent).
    if (attempt < 1) {
      await new Promise((r) => setTimeout(r, graphRetryDelayMs(null, attempt)));
      return graphRequest(pathname, { method, body }, retried, attempt + 1);
    }
    throw new Error(`Microsoft Graph nicht erreichbar (${e.message}).`);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !retried) return graphRequest(pathname, { method, body }, true, attempt);
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await new Promise((r) => setTimeout(r, graphRetryDelayMs(res.headers.get('retry-after'), attempt)));
    return graphRequest(pathname, { method, body }, retried, attempt + 1);
  }
  if (!res.ok) {
    const msg = data.error?.message || ('HTTP ' + res.status);
    if (res.status === 403) {
      throw new Error(
        `Microsoft Graph Zugriff verweigert (403): ${msg}. ` +
        'Die Schule muss der App evtl. erst zustimmen (Admin-Consent).'
      );
    }
    if (res.status === 429) throw new Error('Microsoft Graph: zu viele Anfragen, bitte kurz warten.');
    throw new Error(`Microsoft Graph Fehler: ${msg}`);
  }
  return data;
}

function graphGet(pathname) {
  return graphRequest(pathname);
}

function mapFile(f) {
  if (!f?.name || !f?.webUrl) return null;
  if (f.folder && !f.file) return null; // Ordner sind keine Stoff-Dateien
  return { name: f.name, url: f.webUrl, modified: f.lastModifiedDateTime ?? null };
}

function sortFiles(files) {
  return files.sort((a, b) => (Date.parse(b.modified) || 0) - (Date.parse(a.modified) || 0));
}

/**
 * Dateien suchen – Microsoft Search API findet auch Teams-Kanaldateien
 * (SharePoint), nicht nur das persönliche OneDrive.
 */
async function searchTeamsFilesUncached(keywords, limit = 5) {
  const q = String(keywords ?? 'Schularbeit').replace(/['"\\]/g, ' ').trim().slice(0, 100) || 'Schularbeit';
  try {
    const data = await graphRequest('/search/query', {
      method: 'POST',
      body: {
        requests: [{
          entityTypes: ['driveItem'],
          query: { queryString: q },
          from: 0,
          size: 25,
          fields: ['name', 'webUrl', 'lastModifiedDateTime', 'file', 'folder'],
        }],
      },
    });
    const hits = data.value?.[0]?.hitsContainers?.[0]?.hits ?? [];
    const files = hits.map((h) => mapFile(h.resource)).filter(Boolean);
    return sortFiles(files).slice(0, limit);
  } catch (e) {
    // Fallback: Drive-Suche (persönliches OneDrive + geteilte Dateien)
    logger.warn(`Teams-Search-API fehlgeschlagen (${e.message}), nutze Drive-Suche.`);
    const data = await graphGet(
      `/me/drive/search(q='${encodeURIComponent(q)}')?$select=name,webUrl,lastModifiedDateTime,file,folder&$top=25`
    );
    const files = (data.value ?? []).map(mapFile).filter(Boolean);
    return sortFiles(files).slice(0, limit);
  }
}

// Such-Cache + Single-Flight: wiederholtes !schularbeit = keine neue
// Graph-Suche. Fehler werden nicht gecacht.
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const searchCache = new Map(); // key -> {at, promise}

export function searchTeamsFiles(keywords, limit = 5) {
  const key = `${String(keywords ?? '').trim().toLowerCase()}|${limit}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) return hit.promise;
  const promise = searchTeamsFilesUncached(keywords, limit).catch((e) => {
    if (searchCache.get(key)?.promise === promise) searchCache.delete(key);
    throw e;
  });
  searchCache.set(key, { at: Date.now(), promise });
  if (searchCache.size > 30) searchCache.delete(searchCache.keys().next().value);
  return promise;
}

/**
 * Stoff-Dateien zu Schularbeiten (best effort, wirft nicht).
 */
export async function schularbeitFiles(subjects = []) {
  if (!teamsStatus().connected) return [];
  const terms = [...new Set(['Schularbeit', ...subjects.map((s) => String(s ?? '').trim())].filter(Boolean))].slice(0, 6);
  // Begriffe parallel statt nacheinander (vorher bis zu 6 Suchen in Reihe).
  const settled = await Promise.allSettled(terms.map((term) => searchTeamsFiles(term, 5)));
  const seen = new Map();
  let firstError = null;
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      for (const f of r.value) if (!seen.has(f.url)) seen.set(f.url, f);
    } else if (!firstError) {
      firstError = r.reason;
      logger.warn(`Teams-Suche "${terms[i]}" fehlgeschlagen: ${r.reason.message}`);
    }
  });
  lastError = firstError ? firstError.message : null;
  return sortFiles([...seen.values()]).slice(0, 6);
}
