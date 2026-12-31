import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT_DIR } from './config.js';
import { connectWhatsApp, disconnectWhatsApp } from './whatsapp.js';
import { scheduleDailyPost, stopScheduler } from './scheduler.js';
import { startDashboard } from './dashboard.js';
import { stopTeamsPolling } from './teams.js';
import { acquireInstanceLock, releaseInstanceLock } from './lock.js';
import * as logger from './logger.js';

// .env laden (DASHBOARD_PASSWORD, CONFIG_JSON, …), falls vorhanden.
try {
  const envPath = path.join(ROOT_DIR, '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
} catch (e) {
  console.error(`.env konnte nicht geladen werden: ${e.message}`);
}

process.on('unhandledRejection', (e) => {
  logger.error(`Unbehandelter Fehler: ${e?.message ?? e}`);
});
process.on('uncaughtException', (e) => {
  logger.error(`Kritischer Fehler: ${e?.message ?? e} – Bot beendet sich, bitte neu starten.`);
  setTimeout(() => process.exit(1), 500).unref?.();
});

// Bot-Hosting.net vergibt den Port über SERVER_PORT, andere Hoster über PORT.
const rawPort = process.env.SERVER_PORT || process.env.PORT;
let port = Number(rawPort) || 3000;
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  logger.error(`Ungültiger Port "${rawPort}" (SERVER_PORT/PORT), nutze 3000.`);
  port = 3000;
}

loadConfig();
acquireInstanceLock(); // warnt, wenn schon eine Instanz läuft
const server = startDashboard(port);
scheduleDailyPost();
connectWhatsApp().catch((e) => logger.error(`WhatsApp-Start fehlgeschlagen: ${e.message}`));

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} erhalten – Bot fährt sauber herunter …`);
  stopScheduler();
  releaseInstanceLock();
  stopTeamsPolling();
  disconnectWhatsApp();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
