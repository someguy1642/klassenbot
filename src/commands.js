import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import {
  changesMessage, timetableMessage, fetchTimetable, fetchTimetables, viennaDate,
  viennaNowMinutes, dateLabel, formatChanges, cleanText, webuntisConfigured,
  fetchHolidays, holidaysOrEmpty, holidayOn, formatHoliday, buildFerienMessage,
} from './webuntis.js';
import { schularbeitFiles, teamsStatus } from './teams.js';
import { loadUploads, uploadUrl } from './uploads.js';
import * as logger from './logger.js';

export const COMMANDS = [
  { cmd: '!ausfall', desc: 'Ausfälle & Supplierung heute (auch: !ausfall morgen)' },
  { cmd: '!morgen', desc: 'Ausfälle & Supplierung morgen' },
  { cmd: '!heute', desc: 'Tagesüberblick: Beginn, Ende, Änderungen' },
  { cmd: '!stundenplan', desc: 'Stundenplan heute (auch: !stundenplan morgen)' },
  { cmd: '!woche', desc: 'Ausfälle der nächsten Schultage' },
  { cmd: '!naechste', desc: 'Nächste Stunde' },
  { cmd: '!frei', desc: 'Wann ist heute aus? + Freistunden' },
  { cmd: '!ferien', desc: 'Aktuelle + nächste Ferien' },
  { cmd: '!schularbeit', desc: 'Nächste Schularbeit + Stoff (auch: !schularbeit mathe, !schularbeit alle)' },
  { cmd: '!ping', desc: 'Lebt der Bot?' },
  { cmd: '!info', desc: 'Bot-Status' },
  { cmd: '!hilfe', desc: 'Diese Hilfe' },
];

const ALIASES = {
  '!schularbeiten': '!schularbeit',
  '!tests': '!schularbeit',
  '!test': '!schularbeit',
  '!termine': '!schularbeit',
  '!help': '!hilfe',
  '!plan': '!stundenplan',
  '!ausfälle': '!ausfall',
  '!ausfaelle': '!ausfall',
  '!nächste': '!naechste',
  '!next': '!naechste',
  '!feiertag': '!ferien',
  '!feiertage': '!ferien',
};

function helpMessage() {
  return ['🤖 *Klassen-Bot – Befehle:*', ...COMMANDS.map((c) => `${c.cmd} – ${c.desc}`)].join('\n');
}

/** "heute|morgen|übermorgen|montag…" als Tages-Offset, sonst null. */
export function dayOffsetFromArg(arg) {
  if (!arg) return null;
  const a = arg.toLowerCase().trim().split(/\s+/)[0];
  if (a === 'heute') return 0;
  if (a === 'morgen') return 1;
  if (a === 'übermorgen' || a === 'uebermorgen') return 2;
  const days = { sonntag: 0, montag: 1, dienstag: 2, mittwoch: 3, donnerstag: 4, freitag: 5, samstag: 6 };
  if (a in days) {
    const today = viennaDate(0).getDay();
    return (days[a] - today + 7) % 7; // 0 = heute gemeint
  }
  return null;
}

function activeLessons(lessons) {
  return lessons.filter((l) => l.code !== 'cancelled');
}

async function heuteMessage() {
  const date = viennaDate(0);
  const [{ lessons }, holidays] = await Promise.all([fetchTimetable(date), holidaysOrEmpty()]);
  const head = `📚 *${dateLabel(date, 0)}*`;
  if (!lessons.length) {
    const holiday = holidayOn(holidays, date);
    if (holiday) return `${head}\n🎉 ${formatHoliday(holiday)} – schulfrei!`;
    return `${head}\n🎉 Keine Stunden eingetragen (Wochenende/Ferien?).`;
  }
  const active = activeLessons(lessons);
  const lines = [head];
  if (!active.length) {
    lines.push('🎉 Alle Stunden fallen aus – schulfrei!');
  } else {
    lines.push(`🕗 Beginn: ${active[0].start} (${active[0].subject})`);
    lines.push(`🏁 Ende: ${active[active.length - 1].end} (${active[active.length - 1].subject})`);
    lines.push(`📖 ${active.length} Stunde${active.length === 1 ? '' : 'n'}${lessons.length > active.length ? `, ${lessons.length - active.length} fällt aus` : ''}`);
  }
  const changes = formatChanges({ date, lessons }, 0).split('\n').slice(1).join('\n');
  if (!changes.startsWith('✅')) lines.push('', changes);
  return lines.join('\n');
}

