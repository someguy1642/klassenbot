import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as logger from './logger.js';

export const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = ROOT_DIR;
export const CONFIG_PATH = path.join(rootDir, 'config.json');
export const AUTH_DIR = path.join(rootDir, 'auth');
export const DATA_DIR = path.join(rootDir, 'data');

export const defaultConfig = {
  webuntis: {
    school: '', // Schul-Kurzname, wird von der Schulsuche ausgefüllt
    username: '',
    password: '',
    className: '', // z. B. "3A" — leer = eigene Klasse des Accounts
    server: '', // z. B. "hepta.webuntis.com" — von der Schulsuche ausgefüllt.
    // ACHTUNG: Das nackte "webuntis.com" ist KEIN Schul-Server (gibt HTTP 405).
  },
  whatsapp: {
    groupJid: '', // Zielgruppe, z. B. "1203630...@g.us" (im Dashboard auswählbar)
  },
  schedule: {
    enabled: true,
    time: '06:00',
    weekdays: [1, 2, 3, 4, 5], // 0=So, 1=Mo ... 6=Sa; [] = kein Post
    timezone: 'Europe/Vienna',
  },
  teams: {
    // Microsoft Teams / OneDrive über Microsoft Graph.
    // Login: Device-Code ODER Browser-Login (Auth Code + PKCE).
    // clientId = Application (client) ID der eigenen Azure-App (Public Client).
    // tenantId leer = "organizations" (Schul-/Arbeitskonten).
    // redirectUri leer = automatisch aus der Dashboard-Adresse ableiten
    // (…/api/teams/callback); nur setzen, wenn die Automatik falsch liegt.
    tenantId: '',
    clientId: '',
    redirectUri: '',
  },
};

const STRING_FIELDS = {
  webuntis: ['school', 'username', 'password', 'className', 'server'],
  whatsapp: ['groupJid'],
  teams: ['tenantId', 'clientId', 'redirectUri'],
};

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    Intl.DateTimeFormat('de-AT', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Config gegen das bekannte Schema prüfen/säubern.
 * Unbekannte Felder und falsche Typen werden verworfen (mit Problemen-Liste),
 * damit eine kaputte config.json/CONFIG_JSON den Bot nie crashen lässt.
 */
export function sanitizeConfig(input, base = defaultConfig) {
  const problems = [];
  const out = structuredClone(base);
  if (!isPlainObject(input)) {
    if (input !== undefined) problems.push('Config ist kein Objekt');
    return { config: out, problems };
  }
  for (const [section, fields] of Object.entries(STRING_FIELDS)) {
    const sec = input[section];
    if (sec === undefined) continue;
    if (!isPlainObject(sec)) { problems.push(`${section} ist kein Objekt`); continue; }
    for (const field of fields) {
      const v = sec[field];
      if (v === undefined) continue;
      if (typeof v !== 'string') { problems.push(`${section}.${field} ist kein Text`); continue; }
      out[section][field] = field === 'password' ? v : v.trim();
    }
  }
  const s = input.schedule;
  if (s !== undefined) {
    if (!isPlainObject(s)) {
      problems.push('schedule ist kein Objekt');
    } else {
      if (s.enabled !== undefined) {
        if (typeof s.enabled === 'boolean') out.schedule.enabled = s.enabled;
        else problems.push('schedule.enabled ist kein true/false');
      }
      if (s.time !== undefined) {
        if (typeof s.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s.time.trim())) {
          out.schedule.time = s.time.trim();
        } else problems.push(`schedule.time ungültig: ${JSON.stringify(s.time)}`);
      }
      if (s.weekdays !== undefined) {
        if (Array.isArray(s.weekdays) && s.weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
          out.schedule.weekdays = [...new Set(s.weekdays)];
        } else problems.push('schedule.weekdays muss eine Liste von Zahlen 0-6 sein');
      }
      if (s.timezone !== undefined) {
        if (isValidTimezone(s.timezone)) out.schedule.timezone = s.timezone;
        else problems.push(`schedule.timezone ungültig: ${JSON.stringify(s.timezone)}`);
      }
    }
  }
  return { config: out, problems };
}

