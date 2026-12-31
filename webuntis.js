import WebUntisPkg from 'webuntis';
import { getConfig } from './config.js';
import { normalizeServer } from './schoolsearch.js';
import * as logger from './logger.js';

const WebUntis = WebUntisPkg.default ?? WebUntisPkg.WebUntis ?? WebUntisPkg;

/**
 * Server-Host für den Login bestimmen. Nur "<name>.webuntis.com" ist
 * erlaubt (siehe normalizeServer) – Zugangsdaten gehen nie an fremde Hosts.
 */
export function resolveServer(w) {
  return normalizeServer(w?.server) || null;
}

/** WebUntis-Fehler in verständliches Deutsch übersetzen. */
export function friendlyError(e, w) {
  const status = e?.response?.status ?? e?.status;
  const msg = e?.message ?? String(e);
  if (status === 405 || /status code 405/i.test(msg)) {
    return new Error(
      'WebUntis-Fehler 405: Falscher Server für diese Schule. ' +
      'Jede Schule hat ihren eigenen Server (z. B. hepta.webuntis.com), ' +
      'das nackte "webuntis.com" funktioniert nicht. ' +
      'Bitte im Dashboard die Schule über die Schulsuche auswählen.'
    );
  }
  if (/-8500|invalid schoolname/i.test(msg)) {
    return new Error(
      'WebUntis: Schul-Kurzname nicht gefunden. Bitte im Dashboard die Schule ' +
      'über die Schulsuche auswählen (Kurzname + Server passen dann zusammen).'
    );
  }
  if (status === 401 || /bad credentials|invalid.*(user|password)|-8504/i.test(msg)) {
    return new Error('WebUntis-Login abgelehnt: Benutzername oder Passwort falsch.');
  }
  if (status === 403) {
    return new Error(
      'WebUntis-Zugriff verweigert (403). Passwort prüfen; evtl. blockiert die ' +
      'Schule den Zugriff oder dem Account fehlt die Berechtigung.'
    );
  }
  if (/session is not valid|not logged in/i.test(msg)) {
    return new Error('WebUntis-Sitzung abgelaufen. Bitte gleich nochmal versuchen.');
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|network|timeout/i.test(msg)) {
    return new Error(
      `WebUntis-Server "${w?.server ?? ''}" nicht erreichbar. ` +
      'Server-Adresse prüfen (Schulsuche im Dashboard nutzen) und Internetverbindung checken.'
    );
  }
  if (/didn't return any result/i.test(msg)) {
    return new Error(
      'WebUntis hat keine Daten zurückgegeben. Evtl. fehlt dem Account die ' +
      'Berechtigung (z. B. für die Klassenliste) – Klasse im Dashboard leer ' +
      'lassen oder Schul-IT fragen.'
    );
  }
  return e instanceof Error ? e : new Error(msg);
}

export function webuntisConfigured() {
  const w = getConfig().webuntis;
  return Boolean(w.school.trim() && w.username.trim() && w.password && resolveServer(w));
}

/** Datum in Europe/Vienna als Date-Objekt (lokale Wanduhrzeit der Schule). */
export function viennaDate(offsetDays = 0) {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Vienna',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now); // YYYY-MM-DD
  const [y, m, d] = parts.split('-').map(Number);
  return new Date(y, m - 1, d + offsetDays);
}

/** Aktuelle Uhrzeit in Europe/Vienna als Minuten seit Mitternacht. */
export function viennaNowMinutes() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date());
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