async function wocheMessage() {
  const holidays = await holidaysOrEmpty();
  const lines = ['📅 *Ausfälle – nächste Schultage:*'];
  const skipped = []; // Ferien im Scan-Fenster, je Eintrag einmal
  const schoolDays = []; // {date, offset}
  // Bis zu 14 Tage scannen, damit in den Ferien die ersten 5 echten
  // Schultage danach noch gezeigt werden. Wochenende + Ferien überspringen.
  for (let offset = 0; offset < 14 && schoolDays.length < 5; offset++) {
    const date = viennaDate(offset);
    const holiday = holidayOn(holidays, date);
    if (holiday && !skipped.includes(holiday)) skipped.push(holiday);
    if (date.getDay() === 0 || date.getDay() === 6 || holiday) continue;
    schoolDays.push({ date, offset });
  }
  // Alle Tage in einer WebUntis-Session statt 5 Logins nacheinander.
  const timetables = await fetchTimetables(schoolDays.map((d) => d.date));
  if (skipped.length) {
    lines.push(`🎉 Ferien: ${skipped.map(formatHoliday).join('; ')} – übersprungen.`);
  }
  schoolDays.forEach(({ offset }, i) => {
    lines.push('', formatChanges(timetables[i], offset));
  });
  if (!schoolDays.length) lines.push('Keine Schultage in den nächsten 14 Tagen.');
  return lines.join('\n');
}

async function naechsteMessage() {
  const nowMin = viennaNowMinutes();
  const today = await fetchTimetable(viennaDate(0));
  const upcoming = activeLessons(today.lessons).filter((l) => {
    const [h, m] = l.start.split(':').map(Number);
    return h * 60 + m > nowMin;
  });
  const current = activeLessons(today.lessons).find((l) => {
    const [sh, sm] = l.start.split(':').map(Number);
    const [eh, em] = l.end.split(':').map(Number);
    return sh * 60 + sm <= nowMin && nowMin < eh * 60 + em;
  });
  const lines = [];
  if (current) lines.push(`▶️ *Gerade:* ${current.start}–${current.end} ${current.subject}${current.room ? `, Raum ${current.room}` : ''}`);
  if (upcoming.length) {
    const l = upcoming[0];
    lines.push(`⏭️ *Nächste Stunde:* ${l.start}–${l.end} ${l.subject}${l.teacher ? ` (${l.teacher})` : ''}${l.room ? `, Raum ${l.room}` : ''}${l.code === 'irregular' ? ' 🔄' : ''}`);
    return lines.join('\n');
  }
  if (current) {
    lines.push('🏁 Danach ist aus.');
    return lines.join('\n');
  }
  // Heute nichts mehr -> nächsten Schultag suchen (bis 14 Tage vorwärts,
  // Wochenende + Ferien überspringen).
  const holidays = await holidaysOrEmpty();
  const todayHoliday = holidayOn(holidays, viennaDate(0));
  const head = todayHoliday
    ? `🎉 ${formatHoliday(todayHoliday)} – schulfrei!`
    : '⏭️ Heute keine Stunden mehr.';
  const candidates = [];
  for (let offset = 1; offset <= 14; offset++) {
    const date = viennaDate(offset);
    if (date.getDay() === 0 || date.getDay() === 6 || holidayOn(holidays, date)) continue;
    candidates.push({ date, offset });
  }
  // In Vierer-Blöcken in je einer Session holen: schnell, ohne unnötig
  // alle 14 Tage zu laden, wenn morgen schon Schule ist.
  for (let i = 0; i < candidates.length; i += 4) {
    const chunk = candidates.slice(i, i + 4);
    const timetables = await fetchTimetables(chunk.map((c) => c.date));
    for (let j = 0; j < chunk.length; j++) {
      const first = activeLessons(timetables[j].lessons)[0];
      if (!first) continue;
      const { date, offset } = chunk[j];
      const when = offset === 1 ? '*Morgen*' : `*Nächster Schultag: ${dateLabel(date, offset)}*`;
      return `${head}\n${when} geht es um ${first.start} mit ${first.subject} los${first.room ? ` (Raum ${first.room})` : ''}.`;
    }
  }
  return `${head}\nIn den nächsten 14 Tagen keine Stunden eingetragen. 🎉`;
}

