import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeConfig, defaultConfig } from '../src/config.js';
import { normalizeServer, parseSchoolSearchResponse, searchSchools } from '../src/schoolsearch.js';
import {
  parseCommand, dayOffsetFromArg, handleCommand, COMMANDS,
  subjectMatches, nextSchularbeit, buildSchularbeitenMessage,
} from '../src/commands.js';
import {
  formatChanges, formatTimetable, dateLabel, cleanText, fmtTime,
  parseHolidays, holidayOn, formatHoliday, buildFerienMessage,
  timetableTtlMs, staleUsable, isRetryableWebUntisError, viennaDate,
} from '../src/webuntis.js';
import { evaluateLock } from '../src/lock.js';
import { retryDelayMin } from '../src/scheduler.js';
import {
  graphRetryDelayMs, createPkcePair, pkceChallenge, createLoginState,
  validateRedirectUri, deriveRedirectUri, friendlyAuthError,
  startBrowserLogin, handleBrowserCallback, disconnectTeams, teamsStatus,
} from '../src/teams.js';
import { withTimeout, cooldownKeyFor } from '../src/whatsapp.js';
import { createCsrfToken, tokenMatches, allowedHosts, checkCsrf } from '../src/csrf.js';

test('Config: falsche Typen werden verworfen, leere Wochentage bleiben leer', () => {
  const { config, problems } = sanitizeConfig({
    webuntis: { school: ' kalksburg ', username: 42, password: ' geheim ' },
    schedule: { enabled: 'false', time: '25:99', weekdays: [], timezone: 'Mars/Olympus' },
    teams: { clientSecret: 'darf-nicht-bleiben' },
    evil: { x: 1 },
  });
  assert.equal(config.webuntis.school, 'kalksburg');
  assert.equal(config.webuntis.username, '');
  assert.equal(config.webuntis.password, ' geheim ');
  assert.equal(config.schedule.enabled, true);
  assert.equal(config.schedule.time, '06:00');
  assert.deepEqual(config.schedule.weekdays, []);
  assert.equal(config.schedule.timezone, 'Europe/Vienna');
  assert.equal('clientSecret' in config.teams, false);
  assert.equal('evil' in config, false);
  assert.ok(problems.length >= 4);
});

test('Config: gültige Werte bleiben erhalten', () => {
  const { config, problems } = sanitizeConfig({
    schedule: { enabled: false, time: '07:15', weekdays: [5, 1, 1], timezone: 'Europe/Vienna' },
  });
  assert.deepEqual(problems, []);
  assert.equal(config.schedule.enabled, false);
  assert.equal(config.schedule.time, '07:15');
  assert.deepEqual(config.schedule.weekdays, [5, 1]);
  assert.deepEqual(defaultConfig.schedule.weekdays, [1, 2, 3, 4, 5]);
});

test('Schul-Server: nur <name>.webuntis.com', () => {
  assert.equal(normalizeServer('https://kalksburg.webuntis.com/WebUntis/'), 'kalksburg.webuntis.com');
  assert.equal(normalizeServer('webuntis.com'), '');
  assert.equal(normalizeServer('kalksburg.webuntis.com@evil.example'), '');
  assert.equal(normalizeServer('kalksburg.webuntis.com:8443'), '');
  assert.equal(normalizeServer('localhost'), '');
  assert.equal(normalizeServer(123), '');
});

test('Schulsuche: -6003 auch als String, kaputte Einträge gefiltert', () => {
  assert.throws(
    () => parseSchoolSearchResponse({ error: { code: '-6003', message: '<script>x</script>' } }),
    (e) => e.code === 'TOO_MANY' && !e.message.includes('<script>')
  );
  const schools = parseSchoolSearchResponse({ result: { schools: [
    null,
    { loginName: ' kalksburg ', displayName: ' Kollegium Kalksburg ', server: 'kalksburg.webuntis.com', address: ' Wien ' },
    { loginName: 'kalksburg', displayName: 'Duplikat', server: 'kalksburg.webuntis.com' },
    { loginName: 'evil', displayName: 'Evil', server: 'evil.example' },
  ] } });
  assert.equal(schools.length, 1);
  assert.equal(schools[0].loginName, 'kalksburg');
  assert.equal(schools[0].address, 'Wien');
});

