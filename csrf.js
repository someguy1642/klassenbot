import crypto from 'node:crypto';

// CSRF-Schutz für Dashboard-POSTs, der auch hinter Proxys funktioniert
// (Google Cloud Shell Web Preview, Render, ...).
//
// Hintergrund: Hinter dem Cloud-Shell-Proxy sieht der Browser die Seite als
// https://3000-cs-...cloudshell.dev, der Bot selbst aber Host: 127.0.0.1:3000.
// Ein reiner Origin-vs-Host-Vergleich lehnt dann legitime POSTs ab
// ("Cross-Site-Anfrage abgelehnt").
//
// Zwei Schichten (Defense in Depth):
// 1. CSRF-Token: Der Server erzeugt pro Start ein Zufalls-Token, bettet es
//    in die Dashboard-Seite ein (Meta-Tag) und das Frontend schickt es als
//    X-CSRF-Token-Header bei jedem POST mit. Eine fremde Website kann das
//    Token nicht lesen (Same-Origin-Policy), also auch nicht mitschicken.
// 2. Origin-Check als Fallback: Origin/Referer-Host muss zum Host- oder
//    X-Forwarded-Host-Header passen (Proxy meldet den öffentlichen Host).
//    Browser können weder Origin noch X-Forwarded-Host fälschen, daher
//    bleibt ein Cross-Site-POST von einer fremden Seite abgelehnt.

export function createCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const ha = crypto.createHash('sha256').update(String(given)).digest();
  const hb = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function firstHeader(value) {
  return Array.isArray(value) ? value[0] : value;
}

// Hosts, unter denen das Dashboard für den Browser erreichbar ist:
// direkt (Host) und hinter einem Proxy (X-Forwarded-Host, erster Eintrag).
export function allowedHosts(headers = {}) {
  const hosts = new Set();
  for (const raw of [headers.host, firstHeader(headers['x-forwarded-host'])]) {
    if (!raw) continue;
    const first = String(raw).split(',')[0].trim().toLowerCase();
    if (first) hosts.add(first);
  }
  return hosts;
}

export function originHost(value) {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

// Prüft einen POST. Rückgabe: { ok: true, via } oder { ok: false, error }.
export function checkCsrf(headers = {}, expectedToken = '') {
  // Schicht 1: gültiges Token beweist, dass die Anfrage von der
  // Dashboard-Seite selbst kommt – egal, welcher Proxy dazwischen hängt.
  const token = firstHeader(headers['x-csrf-token']);
  if (token && tokenMatches(token, expectedToken)) {
    return { ok: true, via: 'token' };
  }

  // Browser melden Cross-Site-Fetches/Formulare explizit.
  if (headers['sec-fetch-site'] === 'cross-site') {
    return { ok: false, error: 'Cross-Site-Anfrage abgelehnt.' };
  }

  // Schicht 2: Origin (Fallback Referer) gegen Host/X-Forwarded-Host.
  const source = firstHeader(headers.origin) || firstHeader(headers.referer) || firstHeader(headers.referrer);
  if (!source) {
    // Kein Origin = kein Browser-POST (z. B. curl). Browser schicken bei
    // POSTs immer einen Origin, daher ist das kein CSRF-Vektor.
    return { ok: true, via: 'no-origin' };
  }
  const host = originHost(source);
  if (!host) return { ok: false, error: 'Ungültiger Origin.' };
  if (allowedHosts(headers).has(host)) return { ok: true, via: 'origin' };
  return { ok: false, error: 'Cross-Site-Anfrage abgelehnt.' };
}