async function freiMessage() {
  const date = viennaDate(0);
  const [{ lessons }, holidays] = await Promise.all([fetchTimetable(date), holidaysOrEmpty()]);
  if (!lessons.length) {
    const holiday = holidayOn(holidays, date);
    if (holiday) return `🎉 *${dateLabel(date, 0)}*: ${formatHoliday(holiday)} – schulfrei!`;
    return `🎉 *${dateLabel(date, 0)}*: Keine Stunden – frei!`;
  }
  const active = activeLessons(lessons);
  if (!active.length) return `🎉 *${dateLabel(date, 0)}*: Alle Stunden fallen aus – schulfrei!`;
  const lines = [`🏁 *Heute aus um ${active[active.length - 1].end}* (letzte Stunde: ${active[active.length - 1].subject})`];
  const gaps = [];
  for (let i = 1; i < active.length; i++) {
    const prevEnd = active[i - 1].endRaw;
    const start = active[i].startRaw;
    const toMin = (t) => Math.floor(t / 100) * 60 + (t % 100);
    const gap = toMin(start) - toMin(prevEnd);
    if (gap >= 20) gaps.push(`• ${active[i - 1].end}–${active[i].start} (${gap} Min.)`);
  }
  if (gaps.length) lines.push('', '☕ *Freistunden/Pausen:*', ...gaps);
  return lines.join('\n');
}

async function ferienMessage() {
  // Fehler hier nicht schlucken: „keine Ferien“ wäre eine falsche Aussage.
  const holidays = await fetchHolidays();
  return buildFerienMessage(holidays, viennaDate(0));
}

function infoMessage() {
  const cfg = getConfig();
  const s = cfg.schedule;
  const lines = [
    '🤖 *Klassen-Bot*',
    `🏫 WebUntis: ${webuntisConfigured() ? `konfiguriert (${cleanText(cfg.webuntis.school, 40)}${cfg.webuntis.className ? `, Klasse ${cleanText(cfg.webuntis.className, 20)}` : ''})` : 'nicht konfiguriert'}`,
    `🟣 Teams: ${teamsStatus().connected ? 'verbunden' : 'nicht verbunden'}`,
    `⏰ Täglicher Post: ${s.enabled && s.weekdays.length ? `${s.time} Uhr (${s.timezone})` : 'aus'}`,
    '💬 Alle Befehle: !hilfe',
  ];
  return lines.join('\n');
}

// Datei nur neu parsen, wenn sie sich geändert hat (mtime + Größe).
let schularbeitenCache = null; // {mtimeMs, size, items}