test('Schulsuche: Fallback-Host bei Upstream-Fehler', async () => {
  let calls = 0;
  const schools = await searchSchools('Kalksburg', async () => {
    calls++;
    if (calls === 1) return { status: 500, json: async () => ({ error: { code: -1, message: 'boom' } }) };
    return { status: 200, json: async () => ({ result: { schools: [
      { loginName: 'kalksburg', displayName: 'Kollegium Kalksburg', server: 'kalksburg.webuntis.com' },
    ] } }) };
  });
  assert.equal(calls, 2);
  assert.equal(schools[0].server, 'kalksburg.webuntis.com');
});

test('Befehle: Parsing, Aliase, Satzzeichen, Argumente', async () => {
  assert.deepEqual(parseCommand('!HILFE!'), { cmd: '!hilfe', arg: '' });
  assert.deepEqual(parseCommand('! ausfall morgen'), { cmd: '!ausfall', arg: 'morgen' });
  assert.deepEqual(parseCommand('*!tests*'), { cmd: '!schularbeit', arg: '' });
  assert.equal(parseCommand('hallo'), null);
  assert.equal(parseCommand(null), null);
  assert.equal(dayOffsetFromArg('morgen'), 1);
  assert.equal(dayOffsetFromArg('übermorgen'), 2);
  assert.equal(dayOffsetFromArg('quatsch'), null);
  assert.match(await handleCommand('!ping'), /Pong/);
  const help = await handleCommand('!hilfe');
  for (const c of COMMANDS) assert.ok(help.includes(c.cmd), c.cmd);
  assert.match(await handleCommand('!ausfal'), /Meintest du !ausfall/);
  assert.equal(await handleCommand('!irgendwasfremdes'), null);
  assert.match(await handleCommand('!ausfall quatsch'), /Meintest du/);
});

test('Formatierung: leerer Tag ist nicht „alle Stunden finden statt“', () => {
  const msg = formatChanges({ date: new Date(2027, 0, 3), lessons: [] }, 3);
  assert.match(msg, /Keine Stunden eingetragen/);
  assert.doesNotMatch(msg, /alle Stunden finden/);
  assert.equal(dateLabel(new Date(2027, 0, 3), 3), 'Sonntag, 03.01.');
});

test('Formatierung: alle ausgefallen, Hinweise, Markup entschärft', () => {
  const lessons = [
    { start:'08:00', end:'08:50', startRaw:800, endRaw:850, subject:'Mathe *fett*', teacher:'', room:'', group:'', code:'cancelled', text:'Lehrer\nkrank', topic:'' },
    { start:'09:00', end:'09:50', startRaw:900, endRaw:950, subject:'Sport', teacher:'', room:'Turnsaal', group:'', code:undefined, text:'Schwimmen', topic:'' },
  ];
  const changes = formatChanges({ date:new Date(2027,0,4), lessons }, 0);
  assert.match(changes, /Ausfall/);
  assert.match(changes, /Hinweise/);
  assert.doesNotMatch(changes, /\*fett\*/);
  assert.equal(cleanText('a\n*b*  c'), 'a b c');
  assert.equal(fmtTime(800), '08:00');
  assert.equal(fmtTime(9999), '??:??');
  assert.match(formatTimetable({ date:new Date(2027,0,4), lessons }, 0), /Raum Turnsaal/);
});

test('Schularbeit: Fach-Matching mit Abkürzungen und Teiltreffern', () => {
  assert.equal(subjectMatches('Mathematik', 'mathe'), true);
  assert.equal(subjectMatches('Mathematik', 'MATHE'), true);
  assert.equal(subjectMatches('Mathematik', 'math'), true);
  assert.equal(subjectMatches('Biologie', 'bio'), true);
  assert.equal(subjectMatches('Französisch', 'franz'), true);
  assert.equal(subjectMatches('Geographie', 'geo'), true);
  assert.equal(subjectMatches('Sport', 'turnen'), true);
  assert.equal(subjectMatches('BIO', 'biologie'), true);
  assert.equal(subjectMatches('Mathematik', 'deutsch'), false);
  assert.equal(subjectMatches('Deutsch', ''), false);
});

