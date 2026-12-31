import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import * as logger from './logger.js';

/**
 * Zwei-Instanzen-Warnung: Lock-Datei mit PID + Heartbeat in data/.
 * Läuft schon eine Instanz mit demselben Datenordner, warnt der Bot
 * laut (Log + Dashboard-Status), startet aber trotzdem – ein harter
 * Stopp würde auf Hosts mit altem Lock mehr schaden als nutzen.
 * Instanzen auf verschiedenen Rechnern sehen sich hier nicht; dort
 * bleibt WhatsApps „connectionReplaced“ die Sicherung.
 */
const LOCK_PATH = path.join(DATA_DIR, 'bot.lock');
const HEARTBEAT_MS = 60 * 1000;
const STALE_MS = 3 * HEARTBEAT_MS;

let heartbeatTimer = null;
let warning = null;

export function getInstanceWarning() {
  return warning;
}

/**
 * Entscheidung zum vorhandenen Lock (rein, für Tests):
 * 'own' = wir selbst, 'warn' = andere lebende Instanz, 'take' = frei/veraltet.
 */
export function evaluateLock(existing, { now = Date.now(), ownPid = process.pid, pidAlive = () => false } = {}) {
  if (!existing || typeof existing !== 'object') return 'take';
  if (existing.pid === ownPid) return 'own';
  const heartbeatAt = Number(existing.heartbeatAt) || 0;
  if (now - heartbeatAt > STALE_MS) return 'take'; // abgestürzt / nicht beendet
  if (existing.pid && !pidAlive(existing.pid)) return 'take';
  return 'warn';
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // existiert, gehört nur jemand anderem
  }
}

function writeLock(startedAt) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    LOCK_PATH,
    JSON.stringify({ pid: process.pid, startedAt, heartbeatAt: Date.now() }),
    { mode: 0o600 }
  );
}

export function acquireInstanceLock() {
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
  } catch { /* kein/kaputter Lock -> übernehmen */ }
  const decision = evaluateLock(existing, { pidAlive });
  if (decision === 'warn') {
    warning =
      `⚠️ Es läuft schon eine Bot-Instanz (PID ${existing.pid}, seit ` +
      `${new Date(existing.startedAt).toLocaleString('de-AT')}). Nur eine Instanz darf laufen – ` +
      'sonst kämpfen beide um die WhatsApp-Kopplung und posten doppelt!';
    logger.error(warning);
  }
  const startedAt = Date.now();
  try {
    writeLock(startedAt);
  } catch (e) {
    logger.warn(`Instanz-Lock konnte nicht geschrieben werden: ${e.message}`);
    return;
  }
  heartbeatTimer = setInterval(() => {
    try {
      const current = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      if (current.pid !== process.pid) return; // andere Instanz hat übernommen
      writeLock(startedAt);
    } catch { /* egal */ }
  }, HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

export function releaseInstanceLock() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  try {
    const current = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
    if (current.pid === process.pid) fs.unlinkSync(LOCK_PATH);
  } catch { /* egal */ }
}