/** Schularbeiten aus data/schularbeiten.json robust lesen. */
export function loadSchularbeiten() {
  const file = path.join(DATA_DIR, 'schularbeiten.json');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') { schularbeitenCache = null; return []; }
    throw new Error('schularbeiten.json kann nicht gelesen werden.');
  }
  if (schularbeitenCache?.mtimeMs === stat.mtimeMs && schularbeitenCache.size === stat.size) {
    return schularbeitenCache.items;
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error('schularbeiten.json kann nicht gelesen werden.');
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('schularbeiten.json ist kaputt (JSON-Fehler) – bitte Datei prüfen.');
  }
  const items = Array.isArray(data?.schularbeiten) ? data.schularbeiten : null;
  if (!items) throw new Error('schularbeiten.json: "schularbeiten" muss eine Liste sein.');
  const valid = [];
  for (const i of items) {
    if (!i || typeof i !== 'object') continue;
    const fach = cleanText(i.fach, 60);
    const datum = typeof i.datum === 'string' ? i.datum.trim() : '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datum);
    if (!fach || !m) {
      logger.warn(`schularbeiten.json: Eintrag übersprungen (fach/datum ungültig): ${JSON.stringify(i).slice(0, 120)}`);
      continue;
    }
    const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (date.getFullYear() !== Number(m[1]) || date.getMonth() !== Number(m[2]) - 1 || date.getDate() !== Number(m[3])) {
      logger.warn(`schularbeiten.json: Datum existiert nicht: ${datum}`);
      continue;
    }
    valid.push({ fach, datum, date, stoff: cleanText(i.stoff, 500) });
  }
  const seen = new Set();
  const deduped = valid.filter((i) => {
    const k = `${i.datum}|${i.fach}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  schularbeitenCache = { mtimeMs: stat.mtimeMs, size: stat.size, items: deduped };
  return deduped;
}

/** Fachnamen/Abkürzungen auf eine vergleichbare Form bringen. */
export function normalizeSubject(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const SUBJECT_ALIASES = {
  mathe: 'mathematik', mathematik: 'mathematik',
  deutsch: 'deutsch',
  englisch: 'englisch', english: 'englisch', eng: 'englisch',
  bio: 'biologie', biologie: 'biologie',
  physik: 'physik', phy: 'physik',
  chemie: 'chemie', che: 'chemie',
  geo: 'geographie', geographie: 'geographie', geografie: 'geographie', gwk: 'geographie',
  geschichte: 'geschichte', gsp: 'geschichte', gsk: 'geschichte',
  latein: 'latein', lat: 'latein',
  franz: 'franzoesisch', franzoesisch: 'franzoesisch',
  spanisch: 'spanisch', spa: 'spanisch',
  italienisch: 'italienisch', ital: 'italienisch',
  russisch: 'russisch', griechisch: 'griechisch',
  informatik: 'informatik', info: 'informatik', edv: 'informatik',
  sport: 'sport', turnen: 'sport', bewegung: 'sport',
  musik: 'musik', kunst: 'kunst', religion: 'religion', ethik: 'ethik',
  psychologie: 'psychologie', philosophie: 'philosophie',
  betriebswirtschaft: 'betriebswirtschaft', bw: 'betriebswirtschaft',
  rechnungswesen: 'rechnungswesen', rw: 'rechnungswesen',
};

function canonicalSubject(s) {
  const n = normalizeSubject(s);
  return SUBJECT_ALIASES[n] ?? n;
}

/** Passt die Fach-Eingabe (z. B. „mathe“) zum eingetragenen Fach? */
export function subjectMatches(fach, query) {
  const q = normalizeSubject(query);
  if (!q) return false;
  const f = normalizeSubject(fach);
  if (canonicalSubject(fach) === canonicalSubject(query)) return true;
  // Teiltreffer: „math“ -> „Mathematik“, „franz“ -> „Französisch“
  return f.startsWith(q) || f.includes(q) || canonicalSubject(fach).startsWith(q);
}

/** Kommende Schularbeiten (ab heute), nach Datum sortiert. */
export function upcomingSchularbeiten(items, today) {
  return items.filter((i) => i.date >= today).sort((a, b) => a.date - b.date);
}

/**
 * Nächste Schularbeit: ohne Fach die allererste kommende,
 * mit Fach die erste kommende in diesem Fach. Sonst null.
 */
export function nextSchularbeit(items, { today, fach = '' } = {}) {
  const upcoming = upcomingSchularbeiten(items, today);
  if (!fach) return upcoming[0] ?? null;
  return upcoming.find((i) => subjectMatches(i.fach, fach)) ?? null;
}

function schularbeitLine(i, today) {
  const d = i.date.toLocaleDateString('de-AT', { weekday: 'short', day: '2-digit', month: '2-digit' });
  const inDays = Math.round((i.date - today) / 86400000);
  const rel = inDays === 0 ? 'heute!' : inDays === 1 ? 'morgen' : `in ${inDays} Tagen`;
  return `• *${i.fach}* – ${d} (${rel})${i.stoff ? `\n  Stoff: ${i.stoff}` : ''}`;
}

/**
 * Antwort für !schularbeit bauen (rein, für Tests):
 * ohne Argument nur die nächste, mit Fach die nächste in dem Fach,
 * mit „alle“ alle kommenden. files = Teams-Dateien (optional).
 */
export function buildSchularbeitenMessage(arg, { items, today, files = [], teamsError = false, uploads = [] }) {
  const upcoming = upcomingSchularbeiten(items, today);
  const lines = [];
  const showUploads = () => {
    if (uploads.length) {
      lines.push('', '📎 *Hochgeladener Stoff:*');
      for (const u of uploads.slice(0, 10)) lines.push(`• ${cleanText(u.title || u.name, 120)} (${cleanText(u.subject, 60)})\n  ${u.url}`);
    }
  };
  const showFiles = () => {
    if (files.length) {
      lines.push('', '📂 *Stoff aus Teams:*');
      for (const f of files) lines.push(`• ${cleanText(f.name, 120)}\n  ${f.url}`);
    } else if (teamsError) {
      lines.push('', '⚠️ Teams-Stoff konnte gerade nicht geladen werden.');
    }
  };

  if (!upcoming.length) {
    lines.push('📝 Keine kommenden Schularbeiten eingetragen. 🎉');
    showUploads();
    return lines.join('\n');
  }

  const a = normalizeSubject(arg);
  if (a === 'alle' || a === 'all') {
    lines.push('📝 *Kommende Schularbeiten:*', '');
    for (const i of upcoming.slice(0, 10)) lines.push(schularbeitLine(i, today));
    if (upcoming.length > 10) lines.push(`… und ${upcoming.length - 10} weitere.`);
    showUploads(); showFiles();
    return lines.join('\n');
  }

  if (!a) {
    const next = upcoming[0];
    lines.push('📝 *Nächste Schularbeit:*', '', schularbeitLine(next, today));
    showUploads(); showFiles();
    if (upcoming.length > 1) lines.push('', 'Alle anzeigen: !schularbeit alle · Bestimmtes Fach: !schularbeit mathe');
    return lines.join('\n');
  }

  const next = nextSchularbeit(items, { today, fach: arg });
  if (!next) {
    const faecher = [...new Map(upcoming.map((i) => [i.fach, i])).values()]
      .map((i) => `${i.fach} (${i.date.toLocaleDateString('de-AT', { day: '2-digit', month: '2-digit' })})`);
    lines.push(`🤔 Keine kommende Schularbeit in „${cleanText(arg, 40)}“ gefunden.`);
    lines.push('', `Fächer mit Schularbeiten: ${faecher.join(', ')}`);
    lines.push('Alle anzeigen: !schularbeit alle');
    return lines.join('\n');
  }
  lines.push(`📝 *Nächste Schularbeit in ${next.fach}:*`, '', schularbeitLine(next, today));
  showUploads(); showFiles();
  return lines.join('\n');
}

async function schularbeitenMessage(arg = '') {
  const items = loadSchularbeiten();
  const today = viennaDate(0);
  const upcoming = upcomingSchularbeiten(items, today);
  const a = normalizeSubject(arg);

  // Teams-Dateien nur für die gezeigte(n) Schularbeit(en) suchen.
  let files = [];
  let teamsError = false;
  if (teamsStatus().connected && upcoming.length) {
    let faecher = null;
    if (a === 'alle' || a === 'all') faecher = upcoming.map((i) => i.fach);
    else if (!a) faecher = [upcoming[0].fach];
    else {
      const next = nextSchularbeit(items, { today, fach: arg });
      if (next) faecher = [next.fach];
    }
    if (faecher) {
      files = await schularbeitFiles(faecher);
      teamsError = !files.length && Boolean(teamsStatus().lastError);
    }
  }
  const allUploads = loadUploads().map(u => ({ ...u, url: uploadUrl(u) }));
  let uploads = [];
  if (a === 'alle' || a === 'all') uploads = allUploads;
  else if (!a) uploads = upcoming.length ? allUploads.filter(u => subjectMatches(u.subject, upcoming[0].fach) || subjectMatches(upcoming[0].fach, u.subject)) : allUploads.slice(0, 5);
  else uploads = allUploads.filter(u => subjectMatches(u.subject, arg) || subjectMatches(arg, u.subject));
  return buildSchularbeitenMessage(arg, { items, today, files, teamsError, uploads });
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[a.length][b.length];
}

/**
 * Befehl parsen: Token normalisieren (Satzzeichen am Ende, "! hilfe",
 * Großschreibung), Aliase auflösen.
 * Gibt {cmd, arg} oder null zurück.
 */
export function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.trim().replace(/^[*_~>]+/, '').trim();
  const m = /^!\s*([^\s]+)(?:\s+(.*))?$/s.exec(cleaned);
  if (!m) return null;
  let cmd = '!' + m[1].toLowerCase().replace(/[.!?,;:*_~`]+$/, '');
  const arg = (m[2] ?? '').trim().toLowerCase();
  if (ALIASES[cmd]) cmd = ALIASES[cmd];
  return { cmd, arg };
}