test('Schularbeit: nächste ohne/mit Fach, vergangene zählen nicht', () => {
  const today = new Date(2027, 0, 10);
  const items = [
    { fach: 'Deutsch', datum: '2027-01-05', date: new Date(2027, 0, 5), stoff: 'alt' },
    { fach: 'Englisch', datum: '2027-01-20', date: new Date(2027, 0, 20), stoff: 'Unit 3' },
    { fach: 'Mathematik', datum: '2027-01-15', date: new Date(2027, 0, 15), stoff: 'Bruchrechnen' },
    { fach: 'Mathematik', datum: '2027-02-01', date: new Date(2027, 1, 1), stoff: 'Geometrie' },
  ];
  assert.equal(nextSchularbeit(items, { today }).fach, 'Mathematik');
  assert.equal(nextSchularbeit(items, { today, fach: 'mathe' }).datum, '2027-01-15');
  assert.equal(nextSchularbeit(items, { today, fach: 'englisch' }).datum, '2027-01-20');
  assert.equal(nextSchularbeit(items, { today, fach: 'physik' }), null);
  assert.equal(nextSchularbeit([], { today }), null);
});

test('Schularbeit: Nachrichten ohne Argument, mit Fach, alle, kein Treffer', () => {
  const today = new Date(2027, 0, 10);
  const items = [
    { fach: 'Englisch', datum: '2027-01-20', date: new Date(2027, 0, 20), stoff: 'Unit 3' },
    { fach: 'Mathematik', datum: '2027-01-15', date: new Date(2027, 0, 15), stoff: 'Bruchrechnen' },
  ];
  const next = buildSchularbeitenMessage('', { items, today });
  assert.match(next, /Nächste Schularbeit/);
  assert.match(next, /Mathematik/);
  assert.doesNotMatch(next, /Englisch/);
  assert.match(next, /!schularbeit alle/);

  const bySubject = buildSchularbeitenMessage('englisch', { items, today });
  assert.match(bySubject, /Nächste Schularbeit in Englisch/);
  assert.match(bySubject, /Unit 3/);
  assert.doesNotMatch(bySubject, /Bruchrechnen/);

  const all = buildSchularbeitenMessage('alle', { items, today });
  assert.match(all, /Kommende Schularbeiten/);
  assert.match(all, /Mathematik/);
  assert.match(all, /Englisch/);

  const none = buildSchularbeitenMessage('physik', { items, today });
  assert.match(none, /Keine kommende Schularbeit in „physik“/);
  assert.match(none, /Mathematik/);
  assert.match(none, /Englisch/);

  assert.match(buildSchularbeitenMessage('', { items: [], today }), /Keine kommenden Schularbeiten/);
  assert.match(
    buildSchularbeitenMessage('', { items, today, files: [{ name: 'Stoff.pdf', url: 'https://example.invalid/s' }] }),
    /Stoff aus Teams/
  );
  assert.deepEqual(parseCommand('!schularbeit mathe'), { cmd: '!schularbeit', arg: 'mathe' });
  assert.deepEqual(parseCommand('!schularbeiten alle'), { cmd: '!schularbeit', arg: 'alle' });
});

