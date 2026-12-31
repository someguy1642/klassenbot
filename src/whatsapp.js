import fs from 'node:fs';
import crypto from 'node:crypto';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
} from '@whiskeysockets/baileys';
import { AUTH_DIR, getConfig } from './config.js';
import { handleCommand, parseCommand } from './commands.js';
import * as logger from './logger.js';

const state = {
  // disconnected | connecting | qr | connected | loggedOut | forbidden | replaced | authError
  status: 'disconnected',
  qrDataUrl: null,
  me: null,
  groups: [], // [{jid, subject}]
};
let sock = null;
let generation = 0; // nur Events des aktuellen Sockets zählen
let connecting = false;
let stopped = false;
let reconnectTimer = null;
let reconnectDelay = 5000;
let stableTimer = null;
let qrToken = 0;
let cachedVersion;
let cachedVersionAt = 0;
let groupsRefreshPromise = null;
let groupRefreshTimer = null;

const FATAL_CODES = new Map([
  [DisconnectReason.loggedOut, 'loggedOut'],
  [DisconnectReason.forbidden, 'forbidden'],
  [DisconnectReason.connectionReplaced, 'replaced'],
  [DisconnectReason.multideviceMismatch, 'loggedOut'],
]);

export function getWhatsAppState() {
  return {
    status: state.status,
    qrDataUrl: state.qrDataUrl,
    // Dashboard kann damit unveränderte QR-Bilder überspringen (Polling).
    qrHash: state.qrDataUrl
      ? crypto.createHash('sha256').update(state.qrDataUrl).digest('hex').slice(0, 16)
      : null,
    me: state.me ? state.me.replace(/:\d+@/, '@') : null,
    groups: state.groups.map((g) => ({ ...g })),
  };
}

function scheduleReconnect(delayMs) {
  if (stopped || reconnectTimer) return false;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWhatsApp().catch((e) => logger.error(`Reconnect fehlgeschlagen: ${e.message}`));
  }, delayMs);
  reconnectTimer.unref?.();
  return true;
}

async function baileysVersion() {
  // Erfolg dauerhaft cachen; Fehlschlag (z. B. offline beim Start) nach
  // 10 Min. erneut versuchen statt für immer die Standardversion zu nutzen.
  if (cachedVersion) return cachedVersion;
  if (Date.now() - cachedVersionAt < 10 * 60 * 1000 && cachedVersionAt) return undefined;
  cachedVersionAt = Date.now();
  try {
    const result = await withTimeout(fetchLatestBaileysVersion(), 5000, 'Versions-Abfrage');
    cachedVersion = result.version;
  } catch {
    cachedVersion = undefined; // Baileys-Standardversion
  }
  return cachedVersion;
}