export function fmtTime(t) {
  // WebUntis: 800 = 08:00, 1345 = 13:45
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 2359) return '??:??';
  const h = Math.floor(n / 100);
  const m = n % 100;
  if (m > 59) return '??:??';
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** WhatsApp-Markup/Zeilenumbrüche aus Fremdtexten entschärfen. */
export function cleanText(v, maxLen = 300) {
  let s = String(v ?? '').replace(/\s+/g, ' ').replace(/[*_~`]/g, '').trim();
  if (s.length > maxLen) s = s.slice(0, maxLen - 1) + '…';
  return s;
}

function namesOf(list, preferLong = false) {
  if (!Array.isArray(list)) return '';
  return list
    .map((x) => cleanText(preferLong ? (x?.longname || x?.name) : (x?.name || x?.longname), 60))
    .filter(Boolean)
    .join(', ');
}

function subjectOf(lesson) {
  const su = Array.isArray(lesson.su) ? lesson.su : [];
  const names = su.map((x) => cleanText(x?.longname || x?.name, 60)).filter(Boolean);
  if (names.length) return [...new Set(names)].join(' / ');
  return cleanText(lesson.activityType || lesson.lstype || '', 60) || 'Unbekannt';
}

function mapLesson(l) {
  if (!l || typeof l !== 'object') return null;
  const teacher = namesOf(l.te, true);
  const orgTeacher = Array.isArray(l.te)
    ? l.te.map((t) => cleanText(t?.orgname, 60)).filter(Boolean).join(', ')
    : '';
  return {
    start: fmtTime(l.startTime),
    end: fmtTime(l.endTime),
    startRaw: Number(l.startTime) || 0,
    endRaw: Number(l.endTime) || 0,
    subject: subjectOf(l),
    teacher,
    orgTeacher: orgTeacher && orgTeacher !== teacher ? orgTeacher : '',
    room: namesOf(l.ro),
    group: cleanText(l.sg, 40),
    code: l.code === 'cancelled' || l.code === 'irregular' ? l.code : undefined,
    text: cleanText(l.substText || l.info || ''),
    topic: cleanText(l.lstext || ''),
  };
}

function normalizeClassName(name) {
  return String(name ?? '').toLowerCase().replace(/[\s.]+/g, '');
}

// Cache + Single-Flight: 20x !ausfall = 1 WebUntis-Login. !woche holt
// alle Tage in EINER Session (fetchTimetables) statt 5 Logins nacheinander.
const CACHE_TTL_MS = 3 * 60 * 1000; // heute/morgen: Änderungen schnell sehen
const CACHE_TTL_FAR_MS = 10 * 60 * 1000; // weiter weg: ändert sich selten
const STALE_MAX_MS = 30 * 60 * 1000; // bei WebUntis-Ausfall alten Stand zeigen
const cache = new Map(); // key -> {at, promise, pending, value, valueAt}

/** Cache-Lebensdauer je nach Entfernung des Tages (rein, für Tests). */
export function timetableTtlMs(date, today = viennaDate(0)) {
  return Math.abs(dayNumber(date) - dayNumber(today)) <= 1 ? CACHE_TTL_MS : CACHE_TTL_FAR_MS;
}

/** Darf ein alter Cache-Stand bei einem Fehler noch gezeigt werden? (Tests) */
export function staleUsable(entry, now = Date.now()) {
  return Boolean(entry?.value && now - (entry.valueAt ?? 0) < STALE_MAX_MS);
}

/** Nur vorübergehende Fehler (Netz/Timeout/5xx) lohnen einen Retry. (Tests) */
export function isRetryableWebUntisError(e) {
  const status = e?.response?.status ?? e?.status;
  if (status >= 500) return true;
  const msg = e?.message ?? String(e ?? '');
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|network|timeout/i.test(msg);
}

function cacheKey(date) {
  const w = getConfig().webuntis;
  return [w.server, w.school, w.username, w.className, date.toDateString()].join('|');
}

function evictCache() {
  while (cache.size > 40) {
    const oldest = [...cache.entries()].find(([, e]) => !e.pending);
    if (!oldest) break;
    cache.delete(oldest[0]);
  }
}

/**
 * Stundenpläne für mehrere Tage: Cache-Treffer direkt, der Rest in einer
 * einzigen WebUntis-Session (1 Login + 1 Klassen-Abfrage statt pro Tag).
 * Reihenfolge der Rückgabe entspricht `dates`.
 */
export function fetchTimetables(dates) {
  const now = Date.now();
  const results = new Array(dates.length);
  const missing = []; // {index, date, key, stale}
  dates.forEach((date, index) => {
    const key = cacheKey(date);
    const hit = cache.get(key);
    if (hit && (hit.pending || now - hit.at < timetableTtlMs(date))) {
      results[index] = hit.promise;
    } else {
      missing.push({ index, date, key, stale: hit });
    }
  });
  if (missing.length) {
    // Doppelte Tage nur einmal holen.
    const unique = [...new Map(missing.map((m) => [m.key, m])).values()];
    const batch = fetchBatchUncached(unique.map((m) => m.date));
    for (const m of missing) {
      const entry = {
        at: now, pending: true,
        value: m.stale?.value, valueAt: m.stale?.valueAt,
        promise: null,
      };
      entry.promise = batch.then(
        (byKey) => {
          const r = byKey.get(m.key);
          if (r?.value) {
            entry.value = r.value;
            entry.valueAt = Date.now();
            return r.value;
          }
          throw r?.error ?? new Error('WebUntis: keine Daten erhalten.');
        }
      ).catch((e) => {
        if (staleUsable(entry)) {
          logger.warn(`WebUntis nicht erreichbar (${e.message}) – zeige Stand von vor ${Math.max(1, Math.round((Date.now() - entry.valueAt) / 60000))} Min.`);
          entry.at = Date.now() - timetableTtlMs(m.date) + 60 * 1000; // in 1 Min. erneut versuchen
          return entry.value;
        }
        if (cache.get(m.key) === entry) cache.delete(m.key); // Fehler nicht cachen
        throw e;
      }).finally(() => { entry.pending = false; });
      cache.set(m.key, entry);
      results[m.index] = entry.promise;
    }
    evictCache();
  }
  return Promise.all(results);
}

export function fetchTimetable(date) {
  return fetchTimetables([date]).then(([tt]) => tt);
}

/**
 * Mit eigenem WebUntis-Login arbeiten (Timeout, Logout-Race, deutsche
 * Fehlermeldungen, nur validierter Schul-Server). fn bekommt die
 * eingeloggte Instanz und die WebUntis-Config.
 * Vorübergehende Netzfehler bekommen genau einen zweiten Versuch
 * (fn ist reines Lesen, Wiederholen ist gefahrlos).
 */
async function withWebUntis(fn) {
  const w = getConfig().webuntis;
  if (!w.school.trim() || !w.username.trim() || !w.password) {
    throw new Error('WebUntis ist noch nicht konfiguriert (Dashboard öffnen und Zugangsdaten eintragen).');
  }
  const server = resolveServer(w);
  if (!server) {
    throw new Error(
      'WebUntis-Server fehlt oder ist ungültig: Jede Schule läuft auf einem ' +
      'eigenen Server (z. B. hepta.webuntis.com). Bitte im Dashboard die ' +
      'Schule über die Schulsuche auswählen.'
    );
  }
  for (let attempt = 0; ; attempt++) {
    const untis = new WebUntis(w.school.trim(), w.username.trim(), w.password, server);
    if (untis.axios?.defaults) untis.axios.defaults.timeout = 15000;
    let loggedIn = false;
    try {
      await untis.login();
      loggedIn = true;
      return await fn(untis, w);
    } catch (e) {
      if (attempt === 0 && isRetryableWebUntisError(e)) {
        logger.warn(`WebUntis vorübergehend nicht erreichbar (${e.message}) – neuer Versuch in 1s …`);
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      throw friendlyError(e, w);
    } finally {
      if (loggedIn) {
        // Logout darf das Ergebnis nie lange blockieren.
        try {
          await Promise.race([
            untis.logout(),
            new Promise((r) => setTimeout(r, 3000)),
          ]);
        } catch { /* egal */ }
      }
    }
  }
}

// Klassen-ID ändert sich praktisch nie -> 1 Std. cachen statt bei jedem
// Abruf die ganze Klassenliste zu laden.
let classIdCache = null; // {key, id, at}
const CLASS_ID_TTL_MS = 60 * 60 * 1000;

async function resolveClassId(untis, w) {
  const className = String(w.className ?? '').trim();
  if (!className) return null;
  const key = [w.server, w.school, w.username, className].join('|');
  if (classIdCache?.key === key && Date.now() - classIdCache.at < CLASS_ID_TTL_MS) {
    return classIdCache.id;
  }
  const classes = await untis.getClasses();
  const wanted = normalizeClassName(className);
  const matches = (Array.isArray(classes) ? classes : []).filter(
    (c) => normalizeClassName(c?.name) === wanted || normalizeClassName(c?.longName) === wanted
  );
  const cls = matches.find((c) => c.active !== false) ?? matches[0];
  if (!cls) {
    logger.warn(`WebUntis: Klasse "${className}" nicht gefunden (${classes?.length ?? 0} Klassen verfügbar).`);
    throw new Error(`Klasse "${className}" in WebUntis nicht gefunden. Schreibweise im Dashboard prüfen (z. B. 3A).`);
  }
  classIdCache = { key, id: cls.id, at: Date.now() };
  return cls.id;
}

async function fetchOneDay(untis, date, classId) {
  let raw;
  if (classId !== null) {
    raw = await untis.getTimetableFor(date, classId, 1 /* TYPES.CLASS */);
  } else if (typeof untis.getOwnClassTimetableFor === 'function') {
    // Eigene Klasse des Accounts (sicherer als der Personen-Stundenplan).
    try {
      raw = await untis.getOwnClassTimetableFor(date);
    } catch {
      raw = await untis.getOwnTimetableFor(date);
    }
  } else {
    raw = await untis.getOwnTimetableFor(date);
  }
  const seen = new Set();
  const lessons = (Array.isArray(raw) ? raw : [])
    .map(mapLesson)
    .filter(Boolean)
    .filter((l) => {
      const k = [l.startRaw, l.endRaw, l.subject, l.teacher, l.room, l.group, l.code ?? ''].join('|');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.startRaw - b.startRaw || a.endRaw - b.endRaw || a.subject.localeCompare(b.subject));
  return { date, lessons };
}

/**
 * Mehrere Tage in einer Session holen. Rückgabe: Map cacheKey ->
 * {value} oder {error} (ein kaputter Tag reißt die anderen nicht mit).
 * Login-Fehler wirft (alle Tage betroffen).
 */
async function fetchBatchUncached(dates) {
  return withWebUntis(async (untis, w) => {
    const classId = await resolveClassId(untis, w);
    const byKey = new Map();
    for (const date of dates) {
      try {
        byKey.set(cacheKey(date), { value: await fetchOneDay(untis, date, classId) });
      } catch (e) {
        byKey.set(cacheKey(date), { error: friendlyError(e, w) });
      }
    }
    return byKey;
  });
}

// ---------------------------------------------------------------- Ferien

/** Tagesnummer ohne Zeitzonen-Fallen (nur Jahr/Monat/Tag zählen). */
function dayNumber(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

/** WebUntis-Datum YYYYMMDD (Int oder String) -> Date (lokal, Mitternacht) oder null. */
function parseUntisDate(v) {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v)
    : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  // Überlauf ablehnen (z. B. 20260230 -> 02.03. wäre falsch).
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date;
}

/**
 * Rohe getHolidays()-Einträge -> [{name, start:Date, end:Date}], sortiert.
 * Kaputte Einträge (fehlende/kaputte Daten, Ende vor Beginn) fallen raus.
 */
export function parseHolidays(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const h of raw) {
    if (!h || typeof h !== 'object') continue;
    const start = parseUntisDate(h.startDate);
    const end = parseUntisDate(h.endDate);
    if (!start || !end || dayNumber(end) < dayNumber(start)) continue;
    const name = cleanText(h.longName || h.name, 80) || 'Ferien';
    const key = `${name}|${dayNumber(start)}|${dayNumber(end)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, start, end });
  }
  return out.sort((a, b) => dayNumber(a.start) - dayNumber(b.start) || dayNumber(a.end) - dayNumber(b.end));
}