test('Ferien: parseHolidays robust gegen kaputte Einträge, sortiert, dedupliziert', () => {
  const holidays = parseHolidays([
    { name: 'Ostern', longName: 'Osterferien', startDate: 20270327, endDate: 20270405 },
    null,
    'kaputt',
    { name: 'Ohne Daten' },
    { name: 'Kaputtes Datum', startDate: 20260230, endDate: 20260301 },
    { name: 'Ende vor Beginn', startDate: 20270110, endDate: 20270105 },
    { name: 'Weihnachten', longName: 'Weihnachtsferien', startDate: 20261224, endDate: 20270106 },
    { name: 'Weihnachten', longName: 'Weihnachtsferien', startDate: 20261224, endDate: 20270106 },
    { startDate: '20270101', endDate: '20270101' },
  ]);
  assert.equal(holidays.length, 3);
  assert.equal(holidays[0].name, 'Weihnachtsferien');
  assert.deepEqual(
    [holidays[0].start.getFullYear(), holidays[0].start.getMonth(), holidays[0].start.getDate()],
    [2026, 11, 24]
  );
  assert.equal(holidays[1].name, 'Ferien'); // kein Name -> Fallback
  assert.equal(holidays[2].name, 'Osterferien');
  assert.deepEqual(parseHolidays(null), []);
  assert.deepEqual(parseHolidays('nope'), []);
  assert.deepEqual(parseHolidays([]), []);
});

test('Ferien: holidayOn inklusive Grenztage, außerhalb null', () => {
  const holidays = parseHolidays([
    { longName: 'Weihnachtsferien', startDate: 20261224, endDate: 20270106 },
  ]);
  assert.equal(holidayOn(holidays, new Date(2026, 11, 23)), null);
  assert.equal(holidayOn(holidays, new Date(2026, 11, 24))?.name, 'Weihnachtsferien');
  assert.equal(holidayOn(holidays, new Date(2026, 11, 31, 23, 59))?.name, 'Weihnachtsferien');
  assert.equal(holidayOn(holidays, new Date(2027, 0, 6))?.name, 'Weihnachtsferien');
  assert.equal(holidayOn(holidays, new Date(2027, 0, 7)), null);
  assert.equal(holidayOn([], new Date(2026, 11, 31)), null);
  assert.equal(holidayOn(null, new Date(2026, 11, 31)), null);
  assert.equal(holidayOn(holidays, new Date('kaputt')), null);
});

test('Ferien: formatHoliday Zeitraum und eintägig', () => {
  assert.equal(
    formatHoliday({ name: 'Weihnachtsferien', start: new Date(2026, 11, 24), end: new Date(2027, 0, 6) }),
    'Weihnachtsferien (24.12.–06.01.)'
  );
  assert.equal(
    formatHoliday({ name: 'Neujahr', start: new Date(2027, 0, 1), end: new Date(2027, 0, 1) }),
    'Neujahr (01.01.)'
  );
});

test('Ferien: !ferien-Nachricht aktuell + nächste, nur nächste, keine', () => {
  const holidays = parseHolidays([
    { longName: 'Weihnachtsferien', startDate: 20261224, endDate: 20270106 },
    { longName: 'Semesterferien', startDate: 20270206, endDate: 20270214 },
  ]);
  const during = buildFerienMessage(holidays, new Date(2026, 11, 31));
  assert.match(during, /Gerade:\* Weihnachtsferien \(24\.12\.–06\.01\.\) – schulfrei! \(noch 6 Tage\)/);
  assert.match(during, /Nächste:\* Semesterferien \(06\.02\.–14\.02\.\) – in 37 Tagen/);

  const lastDay = buildFerienMessage(holidays, new Date(2027, 0, 6));
  assert.match(lastDay, /heute letzter Tag/);

  const before = buildFerienMessage(holidays, new Date(2026, 11, 20));
  assert.doesNotMatch(before, /Gerade/);
  assert.match(before, /Nächste:\* Weihnachtsferien .* – in 4 Tagen/);

  const tomorrow = buildFerienMessage(holidays, new Date(2026, 11, 23));
  assert.match(tomorrow, /– morgen/);

  assert.match(buildFerienMessage([], new Date(2026, 11, 31)), /Keine kommenden Ferien/);
  assert.match(buildFerienMessage(holidays, new Date(2027, 5, 1)), /Keine kommenden Ferien/);
  assert.deepEqual(parseCommand('!ferien'), { cmd: '!ferien', arg: '' });
  assert.deepEqual(parseCommand('!feiertage'), { cmd: '!ferien', arg: '' });
});

