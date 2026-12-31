import fs from 'node:fs';
import path from 'node:path';
import cron from 'node-cron';
import { DATA_DIR, getConfig, writeJsonAtomic } from './config.js';
import {
  changesMessage, viennaDate, viennaNowMinutes,
  fetchHolidays, holidayOn, formatHoliday,
} from './webuntis.js';
import { sendToGroup } from './whatsapp.js';
import * as logger from './logger.js';

let task = null;
let retryTimer = null;
let posting = false;

const LEDGER_PATH = path.join(DATA_DIR, 'last-post.json');

function readLedger() {
  try {
    return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Täglichen Post senden – mit Wiederholungen, falls WhatsApp/WebUntis
 * gerade nicht bereit sind. Ledger verhindert Doppel-Posts am selben Tag.
 * deadlineMin: bis zu dieser Vienna-Uhrzeit (Minuten) wird wiederholt.
 */
/** Retry-Abstand in Minuten: 3, 6, 12, dann 15. (Tests) */
export function retryDelayMin(retryCount) {
  return Math.min(3 * 2 ** retryCount, 15);
}

async function attemptDailyPost(deadlineMin, retryCount = 0) {
  if (posting) return;
  const today = viennaDate(0);
  const key = dateKey(today);
  if (readLedger().lastPostDate === key) {
    logger.info('Täglicher Post heute schon gesendet – überspringe.');
    return;
  }
  posting = true;
  try {
    // Ferien/Feiertag? Dann nicht posten (kein Spam in den Ferien) und
    // Ledger schreiben, damit auch kein Nachhol-Post kommt. Schlägt die
    // Ferien-Abfrage fehl, lieber wie bisher posten als an einem
    // Schultag still ausfallen.
    try {
      const holiday = holidayOn(await fetchHolidays(), today);
      if (holiday) {
        logger.info(`Heute Ferien/Feiertag (${formatHoliday(holiday)}) – täglicher Post übersprungen.`);
        try { writeJsonAtomic(LEDGER_PATH, { lastPostDate: key, skippedHoliday: holiday.name }); } catch { /* egal */ }
        return;
      }
    } catch (e) {
      logger.warn(`Ferien-Abfrage fehlgeschlagen (${e.message}) – poste wie bisher.`);
    }
    const msg = await changesMessage(0);
    await sendToGroup(getConfig().whatsapp.groupJid, msg);
    try { writeJsonAtomic(LEDGER_PATH, { lastPostDate: key }); } catch { /* egal */ }
    logger.info('Täglicher Post gesendet ✅');
  } catch (e) {
    logger.error(`Täglicher Post fehlgeschlagen: ${e.message}`);
    if (viennaNowMinutes() < deadlineMin) {
      const delayMin = retryDelayMin(retryCount);
      logger.info(`Neuer Versuch in ${delayMin} Minuten …`);
      retryTimer = setTimeout(
        () => attemptDailyPost(deadlineMin, retryCount + 1).catch(() => {}),
        delayMin * 60 * 1000
      );
      retryTimer.unref?.();
    } else {
      logger.error('Täglicher Post für heute aufgegeben (Wiederholungszeit vorbei).');
    }
  } finally {
    posting = false;
  }
}

/** Täglichen Post (Standard 06:00 Europe/Vienna, Mo–Fr) (neu) einplanen.
 *  Wirft nie – ein kaputter Zeitplan darf den Bot nicht crashen. */
export function scheduleDailyPost() {
  try {
    const s = getConfig().schedule;
    if (!s.enabled || !s.weekdays.length) {
      if (task) { task.stop(); task = null; }
      logger.info(s.enabled ? 'Täglicher Post: keine Wochentage gewählt – aus.' : 'Täglicher Post ist deaktiviert.');
      return;
    }
    const [hh, mm] = s.time.split(':').map(Number);
    const days = [...s.weekdays].sort((a, b) => a - b).join(',');
    const expr = `${mm} ${hh} * * ${days}`;
    if (!cron.validate(expr)) {
      logger.error(`Ungültiger Zeitplan (${expr}) – alter Zeitplan bleibt aktiv.`);
      return;
    }
    // Erst neuen Task erfolgreich anlegen, dann alten stoppen.
    const newTask = cron.schedule(
      expr,
      () => {
        logger.info('Täglicher Post startet …');
        attemptDailyPost(hh * 60 + mm + 90).catch(() => {});
      },
      { timezone: s.timezone }
    );
    if (task) task.stop();
    task = newTask;
    logger.info(`Täglicher Post geplant: ${s.time} (${s.timezone}), Wochentage ${days}.`);

    // Nachholen: Bot wurde nach der Post-Zeit gestartet (z. B. Render
    // aufgewacht) und heute ist noch kein Post raus -> jetzt senden,
    // aber nur bis 3 Stunden nach der geplanten Zeit.
    const nowMin = viennaNowMinutes();
    const schedMin = hh * 60 + mm;
    const today = viennaDate(0);
    if (
      s.weekdays.includes(today.getDay()) &&
      nowMin >= schedMin && nowMin <= schedMin + 180 &&
      readLedger().lastPostDate !== dateKey(today)
    ) {
      logger.info('Täglicher Post heute verpasst – hole ihn jetzt nach …');
      attemptDailyPost(schedMin + 180).catch(() => {});
    }
  } catch (e) {
    logger.error(`Zeitplan konnte nicht gesetzt werden: ${e.message}`);
  }
}

export function stopScheduler() {
  if (task) { task.stop(); task = null; }
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}