/** Ferieneintrag, der den Tag abdeckt (Grenztage inklusive), sonst null. */
export function holidayOn(holidays, date) {
  if (!Array.isArray(holidays) || !(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const d = dayNumber(date);
  return holidays.find((h) => h && dayNumber(h.start) <= d && d <= dayNumber(h.end)) ?? null;
}

function shortDate(date) {
  return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.`;
}

/** „Weihnachtsferien (24.12.–06.01.)“ bzw. eintägig „Neujahr (01.01.)“. */
export function formatHoliday(h) {
  const name = cleanText(h?.name, 80) || 'Ferien';
  if (!h?.start || !h?.end) return name;
  if (dayNumber(h.start) === dayNumber(h.end)) return `${name} (${shortDate(h.start)})`;
  return `${name} (${shortDate(h.start)}–${shortDate(h.end)})`;
}

/**
 * Antwort für !ferien (rein, für Tests): aktuelle Ferien (falls gerade
 * welche sind) + nächste kommende mit „in X Tagen“.
 */
export function buildFerienMessage(holidays, today) {
  const list = Array.isArray(holidays) ? holidays : [];
  const current = holidayOn(list, today);
  const t = dayNumber(today);
  const next = list
    .filter((h) => h && h !== current && dayNumber(h.start) > t)
    .sort((a, b) => dayNumber(a.start) - dayNumber(b.start))[0] ?? null;
  if (!current && !next) return '🎉 Keine kommenden Ferien in WebUntis eingetragen.';
  const lines = ['🎉 *Ferien:*'];
  if (current) {
    const left = dayNumber(current.end) - t;
    const rel = left === 0 ? 'heute letzter Tag' : left === 1 ? 'noch 1 Tag' : `noch ${left} Tage`;
    lines.push(`▶️ *Gerade:* ${formatHoliday(current)} – schulfrei! (${rel})`);
  }
  if (next) {
    const inDays = dayNumber(next.start) - t;
    lines.push(`⏭️ *Nächste:* ${formatHoliday(next)} – ${inDays === 1 ? 'morgen' : `in ${inDays} Tagen`}`);
  }
  return lines.join('\n');
}

// Ferien ändern sich selten -> langer Cache, Single-Flight wie beim Stundenplan.
const HOLIDAY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let holidayCache = null; // {key, at, promise}

function holidayCacheKey() {
  const w = getConfig().webuntis;
  return [w.server, w.school, w.username].join('|');
}

/** Ferien/Feiertage der Schule: [{name, start:Date, end:Date}]. */
export function fetchHolidays() {
  const key = holidayCacheKey();
  if (holidayCache && holidayCache.key === key && Date.now() - holidayCache.at < HOLIDAY_CACHE_TTL_MS) {
    return holidayCache.promise;
  }
  const promise = withWebUntis(async (untis) => {
    if (typeof untis.getHolidays !== 'function') return [];
    return parseHolidays(await untis.getHolidays());
  }).catch((e) => {
    if (holidayCache?.promise === promise) holidayCache = null; // Fehler nicht cachen
    throw e;
  });
  holidayCache = { key, at: Date.now(), promise };
  return promise;
}

/**
 * Ferienliste, aber Fehler -> leere Liste (mit Log). Für Befehle/Scheduler,
 * die bei kaputter Ferien-Abfrage lieber wie bisher weitermachen.
 */
// Fehler-Cooldown: sonst macht jeder Befehl einen Extra-Login nur für
// die (kaputte) Ferien-Abfrage. !ferien selbst versucht es immer direkt.
let holidayFailAt = 0;
const HOLIDAY_FAIL_COOLDOWN_MS = 5 * 60 * 1000;

export async function holidaysOrEmpty() {
  if (Date.now() - holidayFailAt < HOLIDAY_FAIL_COOLDOWN_MS) return [];
  try {
    const holidays = await fetchHolidays();
    holidayFailAt = 0;
    return holidays;
  } catch (e) {
    holidayFailAt = Date.now();
    logger.warn(`Ferien-Abfrage fehlgeschlagen (${e.message}) – mache ohne Ferien-Info weiter (nächster Versuch in 5 Min.).`);
    return [];
  }
}

const DAY_NAMES = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

export function dateLabel(date, offsetDays) {
  const d = `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.`;
  if (offsetDays === 0) return `Heute, ${DAY_NAMES[date.getDay()]}, ${d}`;
  if (offsetDays === 1) return `Morgen, ${DAY_NAMES[date.getDay()]}, ${d}`;
  if (offsetDays === 2) return `Übermorgen, ${DAY_NAMES[date.getDay()]}, ${d}`;
  return `${DAY_NAMES[date.getDay()]}, ${d}`;
}

function lessonLine(l, { withRoom = false, withText = true } = {}) {
  let line = `• ${cleanText(l.start, 10)}–${cleanText(l.end, 10)} ${cleanText(l.subject, 80)}`;
  if (l.group) line += ` (${cleanText(l.group, 40)})`;
  if (l.teacher) line += ` (${cleanText(l.teacher, 80)}${l.orgTeacher ? ` statt ${cleanText(l.orgTeacher, 80)}` : ''})`;
  if (withRoom && l.room) line += `, Raum ${cleanText(l.room, 60)}`;
  if (withText && l.text) line += ` – ${cleanText(l.text)}`;
  return line;
}

/**
 * Nachricht mit Ausfällen + Supplierung (6:00-Post und !ausfall/!morgen).
 * holiday (optional): Ferieneintrag für den Tag – nennt den echten Grund,
 * wenn keine Stunden eingetragen sind.
 */
export function formatChanges({ date, lessons }, offsetDays, holiday = null) {
  const head = `📚 *${dateLabel(date, offsetDays)}*`;
  if (!lessons.length) {
    if (holiday) return `${head}\n🎉 ${formatHoliday(holiday)} – schulfrei!`;
    return `${head}\n🎉 Keine Stunden eingetragen (Wochenende/Ferien?).`;
  }
  const cancelled = lessons.filter((l) => l.code === 'cancelled');
  const irregular = lessons.filter((l) => l.code === 'irregular');
  const notes = lessons.filter((l) => !l.code && l.text);
  if (!cancelled.length && !irregular.length && !notes.length) {
    return `${head}\n✅ Keine Ausfälle – alle Stunden finden wie geplant statt.`;
  }
  const lines = [head];
  if (cancelled.length === lessons.length) {
    lines.push('', '🎉 *Alle Stunden fallen aus – schulfrei!*');
  }
  if (cancelled.length) {
    lines.push('', `❌ *${cancelled.length === 1 ? 'Ausfall' : 'Ausfälle'}:*`);
    for (const l of cancelled) lines.push(lessonLine(l));
  }
  if (irregular.length) {
    lines.push('', '🔄 *Supplierung / Änderung:*');
    for (const l of irregular) lines.push(lessonLine(l, { withRoom: true }));
  }
  if (notes.length) {
    lines.push('', 'ℹ️ *Hinweise:*');
    for (const l of notes) lines.push(lessonLine(l, { withRoom: true }));
  }
  return lines.join('\n');
}

/** Kompletter Stundenplan (!stundenplan). holiday wie bei formatChanges. */
export function formatTimetable({ date, lessons }, offsetDays, holiday = null) {
  const head = `🗓️ *Stundenplan – ${dateLabel(date, offsetDays)}*`;
  if (!lessons.length) {
    if (holiday) return `${head}\n🎉 ${formatHoliday(holiday)} – schulfrei!`;
    return `${head}\nKeine Stunden eingetragen (Wochenende/Ferien?).`;
  }
  const lines = [head, ''];
  for (const l of lessons) {
    const mark = l.code === 'cancelled' ? '❌' : l.code === 'irregular' ? '🔄' : '•';
    const strike = l.code === 'cancelled' ? '~' : '';
    let line = `${mark} ${cleanText(l.start, 10)}–${cleanText(l.end, 10)} ${strike}${cleanText(l.subject, 80)}${strike}`;
    if (l.group) line += ` (${cleanText(l.group, 40)})`;
    if (l.teacher) line += ` (${cleanText(l.teacher, 80)}${l.orgTeacher ? ` statt ${cleanText(l.orgTeacher, 80)}` : ''})`;
    if (l.room) line += `, Raum ${cleanText(l.room, 60)}`;
    if (l.text) line += ` – ${cleanText(l.text)}`;
    else if (l.topic) line += ` – ${cleanText(l.topic)}`;
    lines.push(line);
  }
  return lines.join('\n');
}

export async function changesMessage(offsetDays) {
  const date = viennaDate(offsetDays);
  // Ferien parallel holen; Fehler darf die Nachricht nicht brechen.
  const [tt, holidays] = await Promise.all([fetchTimetable(date), holidaysOrEmpty()]);
  logger.info(`WebUntis: ${tt.lessons.length} Stunden für ${date.toDateString()} geladen.`);
  return formatChanges(tt, offsetDays, holidayOn(holidays, date));
}

export async function timetableMessage(offsetDays) {
  const date = viennaDate(offsetDays);
  const [tt, holidays] = await Promise.all([fetchTimetable(date), holidaysOrEmpty()]);
  return formatTimetable(tt, offsetDays, holidayOn(holidays, date));
}