test('Ferien: formatChanges/formatTimetable nennen den echten Grund', () => {
  const holiday = { name: 'Weihnachtsferien', start: new Date(2026, 11, 24), end: new Date(2027, 0, 6) };
  const empty = { date: new Date(2026, 11, 31), lessons: [] };
  const changes = formatChanges(empty, 0, holiday);
  assert.match(changes, /🎉 Weihnachtsferien \(24\.12\.–06\.01\.\) – schulfrei!/);
  assert.doesNotMatch(changes, /Wochenende\/Ferien\?/);
  assert.match(formatTimetable(empty, 0, holiday), /Weihnachtsferien .* – schulfrei!/);
  // Rückwärtskompatibel: ohne Ferien-Info bleibt die alte Meldung.
  assert.match(formatChanges(empty, 0), /Keine Stunden eingetragen \(Wochenende\/Ferien\?\)/);
  assert.match(formatTimetable(empty, 0), /Keine Stunden eingetragen \(Wochenende\/Ferien\?\)/);
  // Mit Stunden gewinnt der Stundenplan, auch wenn Ferien eingetragen sind.
  const lessons = [
    { start:'08:00', end:'08:50', startRaw:800, endRaw:850, subject:'Mathe', teacher:'', room:'', group:'', code:undefined, text:'', topic:'' },
  ];
  assert.match(formatChanges({ date: empty.date, lessons }, 0, holiday), /Keine Ausfälle/);
});


test('Optimierung v7: Cache-TTL heute/morgen kurz, ferne Tage länger', () => {
  const today = viennaDate(0);
  assert.equal(timetableTtlMs(today, today), 3 * 60 * 1000);
  assert.equal(timetableTtlMs(viennaDate(1), today), 3 * 60 * 1000);
  assert.equal(timetableTtlMs(viennaDate(5), today), 10 * 60 * 1000);
});

test('Optimierung v7: Stale-Fallback nur mit Wert und max. 30 Min. alt', () => {
  const now = 1_000_000_000;
  assert.equal(staleUsable({ value: { lessons: [] }, valueAt: now - 10 * 60000 }, now), true);
  assert.equal(staleUsable({ value: { lessons: [] }, valueAt: now - 31 * 60000 }, now), false);
  assert.equal(staleUsable({ value: null, valueAt: now }, now), false);
  assert.equal(staleUsable(null, now), false);
});

test('Optimierung v7: Retry nur bei Netzfehlern/5xx, nicht bei Login-Fehlern', () => {
  assert.equal(isRetryableWebUntisError(new Error('socket hang up')), true);
  assert.equal(isRetryableWebUntisError(new Error('timeout of 15000ms exceeded')), true);
  assert.equal(isRetryableWebUntisError({ response: { status: 503 }, message: 'x' }), true);
  assert.equal(isRetryableWebUntisError({ response: { status: 401 }, message: 'bad credentials' }), false);
  assert.equal(isRetryableWebUntisError(new Error('invalid schoolname')), false);
});

test('Optimierung v7: Instanz-Lock Entscheidung', () => {
  const now = Date.now();
  const alive = () => true;
  const dead = () => false;
  assert.equal(evaluateLock(null, { now, ownPid: 1, pidAlive: alive }), 'take');
  assert.equal(evaluateLock({ pid: 1, heartbeatAt: now }, { now, ownPid: 1, pidAlive: alive }), 'own');
  assert.equal(evaluateLock({ pid: 2, heartbeatAt: now }, { now, ownPid: 1, pidAlive: alive }), 'warn');
  assert.equal(evaluateLock({ pid: 2, heartbeatAt: now }, { now, ownPid: 1, pidAlive: dead }), 'take');
  assert.equal(evaluateLock({ pid: 2, heartbeatAt: now - 10 * 60000 }, { now, ownPid: 1, pidAlive: alive }), 'take');
});

test('Optimierung v7: Scheduler- und Graph-Retry-Abstände gedeckelt', () => {
  assert.deepEqual([0, 1, 2, 3, 9].map(retryDelayMin), [3, 6, 12, 15, 15]);
  assert.equal(graphRetryDelayMs('2', 0), 2000);
  assert.equal(graphRetryDelayMs('60', 0), 5000);
  assert.equal(graphRetryDelayMs(null, 0), 1000);
  assert.equal(graphRetryDelayMs('kaputt', 3), 5000);
});

