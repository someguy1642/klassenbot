// Kleiner Logger: Konsole + Ringpuffer fürs Dashboard.
const MAX = 300;
const MAX_LEN = 500;
const entries = [];

export function log(level, msg) {
  // Log-Injection verhindern: Steuerzeichen/Zeilenumbrüche raus, Länge deckeln.
  let clean = String(msg).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (clean.length > MAX_LEN) clean = clean.slice(0, MAX_LEN) + '…';
  const line = { time: new Date().toISOString(), level, msg: clean };
  entries.push(line);
  if (entries.length > MAX) entries.shift();
  const ts = new Date(line.time).toLocaleTimeString('de-AT');
  console.log(`[${ts}] [${level}] ${line.msg}`);
}

export const info = (m) => log('info', m);
export const warn = (m) => log('warn', m);
export const error = (m) => log('error', m);

export function getLogs(limit = MAX) {
  return entries.slice(-limit).reverse();
}