/** Promise mit Zeitlimit – hängt WhatsApp, hängt nicht der ganze Bot. (Tests) */
export function withTimeout(promise, ms, label = 'Aktion') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: Zeitüberschreitung nach ${Math.round(ms / 1000)}s.`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function connectWhatsApp() {
  if (connecting) return;
  connecting = true;
  stopped = false;
  const gen = ++generation;
  state.status = 'connecting';
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(AUTH_DIR, 0o700); } catch { /* egal */ }
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await baileysVersion();
    if (gen !== generation || stopped) return;

    // Alten Socket sauber beenden, bevor der neue startet.
    if (sock) {
      try { sock.ev.removeAllListeners(); } catch { /* egal */ }
      try { sock.end(undefined); } catch { /* egal */ }
      sock = null;
    }

    const s = makeWASocket({
      version,
      auth: authState,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Klassen-Bot', 'Chrome', '1.0.0'],
    });
    sock = s;
    const isCurrent = () => gen === generation && sock === s;

    // creds.update feuert oft in Salven -> Schreibvorgänge bündeln.
    let credsTimer = null;
    s.ev.on('creds.update', () => {
      if (credsTimer) return;
      credsTimer = setTimeout(() => {
        credsTimer = null;
        saveCreds().catch((e) => logger.error(`WhatsApp-Credentials speichern fehlgeschlagen: ${e.message}`));
      }, 500);
      credsTimer.unref?.();
    });

    s.ev.on('connection.update', (update) => {
      if (!isCurrent()) return;
      handleConnectionUpdate(s, update).catch((e) =>
        logger.error(`WhatsApp-Statusfehler: ${e.message}`));
    });

    s.ev.on('messages.upsert', ({ messages, type }) => {
      if (!isCurrent() || type !== 'notify') return;
      for (const msg of messages) {
        onMessage(s, msg).catch((e) => logger.error(`Fehler bei Nachricht: ${e.message}`));
      }
    });

    const onGroupEvent = () => {
      if (!isCurrent() || groupRefreshTimer) return;
      groupRefreshTimer = setTimeout(() => {
        groupRefreshTimer = null;
        refreshGroups().catch(() => {});
      }, 3000);
      groupRefreshTimer.unref?.();
    };
    s.ev.on('groups.upsert', onGroupEvent);
    s.ev.on('groups.update', onGroupEvent);
    s.ev.on('group-participants.update', onGroupEvent);
  } catch (e) {
    if (gen !== generation) return;
    const authProblem = /auth|corrupt|EACCES|EPERM|EROFS/i.test(`${e.name} ${e.message}`);
    if (authProblem) {
      state.status = 'authError';
      logger.error(
        `WhatsApp-Auth-Problem: ${e.message}. Im Dashboard „WhatsApp zurücksetzen“ ` +
        'klicken oder Ordner "auth" löschen und neu koppeln.'
      );
      return;
    }
    state.status = 'disconnected';
    logger.error(`WhatsApp-Verbindung fehlgeschlagen: ${e.message}. Neuer Versuch in ${reconnectDelay / 1000}s …`);
    if (scheduleReconnect(reconnectDelay)) {
      reconnectDelay = Math.min(reconnectDelay * 2, 120000);
    }
  } finally {
    connecting = false;
  }
}

async function handleConnectionUpdate(s, update) {
  const { connection, lastDisconnect, qr } = update;
  if (qr) {
    state.status = 'qr';
    reconnectDelay = 5000; // QR-Zyklen nicht immer langsamer machen
    const token = ++qrToken;
    try {
      const url = await QRCode.toDataURL(qr, { width: 320, margin: 1 });
      if (token === qrToken && state.status === 'qr') state.qrDataUrl = url;
    } catch { /* egal */ }
    logger.info('WhatsApp: QR-Code bereit – im Dashboard scannen (WhatsApp → Verknüpfte Geräte).');
    if (process.env.QR_TERMINAL === '1') qrcodeTerminal.generate(qr, { small: true });
  }
  if (connection === 'open') {
    state.status = 'connected';
    state.qrDataUrl = null;
    state.me = s.user?.id ?? null;
    logger.info(`WhatsApp verbunden als ${state.me}`);
    // Backoff erst nach stabiler Verbindung zurücksetzen (Flap-Schutz).
    if (stableTimer) clearTimeout(stableTimer);
    stableTimer = setTimeout(() => { reconnectDelay = 5000; }, 60000);
    stableTimer.unref?.();
    refreshGroups().catch((e) => logger.warn(`Gruppen laden fehlgeschlagen: ${e.message}`));
  }
  if (connection === 'close') {
    const code = lastDisconnect?.error?.output?.statusCode;
    state.qrDataUrl = null;
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    if (FATAL_CODES.has(code)) {
      state.status = FATAL_CODES.get(code);
      state.me = null;
      state.groups = [];
      logger.warn(
        `WhatsApp getrennt (Code ${code}: ${state.status}). Kein Auto-Reconnect. ` +
        (state.status === 'replaced'
          ? 'Läuft der Bot noch woanders mit derselben Kopplung? Nur eine Instanz darf laufen.'
          : 'Im Dashboard „WhatsApp zurücksetzen“ und neu koppeln.')
      );
      return;
    }
    state.status = 'disconnected';
    if (code === DisconnectReason.restartRequired) {
      logger.info('WhatsApp: Neustart nach Kopplung – verbinde sofort neu …');
      scheduleReconnect(0);
      return;
    }
    const jitter = Math.floor(Math.random() * 1000);
    logger.warn(`WhatsApp getrennt (Code ${code ?? '?'}), Reconnect in ${reconnectDelay / 1000}s …`);
    if (scheduleReconnect(reconnectDelay + jitter)) {
      reconnectDelay = Math.min(reconnectDelay * 2, 120000);
    }
  }
}

// Dedupe + Cooldown gegen Spam/Redelivery
const seenMessages = new Set();
const lastCommandAt = new Map(); // `${jid}|${cmd}` -> timestamp
const COMMAND_COOLDOWN_MS = 20000;

/** Cooldown pro Befehl UND Argument. (Tests) */
export function cooldownKeyFor(jid, parsed) {
  return `${jid}|${parsed.cmd}|${parsed.arg ?? ''}`;
}

function extractText(msg) {
  const content = normalizeMessageContent(msg.message) ?? msg.message;
  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    ''
  );
}

async function onMessage(s, msg) {
  if (!msg.message || msg.key.fromMe) return;
  const jid = msg.key.remoteJid;
  if (!jid?.endsWith('@g.us')) return; // nur Gruppen

  // Alte/offline gequeue-te Nachrichten nicht Stunden später beantworten.
  const ts = Number(msg.messageTimestamp) * 1000;
  if (ts && Date.now() - ts > 5 * 60 * 1000) return;

  const dedupeKey = `${jid}:${msg.key.id}`;
  if (seenMessages.has(dedupeKey)) return;
  seenMessages.add(dedupeKey);
  if (seenMessages.size > 500) seenMessages.delete(seenMessages.values().next().value);

  const text = extractText(msg);
  const parsed = parseCommand(text);
  if (!parsed) return;

  // Nur in der konfigurierten Zielgruppe antworten (fail closed:
  // ohne Zielgruppe keine Antworten in fremden Gruppen).
  const target = getConfig().whatsapp.groupJid.trim();
  if (!target || jid !== target) return;

  const cooldownKey = cooldownKeyFor(jid, parsed); // !ausfall morgen != !ausfall
  const last = lastCommandAt.get(cooldownKey) ?? 0;
  if (Date.now() - last < COMMAND_COOLDOWN_MS && parsed.cmd !== '!ping') return;
  lastCommandAt.set(cooldownKey, Date.now());
  if (lastCommandAt.size > 200) {
    const cutoff = Date.now() - COMMAND_COOLDOWN_MS;
    for (const [k, v] of lastCommandAt) if (v < cutoff) lastCommandAt.delete(k);
  }

  logger.info(`Befehl ${parsed.cmd} in der Klassengruppe.`);
  try {
    const reply = await handleCommand(text);
    if (reply) await sendChunked(s, jid, reply, msg);
  } catch (e) {
    logger.error(`Befehl ${parsed.cmd} fehlgeschlagen: ${e.message}`);
    await s.sendMessage(jid, {
      text: '⚠️ Das hat gerade nicht geklappt. Bitte in ein paar Minuten nochmal versuchen.',
    }, { quoted: msg }).catch(() => {});
  }
}

/** Lange Nachrichten an Zeilengrenzen in Häppchen senden. */
async function sendChunked(s, jid, text, quoted) {
  const MAX = 4000;
  const chunks = [];
  let current = '';
  for (const line of String(text).split('\n')) {
    if (current.length + line.length + 1 > MAX && current) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n' : '') + line.slice(0, MAX);
  }
  if (current) chunks.push(current);
  for (let i = 0; i < chunks.length; i++) {
    await withTimeout(s.sendMessage(jid, { text: chunks[i] }, i === 0 && quoted ? { quoted } : undefined), 20000, 'WhatsApp senden');
  }
}

export async function refreshGroups() {
  if (!sock || state.status !== 'connected') {
    throw new Error('WhatsApp ist nicht verbunden.');
  }
  if (groupsRefreshPromise) return groupsRefreshPromise;
  const gen = generation;
  groupsRefreshPromise = (async () => {
    const all = await withTimeout(sock.groupFetchAllParticipating(), 15000, 'Gruppen laden');
    const groups = Object.values(all)
      .map((g) => ({ jid: g.id, subject: g.subject ?? '' }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
    if (gen === generation) {
      state.groups = groups;
      logger.info(`WhatsApp: ${groups.length} Gruppe(n) gefunden.`);
    }
    return groups;
  })().finally(() => { groupsRefreshPromise = null; });
  return groupsRefreshPromise;
}

export async function sendToGroup(jid, text) {
  if (!jid || !jid.endsWith('@g.us')) {
    throw new Error('Keine gültige Zielgruppe ausgewählt (Dashboard → Zielgruppe).');
  }
  if (!sock || state.status !== 'connected') {
    throw new Error('WhatsApp ist nicht verbunden.');
  }
  await sendChunked(sock, jid, text, null);
  logger.info('Nachricht an die Klassengruppe gesendet.');
}

/** Kopplung löschen und neu verbinden (Dashboard-Button). */
export async function resetWhatsApp() {
  stopped = true;
  generation++;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch { /* egal */ }
    try { sock.end(undefined); } catch { /* egal */ }
    sock = null;
  }
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  state.status = 'disconnected';
  state.me = null;
  state.groups = [];
  state.qrDataUrl = null;
  reconnectDelay = 5000;
  logger.info('WhatsApp-Kopplung zurückgesetzt – neuer QR-Code folgt.');
  stopped = false;
  await connectWhatsApp();
}

export function disconnectWhatsApp() {
  stopped = true;
  generation++;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (stableTimer) clearTimeout(stableTimer);
  if (groupRefreshTimer) clearTimeout(groupRefreshTimer);
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch { /* egal */ }
    try { sock.end(undefined); } catch { /* egal */ }
    sock = null;
  }
}