test('Optimierung v7: withTimeout und Cooldown pro Argument', async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 1000), 42);
  await assert.rejects(withTimeout(new Promise(() => {}), 10, 'Test'), /Zeitüberschreitung/);
  assert.notEqual(
    cooldownKeyFor('g@g.us', { cmd: '!ausfall', arg: '' }),
    cooldownKeyFor('g@g.us', { cmd: '!ausfall', arg: 'morgen' })
  );
});

test('CSRF v8: Cloud Shell Web Preview (Origin cloudshell.dev, Host localhost) geht mit Token', () => {
  const token = createCsrfToken();
  const headers = {
    host: '127.0.0.1:3000',
    origin: 'https://3000-cs-793124352866-default.cs-europe-west1-onse.cloudshell.dev',
    'sec-fetch-site': 'same-origin',
    'x-csrf-token': token,
  };
  assert.deepEqual(checkCsrf(headers, token), { ok: true, via: 'token' });
});

test('CSRF v8: Cloud Shell ohne Token, aber mit X-Forwarded-Host geht über Origin-Check', () => {
  const headers = {
    host: '127.0.0.1:3000',
    'x-forwarded-host': '3000-cs-793124352866-default.cs-europe-west1-onse.cloudshell.dev',
    origin: 'https://3000-cs-793124352866-default.cs-europe-west1-onse.cloudshell.dev',
    'sec-fetch-site': 'same-origin',
  };
  assert.deepEqual(checkCsrf(headers, createCsrfToken()), { ok: true, via: 'origin' });
  // Mehrere Proxy-Hops: erster Eintrag zählt.
  assert.ok(allowedHosts({ host: 'a:1', 'x-forwarded-host': 'b.example, c.example' }).has('b.example'));
});

test('CSRF v8: Cross-Site-POST ohne/falsches Token wird abgelehnt', () => {
  const token = createCsrfToken();
  const evil = {
    host: '127.0.0.1:3000',
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site',
  };
  assert.equal(checkCsrf(evil, token).ok, false);
  assert.equal(checkCsrf({ ...evil, 'x-csrf-token': 'falsch' }, token).ok, false);
  // Auch ohne Sec-Fetch-Site (älterer Browser/Formular): fremder Origin fliegt.
  const { 'sec-fetch-site': _weg, ...evilOhneFetch } = evil;
  assert.equal(checkCsrf(evilOhneFetch, token).ok, false);
  // Fremder Origin darf sich nicht über einen erfundenen Referer retten.
  assert.equal(checkCsrf({ host: 'localhost:3000', referer: 'https://evil.example/x' }, token).ok, false);
});

test('CSRF v8: lokal gleicher Origin und curl ohne Origin gehen, kaputter Origin nicht', () => {
  const token = createCsrfToken();
  assert.deepEqual(
    checkCsrf({ host: 'localhost:3000', origin: 'http://localhost:3000' }, token),
    { ok: true, via: 'origin' }
  );
  assert.deepEqual(checkCsrf({ host: 'localhost:3000' }, token), { ok: true, via: 'no-origin' });
  assert.equal(checkCsrf({ host: 'localhost:3000', origin: 'keine-url' }, token).ok, false);
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches('', token), false);
  assert.notEqual(createCsrfToken(), createCsrfToken());
});

// --- v9: Teams-Browser-Login (Auth Code + PKCE) ---

test('PKCE v9: Challenge ist S256-Hash des Verifiers, State zufällig', () => {
  const { verifier, challenge } = createPkcePair();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(verifier, /^[A-Za-z0-9\-_]+$/);
  assert.equal(challenge, pkceChallenge(verifier));
  assert.notEqual(createPkcePair().verifier, verifier);
  assert.notEqual(createLoginState(), createLoginState());
  // RFC-7636-Testvektor
  assert.equal(
    pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  );
});