/** Antwort auf einen Befehl oder null, wenn kein (bekannter) Befehl. */
export async function handleCommand(text) {
  const parsed = parseCommand(text);
  if (!parsed) return null;
  const { cmd, arg } = parsed;
  switch (cmd) {
    case '!ausfall': {
      const offset = dayOffsetFromArg(arg);
      if (arg && offset === null) return '🤔 Meintest du `!ausfall heute`, `!ausfall morgen` oder einen Wochentag?';
      return changesMessage(offset ?? 0);
    }
    case '!morgen':
      return changesMessage(1);
    case '!heute':
      return heuteMessage();
    case '!stundenplan': {
      const offset = dayOffsetFromArg(arg);
      if (arg && offset === null) return '🤔 Meintest du `!stundenplan heute`, `!stundenplan morgen` oder einen Wochentag?';
      return timetableMessage(offset ?? 0);
    }
    case '!woche':
      return wocheMessage();
    case '!naechste':
      return naechsteMessage();
    case '!frei':
      return freiMessage();
    case '!ferien':
      return ferienMessage();
    case '!schularbeit':
      return schularbeitenMessage(arg);
    case '!ping':
      return '🏓 Pong! Bot läuft.';
    case '!info':
      return infoMessage();
    case '!hilfe':
      return helpMessage();
    default: {
      // Nur bei Fast-Treffern helfen, sonst still bleiben (fremde Bots).
      const known = COMMANDS.map((c) => c.cmd);
      const near = known.find((k) => editDistance(cmd, k) <= 2 || k.startsWith(cmd) || cmd.startsWith(k));
      if (near) return `🤔 Meintest du ${near}? Alle Befehle: !hilfe`;
      return null;
    }
  }
}