function deepMerge(base, override) {
  if (!isPlainObject(base)) return override ?? base;
  const out = { ...base };
  if (!isPlainObject(override)) return out;
  for (const key of Object.keys(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = isPlainObject(base[key]) && isPlainObject(override[key])
      ? deepMerge(base[key], override[key])
      : override[key];
  }
  return out;
}

/** Atomar schreiben: Temp-Datei + rename, Rechte 600 auch bei Alt-Dateien. */
export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* Windows o. ä. */ }
}

let config = structuredClone(defaultConfig);
let envConfig = null;

export function loadConfig() {
  let fileConfig = {};
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
    fileConfig = JSON.parse(raw);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const backup = `${CONFIG_PATH}.corrupt-${Date.now()}`;
      try { fs.renameSync(CONFIG_PATH, backup); } catch { /* egal */ }
      logger.error(
        `config.json ist kaputt (${e.message}). Gesichert als ${path.basename(backup)}, ` +
        'Bot startet mit Standardwerten – bitte im Dashboard neu einrichten.'
      );
    }
  }
  let merged = deepMerge(structuredClone(defaultConfig), isPlainObject(fileConfig) ? fileConfig : {});

  // Hosting ohne dauerhaften Speicher (z. B. Render Free): Config kann als
  // JSON in CONFIG_JSON stehen. Env-Werte gewinnen gegen die Datei;
  // Dashboard-Änderungen an Env-Feldern gehen beim Neustart verloren
  // (wird im Dashboard angezeigt, siehe publicConfig().configFromEnv).
  envConfig = null;
  if (process.env.CONFIG_JSON) {
    try {
      const parsed = JSON.parse(process.env.CONFIG_JSON);
      if (!isPlainObject(parsed)) throw new Error('kein JSON-Objekt');
      envConfig = parsed;
      merged = deepMerge(merged, parsed);
    } catch (e) {
      logger.error(
        `CONFIG_JSON ist ungültiges JSON (${e.message}) und wird ignoriert. ` +
        'Bitte Env-Variable prüfen (doppelte Anführungszeichen, kein Komma am Ende).'
      );
    }
  }

  const { config: clean, problems } = sanitizeConfig(merged);
  for (const p of problems) logger.warn(`Config-Wert ignoriert: ${p}`);
  config = clean;
  return config;
}

export function getConfig() {
  return config;
}

/** Env-gesetzte Blattwerte nicht auf die Platte schreiben (Env-Secrets). */
function stripEnvValues(obj, env) {
  if (!isPlainObject(obj) || !isPlainObject(env)) return obj;
  const out = { ...obj };
  for (const key of Object.keys(env)) {
    if (isPlainObject(env[key]) && isPlainObject(out[key])) {
      out[key] = stripEnvValues(out[key], env[key]);
    } else if (out[key] === env[key]) {
      delete out[key];
    }
  }
  return out;
}

export function saveConfig(patch) {
  const merged = deepMerge(config, isPlainObject(patch) ? patch : {});
  const { config: clean, problems } = sanitizeConfig(merged);
  if (problems.length) {
    throw new Error(`Ungültige Konfiguration: ${problems.join('; ')}`);
  }
  // Erst schreiben, dann im Speicher übernehmen.
  writeJsonAtomic(CONFIG_PATH, stripEnvValues(clean, envConfig));
  config = clean;
  return config;
}

/** Config ohne Passwörter/Secrets (fürs Dashboard), explizite Allowlist. */
export function publicConfig() {
  return {
    webuntis: {
      school: config.webuntis.school,
      username: config.webuntis.username,
      className: config.webuntis.className,
      server: config.webuntis.server,
      passwordSet: Boolean(config.webuntis.password),
    },
    whatsapp: { groupJid: config.whatsapp.groupJid },
    schedule: { ...config.schedule },
    teams: {
      tenantId: config.teams.tenantId,
      clientId: config.teams.clientId,
      redirectUri: config.teams.redirectUri,
    },
    configFromEnv: Boolean(envConfig),
  };
}