test('Redirect-URI v9: nur eigener Callback-Pfad, http nur Loopback', () => {
  assert.equal(
    validateRedirectUri('https://3000-cs-123-default.cs-europe-west1-onse.cloudshell.dev/api/teams/callback'),
    'https://3000-cs-123-default.cs-europe-west1-onse.cloudshell.dev/api/teams/callback'
  );
  assert.equal(validateRedirectUri('http://localhost:3000/api/teams/callback'), 'http://localhost:3000/api/teams/callback');
  assert.equal(validateRedirectUri('http://127.0.0.1:3000/api/teams/callback'), 'http://127.0.0.1:3000/api/teams/callback');
  assert.equal(validateRedirectUri('http://evil.example/api/teams/callback'), null);
  assert.equal(validateRedirectUri('https://evil.example/anderer-pfad'), null);
  assert.equal(validateRedirectUri('https://x.example/api/teams/callback?code=1'), null);
  assert.equal(validateRedirectUri('https://user:pass@x.example/api/teams/callback'), null);
  assert.equal(validateRedirectUri('keine-url'), null);
  assert.equal(validateRedirectUri(''), null);
});

test('Redirect-URI v9: Ableitung Cloud Shell / Render / localhost / Override', () => {
  // Cloud Shell Web Preview: Proxy meldet öffentlichen Host + https.
  assert.equal(
    deriveRedirectUri({
      host: '127.0.0.1:3000',
      'x-forwarded-host': '3000-cs-123-default.cs-europe-west1-onse.cloudshell.dev',
      'x-forwarded-proto': 'https',
    }),
    'https://3000-cs-123-default.cs-europe-west1-onse.cloudshell.dev/api/teams/callback'
  );
  // Forwarded-Host ohne Proto -> https annehmen (Proxy außen).
  assert.equal(
    deriveRedirectUri({ host: '127.0.0.1:3000', 'x-forwarded-host': 'klassen-bot.onrender.com' }),
    'https://klassen-bot.onrender.com/api/teams/callback'
  );
  // Lokal direkt.
  assert.equal(
    deriveRedirectUri({ host: 'localhost:3000' }),
    'http://localhost:3000/api/teams/callback'
  );
  // Override gewinnt; kaputter Override wird ignoriert.
  assert.equal(
    deriveRedirectUri({ host: 'localhost:3000' }, 'https://bot.example.com/api/teams/callback'),
    'https://bot.example.com/api/teams/callback'
  );
  assert.equal(
    deriveRedirectUri({ host: 'localhost:3000' }, 'http://evil.example/api/teams/callback'),
    'http://localhost:3000/api/teams/callback'
  );
  // Gar keine Header -> localhost-Fallback mit Port.
  assert.equal(deriveRedirectUri({}, '', 4567), 'http://localhost:4567/api/teams/callback');
});

