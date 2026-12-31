// Schulsuche über das öffentliche WebUntis-Schulverzeichnis.
// POST https://schoolsearch.webuntis.com/schoolquery2
//   {"id":"...","method":"searchSchool","params":[{"search":"Wien"}],"jsonrpc":"2.0"}
// Antwort: { result: { size, schools: [{ loginName, displayName, address, server }] } }
// Fallback-Host: mobile.webuntis.com/ms/schoolquery2

const SEARCH_URLS = [
  'https://schoolsearch.webuntis.com/schoolquery2',
  'https://mobile.webuntis.com/ms/schoolquery2',
];

/**
 * Server-Angabe auf einen gültigen Schul-Host normalisieren.
 * Nur "<name>.webuntis.com" ist erlaubt – so können Zugangsdaten nie an
 * einen fremden Host geschickt werden (kein Userinfo-/Port-/IP-Trick).
 * Ungültig -> ''.
 */
export function normalizeServer(server) {
  if (typeof server !== 'string') return '';
  let s = server.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '');
  s = s.split(/[/?#]/)[0];
  if (!/^[a-z0-9-]+\.webuntis\.com$/.test(s)) return '';
  return s;
}

export function isValidSchoolServer(server) {
  return normalizeServer(server) !== '' && normalizeServer(server) === String(server).trim().toLowerCase();
}

/** Eine Schule aus der API-Antwort in unser Format bringen (oder null). */
export function mapSchool(s) {
  if (!s || typeof s !== 'object') return null;
  const loginName = typeof s.loginName === 'string' ? s.loginName.trim() : '';
  const server = normalizeServer(s.server);
  if (!loginName || !server) return null;
  return {
    loginName,
    displayName: (typeof s.displayName === 'string' && s.displayName.trim()) || loginName,
    address: typeof s.address === 'string' ? s.address.trim() : '',
    server,
  };
}

class SchoolSearchError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** API-Antwort parsen. Wirft SchoolSearchError, [] bei "nichts gefunden". */
export function parseSchoolSearchResponse(data) {
  if (data?.error) {
    const code = Number(data.error.code);
    if (code === -6003) {
      throw new SchoolSearchError(
        'Zu viele Treffer – bitte Suche verfeinern, z. B. genauer Schulname ' +
        'statt nur der Stadt (z. B. „Kollegium Kalksburg“ statt „Wien“).',
        'TOO_MANY'
      );
    }
    // Upstream-Text nicht roh übernehmen (XSS/Log-Sicherheit), nur Code.
    throw new SchoolSearchError(`Schulsuche: WebUntis-Fehler (Code ${Number.isFinite(code) ? code : '?'}).`, 'UPSTREAM');
  }
  const schools = data?.result?.schools;
  if (!Array.isArray(schools)) {
    throw new SchoolSearchError('Schulsuche: Unerwartete Antwort von WebUntis.', 'BAD_SHAPE');
  }
  const seen = new Set();
  const mapped = [];
  for (const raw of schools) {
    const s = mapSchool(raw);
    if (!s) continue;
    const key = `${s.loginName}@${s.server}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mapped.push(s);
  }
  if (schools.length > 0 && mapped.length === 0) {
    throw new SchoolSearchError('Schulsuche: Unerwartete Antwort von WebUntis.', 'BAD_SHAPE');
  }
  return mapped.slice(0, 50);
}

/**
 * Schulen suchen (Name oder Ort, mind. 2 Zeichen).
 * fetchImpl ist für Tests injizierbar.
 */
export async function searchSchools(query, fetchImpl = fetch) {
  const q = String(query ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (q.length < 2) return [];
  const body = JSON.stringify({
    id: 'klassen-bot',
    method: 'searchSchool',
    params: [{ search: q }],
    jsonrpc: '2.0',
  });
  let lastError;
  for (const url of SEARCH_URLS) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(8000),
      });
      // Body zuerst parsen: JSON-RPC-Fehler (z. B. -6003) können auch
      // mit HTTP 400 kommen.
      const data = await res.json().catch(() => null);
      if (data) return parseSchoolSearchResponse(data);
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      // Nur "zu viele Treffer" ist ein endgültiger Nutzerfehler;
      // alles andere darf den Fallback-Host probieren.
      if (e?.code === 'TOO_MANY') throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }
  const detail = /timeout|aborted/i.test(lastError?.message ?? '')
    ? 'Zeitüberschreitung'
    : (lastError?.message ?? 'Netzwerkfehler');
  throw new Error(
    `Schulsuche nicht erreichbar (${detail}). ` +
    'Bitte Internetverbindung prüfen oder Schule unten manuell eintragen (Erweitert).'
  );
}