test('Browser-Login v9: Authorize-URL mit PKCE/State, Callback tauscht Code', async () => {
  const redirectUri = 'http://localhost:3000/api/teams/callback';
  const login = startBrowserLogin(redirectUri, { clientId: 'test-client-id' });
  const url = new URL(login.authorizeUrl);
  assert.equal(url.origin + url.pathname, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
  assert.equal(url.searchParams.get('client_id'), 'test-client-id');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge'));
  assert.ok(url.searchParams.get('state'));
  assert.match(url.searchParams.get('scope'), /Files\.Read\.All/);
  assert.equal(teamsStatus().browserPending, true);

  let tokenRequest = null;
  const result = await handleBrowserCallback(
    { code: 'geheimer-code', state: url.searchParams.get('state') },
    {
      fetchAccount: false,
      fetchJson: async (tokenUrl, opts) => {
        tokenRequest = { tokenUrl, body: Object.fromEntries(opts.body) };
        return {
          res: { ok: true, status: 200 },
          data: { access_token: 'at-test', refresh_token: 'rt-test', expires_in: 3600 },
        };
      },
    }
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(tokenRequest.tokenUrl, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token');
  assert.equal(tokenRequest.body.grant_type, 'authorization_code');
  assert.equal(tokenRequest.body.code, 'geheimer-code');
  assert.equal(tokenRequest.body.redirect_uri, redirectUri);
  // Verifier muss zur Challenge aus der Authorize-URL passen.
  assert.equal(pkceChallenge(tokenRequest.body.code_verifier), url.searchParams.get('code_challenge'));
  assert.equal(teamsStatus().connected, true);
  assert.equal(teamsStatus().browserPending, false);
  disconnectTeams(); // Test-Tokens wieder löschen
  assert.equal(teamsStatus().connected, false);
});

test('Browser-Login v9: falscher State, Fehler-Redirect, Ablauf, einmalig', async () => {
  const redirectUri = 'http://localhost:3000/api/teams/callback';
  const mockOk = async () => ({ res: { ok: true, status: 200 }, data: { access_token: 'x' } });

  // Falscher State: kein Token-Tausch, Versuch bleibt bestehen.
  let login = startBrowserLogin(redirectUri, { clientId: 'test-client-id' });
  let state = new URL(login.authorizeUrl).searchParams.get('state');
  let r = await handleBrowserCallback({ code: 'c', state: 'falsch' }, { fetchJson: mockOk, fetchAccount: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /State/);
  assert.equal(teamsStatus().browserPending, true);

  // Microsoft-Fehler (Conditional Access) -> deutsche Meldung, verbraucht.
  r = await handleBrowserCallback(
    { error: 'access_denied', error_description: 'AADSTS53003: blocked by Conditional Access', state },
    { fetchJson: mockOk, fetchAccount: false }
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /Conditional Access/);
  assert.equal(teamsStatus().browserPending, false);
  // Zweiter Callback mit demselben State geht nicht mehr (einmalig).
  r = await handleBrowserCallback({ code: 'c', state }, { fetchJson: mockOk, fetchAccount: false });
  assert.equal(r.ok, false);

  // Abgelaufener Versuch.
  login = startBrowserLogin(redirectUri, { clientId: 'test-client-id', ttlMs: -1 });
  state = new URL(login.authorizeUrl).searchParams.get('state');
  r = await handleBrowserCallback({ code: 'c', state }, { fetchJson: mockOk, fetchAccount: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /abgelaufen/);

  // Token-Endpunkt lehnt ab (falsche Plattform in Entra) -> Hinweis.
  login = startBrowserLogin(redirectUri, { clientId: 'test-client-id' });
  state = new URL(login.authorizeUrl).searchParams.get('state');
  r = await handleBrowserCallback(
    { code: 'c', state },
    {
      fetchAccount: false,
      fetchJson: async () => ({
        res: { ok: false, status: 400 },
        data: { error: 'invalid_client', error_description: "AADSTS7000218: must contain 'client_secret'" },
      }),
    }
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /Mobile and desktop/);
  disconnectTeams();
});

test('Auth-Fehler v9: deutsche Meldungen für Consent/Redirect/MFA', () => {
  assert.match(friendlyAuthError('invalid_grant', 'AADSTS65001 consent required'), /Admin-Consent/);
  assert.match(friendlyAuthError('invalid_request', 'AADSTS50011 redirect URI mismatch'), /Redirect-URI/);
  assert.match(friendlyAuthError('', 'AADSTS50076 MFA required'), /Zwei-Faktor/);
  assert.match(friendlyAuthError('access_denied', ''), /abgebrochen/);
});

import { sanitizeFilename, validateUpload } from '../src/uploads.js';
test('uploads: filename sanitization + type/size validation', () => {
  assert.equal(sanitizeFilename('../../etc/passwd.pdf'), 'passwd.pdf');
  assert.equal(validateUpload('Stoff.pdf', 100), '.pdf');
  assert.throws(() => validateUpload('evil.exe', 100), /nicht erlaubt/);
  assert.throws(() => validateUpload('big.pdf', 21 * 1024 * 1024), /zu groß/);
  const msg = buildSchularbeitenMessage('', { items: [], today: new Date(), uploads: [{ name: 'Stoff.pdf', subject: 'Mathematik', url: 'https://example.invalid/files/abc' }] });
  assert.match(msg, /Hochgeladener Stoff/);
  assert.match(msg, /files\/abc/);
});
