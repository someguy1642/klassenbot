# 🤖 Klassen-Bot

WhatsApp-Bot für eine Schulklasse:

- **Täglich um 6:00** (Mo–Fr, einstellbar, Europe/Vienna) postet er in die Klassengruppe, welche Stunden ausfallen oder suppliert werden (Daten aus **WebUntis**). An **Ferien-/Feiertagen** (aus WebUntis) postet er nichts.
- **Befehle in der Gruppe** (siehe unten).
- **Dashboard** im Browser zum Verbinden und Einstellen.

## Voraussetzungen

- **Node.js 22+**
- Eine eigene Handynummer für den Bot (z. B. günstige Prepaid-eSIM) mit normalem WhatsApp-Account. Virtuelle/VoIP-Nummern werden von WhatsApp oft blockiert.
- WebUntis-Zugangsdaten (Schüler-Account reicht meistens).

## Installation & Start

```bash
cd klassen-bot
npm install
npm start
```

Dann das Dashboard öffnen: **http://localhost:3000**

- Entwicklung mit Auto-Neustart: `npm run dev`
- Tests: `npm test`
- Anderer Port: `PORT=8080 npm start`
- Einstellungen wie `DASHBOARD_PASSWORD` können in `.env` stehen (Vorlage: `.env.example`). Die `.env` wird beim Start geladen.

## Ersteinrichtung

### 1. WhatsApp koppeln

1. Bot starten, Dashboard öffnen.
2. QR-Code mit dem Bot-Handy scannen: WhatsApp → *Einstellungen → Verknüpfte Geräte → Gerät verknüpfen*.
3. Die Kopplung liegt im Ordner `auth/`. Beim nächsten Start ist normalerweise kein Scannen mehr nötig.
4. Wenn der Bot ausgeloggt wurde oder kein QR-Code mehr kommt: im Dashboard **„WhatsApp zurücksetzen / neu koppeln“** klicken.

Der QR-Code wird standardmäßig **nicht** ins Terminal/Host-Log geschrieben. Nur mit `QR_TERMINAL=1` in `.env` erscheint er auch dort.

### 2. Bot in die Gruppe holen

Die Bot-Nummer wie einen normalen Kontakt zur Klassengruppe hinzufügen (oder per Einladungslink). Danach im Dashboard unter **Zielgruppe** die Gruppe auswählen und speichern. Falls sie nicht auftaucht: „Gruppen neu laden“ klicken.

Der Bot antwortet nur in der eingestellten Zielgruppe. Ist keine Zielgruppe gewählt, antwortet er nirgends (Absicht, damit er nicht in fremden Gruppen schreibt).

### 3. WebUntis eintragen

Im Dashboard die **Schule suchen**: Schulname oder Ort eingeben, auf **„🔍 Schule suchen“** klicken und die richtige Schule auswählen. Schul-Kurzname und Server werden automatisch eingetragen. Danach:

- **Benutzername / Passwort:** normale WebUntis-Login-Daten.
- **Klasse:** z. B. `3A` oder `2d`. Leer lassen = eigene Klasse des Accounts (falls WebUntis das hergibt).

Manuell geht es unter **„Erweitert“**. Wichtig: Jede Schule hat einen eigenen Server wie `hepta.webuntis.com`. Das nackte `webuntis.com` ist kein Schul-Server und führt zu **Fehler 405**. Aus Sicherheitsgründen akzeptiert der Bot nur Server der Form `<name>.webuntis.com`, damit das Passwort nie an einen fremden Host geschickt wird. Wenn Schule/Server geändert werden, Passwort bitte neu eingeben.

Mit **„Vorschau: Ausfälle heute“** testen, danach **„🧪 Testnachricht senden“**.

### 4. Zeitplan

Uhrzeit, Wochentage und An/Aus im Dashboard einstellen (Standard: 06:00, Mo–Fr, Europe/Vienna).

- Keine Wochentage ausgewählt = kein täglicher Post.
- Wenn WhatsApp/WebUntis um 6:00 kurz nicht bereit sind, versucht es der Bot bis zu 90 Minuten lang alle 3 Minuten erneut.
- Wenn der Bot erst nach 6:00 startet (z. B. Render aufgewacht), holt er den Post bis 3 Stunden nach der geplanten Zeit nach.
- Ein Merker in `data/last-post.json` verhindert Doppel-Posts am selben Tag. Trotzdem darf nur **eine** Bot-Instanz mit derselben WhatsApp-Kopplung laufen.
- **Ferien/Feiertage:** Vor dem Post fragt der Bot die Ferien aus WebUntis ab (`getHolidays`). Ist heute ein bestätigter Ferientag, wird **nicht gepostet** (kein Spam in den Ferien, auch kein Nachhol-Post). Schlägt die Ferien-Abfrage fehl, postet er wie bisher – lieber ein Post zu viel als ein stiller Ausfall an einem Schultag.

## Befehle

| Befehl | Wirkung |
|---|---|
| `!ausfall` | Ausfälle, Supplierung und Hinweise heute |
| `!ausfall morgen` | Ausfälle morgen (auch `übermorgen` oder Wochentag, z. B. `!ausfall montag`) |
| `!morgen` | Ausfälle & Supplierung morgen |
| `!heute` | Tagesüberblick: Beginn, Ende, Stundenzahl, Änderungen |
| `!stundenplan` | Kompletter Stundenplan heute |
| `!stundenplan morgen` | Stundenplan morgen (auch Wochentag möglich) |
| `!woche` | Ausfälle der nächsten 5 Schultage (Ferien/Wochenenden werden übersprungen, bis zu 14 Tage voraus) |
| `!naechste` | Laufende/nächste Stunde (sucht sonst den nächsten Schultag, bis zu 14 Tage voraus) |
| `!frei` | Wann ist heute aus? + Freistunden/Pausen |
| `!ferien` | Aktuelle + nächste Ferien mit Zeitraum (Aliase: `!feiertag`, `!feiertage`) |
| `!schularbeit` | Nur die **nächste** Schularbeit + Stoff (Aliase: `!tests`, `!termine`, `!schularbeiten`) |
| `!schularbeit mathe` | Nächste Schularbeit in dem Fach (Abkürzungen wie `mathe`, `bio`, `franz`, `geo` gehen) |
| `!schularbeit alle` | Alle kommenden Schularbeiten |
| `!ping` | Prüft, ob der Bot lebt |
| `!info` | Bot-Status |
| `!hilfe` | Befehlsliste (Alias: `!help`) |

Groß-/Kleinschreibung ist egal, `!hilfe!` und `! hilfe` gehen auch. Bei Tippfehlern wie `!ausfal` schlägt der Bot den passenden Befehl vor. Fremde `!...`-Befehle anderer Bots ignoriert er.

## Schularbeiten / Teams

`!schularbeit` zeigt nur die **nächste** Schularbeit, `!schularbeit mathe` die nächste in dem Fach (Abkürzungen wie `mathe`, `bio`, `franz`, `geo` werden erkannt; ohne Treffer listet der Bot die Fächer mit Schularbeiten), und `!schularbeit alle` alle kommenden. Die Einträge stehen in **`data/schularbeiten.json`**:

```json
{
  "schularbeiten": [
    { "fach": "Mathematik", "datum": "2027-01-15", "stoff": "Bruchrechnen, Kapitel 4–5" }
  ]
}
```

Datum immer als `YYYY-MM-DD`. Kaputte Einträge werden übersprungen und im Log gemeldet; eine kaputte JSON-Datei meldet der Bot als Fehler statt „keine Schularbeiten“.

Zusätzlich kann der Bot **Stoff-Dateien aus Microsoft Teams/OneDrive** suchen (Microsoft Graph, inklusive Teams-Kanaldateien in SharePoint) und mit Link in die Antwort packen.

### Teams einrichten (Azure-App + Login)

1. Auf [portal.azure.com](https://portal.azure.com) anmelden → **Microsoft Entra ID → App-Registrierungen → Neue Registrierung**.
   - Name: z. B. `Klassen-Bot`
   - Unterstützte Kontotypen: **„Konten in einem beliebigen Organisationsverzeichnis“** (oder nur eigenes Verzeichnis, wenn es der Schul-Tenant ist)
   - Redirect-URI: für den Code-Login keine nötig, für den Browser-Login siehe unten
2. In der App: **Authentifizierung → „Öffentliche Clientflows zulassen“ = Ja**.
3. **API-Berechtigungen → Microsoft Graph → Delegiert:** `User.Read`, `Files.Read.All`, `offline_access`.
4. Die **Anwendungs-ID (Client-ID)** kopieren.
5. Im Dashboard unter **🟣 Microsoft Teams** Client-ID eintragen (Tenant-ID leer lassen).
6. **Code-Login:** „Mit Microsoft verbinden“ → Code auf [microsoft.com/devicelogin](https://microsoft.com/devicelogin) eingeben, mit dem **Schul-Microsoft-Konto** anmelden und zustimmen.
7. Tokens liegen lokal in `data/teams-tokens.json` (Rechte 600) und werden automatisch erneuert. Mit **„🧪 Stoff-Dateien suchen“** testen.

#### Browser-Login (falls die Schule den Code-Login blockiert)

Manche Schul-Tenants blockieren per **Conditional Access** gezielt den Device-Code-Flow („Hierauf haben Sie keinen Zugriff … Authentifizierungsflow, der von Ihrem Administrator eingeschränkt wird“). Der **Browser-Login** (Authorization Code + PKCE, normaler Microsoft-Login im Browser) geht dann evtl. durch. Dafür muss **einmalig die Redirect-URI in der Entra-App** eingetragen werden:

1. Im Dashboard unter **🟣 Microsoft Teams → „Browser-Login: Redirect-URI für die Entra-App“** aufklappen. Dort steht die genaue Redirect-URI (z. B. `https://3000-cs-…cloudshell.dev/api/teams/callback` oder `http://localhost:3000/api/teams/callback`) – mit Kopier-Knopf.
2. In der Entra-App: **Authentifizierung → Plattform hinzufügen → „Mobile and desktop applications“ → Benutzerdefinierte Redirect-URIs** → URI exakt so einfügen → **Konfigurieren/Speichern**.
   - ⚠️ **Nicht „Web“**: Das wäre ein Confidential Client und Microsoft verlangte beim Token-Tausch ein Client-Secret (`AADSTS7000218`) – der Bot hat bewusst keins.
   - ⚠️ **Nicht „SPA“**: SPA-Codes dürfen nur aus dem Browser (mit Origin-Header) eingelöst werden, der Bot tauscht aber serverseitig.
   - „Öffentliche Clientflows zulassen“ muss weiterhin **Ja** sein. Kein Secret nötig.
3. Im Dashboard **„Mit Microsoft verbinden (Browser-Login)“** klicken → bei Microsoft mit dem **Schul-Konto** anmelden/zustimmen → man landet automatisch wieder im Dashboard („Teams verbunden ✅“ oder eine deutsche Fehlermeldung bei Teams/Logs).
4. Mit **„🧪 Stoff-Dateien suchen“** testen.

**Welche Redirect-URI?** Sie muss genau zur Adresse passen, unter der das Dashboard im Browser geöffnet ist:

- **Google Cloud Shell Web Preview:** `https://3000-cs-…cloudshell.dev/api/teams/callback` (steht im Dashboard). ⚠️ Die Cloud-Shell-Adresse kann sich **pro Session ändern** – dann muss die neue URI zusätzlich in der App eingetragen werden (mehrere URIs sind erlaubt, alte kann man löschen).
- **Lokal auf dem eigenen Rechner:** `http://localhost:3000/api/teams/callback`. Stabiler: Entra ignoriert bei `localhost` den Port, `http://localhost/api/teams/callback` einzutragen reicht für jeden Port.
- **Render/eigenes Hosting:** `https://<deine-app>.onrender.com/api/teams/callback` (stabil, einmal eintragen).

Stimmt die automatisch angezeigte URI nicht, kann sie im Dashboard unter „Redirect-URI manuell überschreiben“ fest gesetzt werden (wird beim Browser-Login-Klick gespeichert, leer = automatisch).

⚠️ **Ehrlich:** Blockiert die Schule per Conditional Access **externe Apps generell** (nicht nur den Code-Flow) oder verlangt sie **Admin-Zustimmung** der Schul-IT, scheitert auch der Browser-Login – dann kann nur die Schule das freigeben. Der Bot funktioniert ohne Teams weiter, `!schularbeit` nutzt dann nur die JSON-Datei. „Trennen“ löscht die Tokens nur lokal; bei Microsoft bleibt ein Token bis zum Ablauf gültig.

Hinweis: Links zu persönlichen OneDrive-Dateien funktionieren für Mitschüler nur, wenn die Dateien entsprechend geteilt sind.

## Konfiguration

Alles steht in `config.json` (wird vom Dashboard geschrieben, per `.gitignore` ausgeschlossen, Rechte 600). Kaputte oder falsch typisierte Werte crashen den Bot nicht mehr; eine kaputte `config.json` wird als `config.json.corrupt-...` gesichert und der Bot startet mit Standardwerten.

Für Hosting ohne dauerhaften Speicher kann die Config als JSON in der Env-Variable `CONFIG_JSON` stehen. Achtung: Env-Werte gewinnen gegen die Datei – Dashboard-Änderungen an diesen Feldern gehen bei jedem Neustart verloren. Das Dashboard zeigt dann eine Warnung.

## Dashboard-Sicherheit

- Ohne `DASHBOARD_PASSWORD` bindet das Dashboard nur an `127.0.0.1` (lokal/Cloud Shell) und ist nicht aus dem Netz erreichbar.
- Für öffentliches Hosting **muss** `DASHBOARD_PASSWORD` gesetzt sein. Login: Benutzername egal (z. B. `admin`), Passwort = `DASHBOARD_PASSWORD`.
- `HOST=0.0.0.0` ohne Passwort wird aus Sicherheitsgründen auf localhost zurückgestuft, außer `ALLOW_INSECURE_DASHBOARD=1` ist gesetzt (nicht empfohlen).
- Das Dashboard sollte nur über HTTPS öffentlich laufen (Render macht das automatisch). Über ein offenes LAN ohne TLS würden Passwort/QR unverschlüsselt übertragen.
- Einzige Ausnahme vom Dashboard-Passwort: `GET /api/teams/callback` (Rückleitung von Microsoft beim Browser-Login). Geschützt wird er durch einen einmaligen, serverseitigen State (10 Min. gültig) + PKCE; ohne gültigen State passiert nichts. Fehlerdetails/Tokens stehen nie in der Redirect-URL.

## 24/7 laufen lassen

Der Bot muss zur Post-Zeit (6:00) laufen. Optionen:

- **Kleiner Server / Raspberry Pi / alter Laptop** zu Hause (beste Lösung).
- **PM2** als Prozess-Manager:
  ```bash
  npm install -g pm2
  pm2 start src/index.js --name klassen-bot
  pm2 save && pm2 startup
  ```

### Bot-Hosting.net (gratis, kein Schlafen, Login bleibt)

Gratis-Plan: 256 MB RAM, 512 MB persistente Platte, kein Idle-Sleep, keine Karte.
Die WhatsApp-Kopplung (`auth/`) und `config.json` bleiben bei Neustarts erhalten –
QR muss **nicht** neu gescannt werden. Einziger Haken: **alle 4 Tage** im
Bot-Hosting-Dashboard unter „Billing“ auf **Renew** klicken, sonst wird der
Server gestoppt/gelöscht (dann wäre auch der Login weg). Erinnerung setzen!

Schritte:

1. Auf [bot-hosting.net](https://bot-hosting.net) registrieren und einen
   **Node.js**-Server (Free) erstellen. Node **22 oder 24** wählen
   (Bot braucht Node ≥ 22).
2. Code hochladen – entweder GitHub-Repo klonen
   (`https://github.com/someguy1642/klassenbot`) oder die
   `klassen-bot-v10.zip` entpackt per File Manager/SFTP hochladen.
   **Achtung:** `data/schularbeiten.json` in der Zip ist leer – vorher eigene
   Einträge sichern. `node_modules/`, `auth/` und `config.json` nicht hochladen.
3. Startdatei/Startbefehl: `src/index.js` bzw. `npm start`
   (= `node src/index.js`). Vorher einmal `npm install` laufen lassen
   (macht das Panel je nach Vorlage automatisch).
4. Env-Variable **`DASHBOARD_PASSWORD`** setzen (**Pflicht** – ohne Passwort
   bindet das Dashboard nur an localhost und ist über die Bot-Hosting-Adresse
   nicht erreichbar). Den Port vergibt Bot-Hosting über `SERVER_PORT`,
   der Bot nutzt ihn automatisch; nichts eintragen.
5. Server starten, Dashboard über die zugewiesene
   `*.apps.bot-hosting.cloud`-Adresse öffnen, mit dem Passwort einloggen,
   WhatsApp-QR scannen, WebUntis einrichten, Zielgruppe wählen, Testnachricht.
6. **Alle 4 Tage Renew klicken** (Billing). Nach einem Renew/Neustart läuft
   der Bot mit derselben Kopplung weiter.

256 MB RAM sind knapp, reichen für diesen Bot aber aus (keine schweren
Abhängigkeiten, kein Browser). Nicht parallel eine zweite Instanz starten.

### Render Free (Übergangslösung)

`render.yaml` liegt bei: Repo auf GitHub → Render → New → Blueprint.

- Node 22, `npm ci`, Health-Check `/health`, `DASHBOARD_PASSWORD` wird generiert.
- Render Free schläft nach 15 Min. ohne Traffic ein. Der Keep-Alive-Workflow `.github/workflows/keep-alive.yml` pingt Mo–Fr alle 10 Minuten (03:00–20:50 UTC = 04:00/05:00 bis 21:50/22:50 Wien, je nach Sommer-/Winterzeit), damit der Bot vor dem 06:00-Post wach ist. Dafür im GitHub-Repo das Secret `BOT_URL` setzen (Settings → Secrets and variables → Actions), z. B. `https://klassen-bot.onrender.com`.
- Kein dauerhafter Speicher: `config.json`, WhatsApp-Kopplung (`auth/`) und Teams-Tokens gehen bei Neustart/Deploy verloren. Config deshalb als `CONFIG_JSON` hinterlegen; WhatsApp ggf. per QR neu koppeln, Teams ggf. neu verbinden.
- 750 Gratis-Stunden/Monat werden mit anderen Render-Diensten geteilt.

**Ehrlich:** Wegen der verlorenen WhatsApp-Kopplung ist Render Free nur eine Übergangslösung. Dauerhaft besser: alter PC/Mac zu Hause, Raspberry Pi oder Mini-VPS.

## ⚠️ Sicherheit & Regeln

- **Passwörter/Tokens** stehen nur lokal in `config.json` bzw. `data/teams-tokens.json` (Rechte 600). Diese Dateien und den Ordner `auth/` niemals teilen, zippen oder in Git committen – wer sie hat, kann sich als Bot bzw. WebUntis-/Microsoft-Nutzer ausgeben.
- Der Bot **liest alle Nachrichten** in Gruppen, in denen er Mitglied ist. Die Klasse sollte wissen, dass es ein Bot ist.
- WhatsApp-Bots über inoffizielle Wege (Baileys) sind **gegen die WhatsApp-Nutzungsbedingungen**. Für eine einzelne Klassengruppe ist das Sperr-Risiko klein, aber nicht null. Keine Massen-Nachrichten, kein Spam.
- WebUntis-/Teams-Daten nur für die eigene Klasse verwenden.

## Probleme

- **QR-Code kommt nicht / ausgeloggt:** Im Dashboard „WhatsApp zurücksetzen / neu koppeln“ klicken und QR neu scannen. Läuft der Bot noch woanders? Nur eine Instanz darf laufen.
- **WebUntis-Fehler 405:** Falscher Server. Im Dashboard Schule über die **Schulsuche** auswählen, speichern, Vorschau testen.
- **Schulsuche: zu viele Treffer:** Suche verfeinern, z. B. genauer Schulname statt nur Stadt.
- **Schulsuche nicht erreichbar:** Internet prüfen oder Schule unter „Erweitert“ manuell eintragen (Kurzname + `<name>.webuntis.com`).
- **WebUntis-Login abgelehnt:** Benutzername/Passwort prüfen – dieselben Daten wie in der Untis-App.
- **Klasse nicht gefunden:** Schreibweise prüfen, z. B. `3A`/`2d`. Leer lassen geht auch (eigene Klasse).
- **Gruppe fehlt im Dashboard:** Bot muss Mitglied sein; „Gruppen neu laden“ klicken.
- **Teams-Login geht nicht / Admin-Zustimmung:** Schule muss die App freigeben, oder Client-ID/Tenant stimmt nicht. Ohne Teams geht `!schularbeit` über die JSON-Datei.
- **Teams-Code-Login: „keinen Zugriff / vom Administrator eingeschränkt“:** Conditional Access blockiert den Device-Code-Flow. Browser-Login probieren (Redirect-URI in der Entra-App unter „Mobile and desktop applications“ eintragen, siehe oben). Geht der auch nicht, blockiert die Schule externe Apps generell → Schul-IT.
- **Teams-Browser-Login: Redirect-URI-Fehler (AADSTS50011):** Die URI in der Entra-App muss exakt der im Dashboard angezeigten entsprechen (Cloud-Shell-Adresse geändert?). Unter „Mobile and desktop applications“ eintragen, nicht „Web“/„SPA“.
- **Dashboard-Änderungen sind nach Neustart weg:** `CONFIG_JSON` ist gesetzt und überschreibt sie. Entweder `CONFIG_JSON` anpassen oder entfernen.

## v4 – Bugfix- und Befehls-Update

12 parallele Code-Audits (WhatsApp, Befehle, WebUntis, Schulsuche, Scheduler, Dashboard-Frontend/-Backend, Config, Teams, Formatierung, Security, Robustheit) haben u. a. diese Fehler gefunden und behoben:

- WhatsApp: Socket-/Reconnect-Schleifen bei Logout/Sperre/Instanzwechsel, doppelte Antworten, keine Wiederherstellung nach Logout, veraltete Gruppenliste, Befehle in Bildunterschriften/verschwindenden Nachrichten wurden ignoriert, Antworten ohne Zielgruppe in allen Gruppen.
- Befehle: neue Befehle `!heute`, `!woche`, `!naechste`, `!frei`, `!ping`, `!info`; Tages-Argumente (`!ausfall morgen`), Aliase, Tippfehler-Hinweise, Cooldowns, zitierte Antworten.
- WebUntis: leerer Tag wurde fälschlich als „alle Stunden finden statt“ gemeldet; Timeouts, Cache/Single-Flight gegen Login-Stürme, eigene Klasse statt Personenplan, Gruppen/Original-Lehrer/Hinweise, deutsche Fehlermeldungen statt Rohfehlern in der Gruppe.
- Schulsuche/Dashboard: XSS über Gruppennamen/Schulfehler, Formular-Refresh überschrieb Eingaben, Speicher-/Löschfehler bei leeren Feldern, Such-Rennen.
- Scheduler/Keep-Alive: UTC-Fenster war im Sommer erst nach dem 06:00-Post wach; jetzt Wiederholungen, Nachholen und Doppel-Post-Merker; leere Wochentage bedeuten wirklich „aus“.
- Sicherheit/Config: Dashboard ohne Passwort nur noch localhost, `.env` wird geladen, CSRF-/Rate-Limit-/Header-Schutz, nur `*.webuntis.com` als WebUntis-Server, atomare Config-/Token-Schreibvorgänge, Schema-Validierung, keine Env-Secrets auf der Platte.
- Teams: Suche findet jetzt auch Teams-Kanaldateien (Microsoft Search), Token-Refresh-/Doppel-Login-Rennen, Timeouts, sichtbare Login-Fehler.
- Node-Anforderung korrigiert: **Node 22+** (Baileys/Abhängigkeiten brauchen das), Render nutzt Node 22 + `npm ci`.

## v6 – Ferien-Erkennung

- Der Bot kennt jetzt die **Ferien/Feiertage aus WebUntis** (`getHolidays`, 6-Stunden-Cache): An bestätigten Ferientagen bleibt der **6:00-Post aus** (Ledger verhindert Nachhol-Spam); bei fehlgeschlagener Ferien-Abfrage wird wie bisher gepostet.
- `!heute`, `!ausfall`, `!morgen`, `!stundenplan` und `!frei` nennen an Ferientagen den echten Grund, z. B. „🎉 Weihnachtsferien (24.12.–06.01.) – schulfrei!“, statt „(Wochenende/Ferien?)“.
- `!woche` überspringt Ferientage (bis zu 14 Tage Scan-Fenster, Ferien als eine Zeile erwähnt), `!naechste` sucht bis zu 14 Tage vorwärts nach dem nächsten Schultag.
- Neuer Befehl `!ferien` (Aliase `!feiertag`, `!feiertage`): aktuelle + nächste Ferien mit Zeitraum und „in X Tagen“.

## v7 – Optimierungs-Pass

Keine neuen Befehle, kein geändertes Verhalten – nur schneller und robuster:

- **WebUntis:** `!woche`/`!naechste` holen alle Tage in **einer** Session (1 Login statt 5 nacheinander), Klassen-ID wird 1 Std. gecacht, ferne Tage 10 statt 3 Min. Cache. Bei WebUntis-Ausfall zeigt der Bot bis zu 30 Min. den letzten Stand statt eines Fehlers; Netzfehler bekommen einen Retry. Kaputte Ferien-Abfrage wird nur noch alle 5 Min. erneut versucht statt bei jedem Befehl.
- **Teams:** Stoff-Suche parallel statt nacheinander, 5-Min.-Cache, Retry bei 429/5xx (Retry-After wird respektiert).
- **Dashboard:** adaptives Polling (schnell nur bei QR/Login, sonst Status alle 10s / Logs alle 15s), QR-Bild und Befehlsliste werden nicht mehr bei jedem Poll übertragen, Logs auf 100 Einträge begrenzt.
- **WhatsApp:** Senden/Gruppen-Laden mit Zeitlimit (hängt WhatsApp, hängt nicht der Bot), Cooldown pro Befehl **und** Argument (`!ausfall morgen` direkt nach `!ausfall` geht jetzt), Credential-Speichern gebündelt.
- **Zwei Instanzen:** Lock-Datei `data/bot.lock` mit Heartbeat – läuft schon eine Instanz mit demselben Ordner, warnen Log und Dashboard laut. Auf verschiedenen Rechnern bleibt WhatsApps „andere Instanz“-Erkennung die Sicherung; nur eine Instanz betreiben!
- **Scheduler:** Wiederholungen mit wachsendem Abstand (3/6/12/15 Min.) statt fix alle 3 Min.

## v8 – CSRF-Fix für Cloud Shell Web Preview

- **Bug:** Im Google-Cloud-Shell-Web-Preview scheiterten alle Dashboard-POSTs (Teams verbinden, Speichern, Testnachricht, Gruppen neu laden) mit „Cross-Site-Anfrage abgelehnt“. Ursache: Der Browser sieht die Seite als `3000-cs-...cloudshell.dev`, der Bot selbst aber `Host: 127.0.0.1:3000` – der alte Origin-Check verglich nur diese beiden und lehnte ab.
- **Fix (CSRF-Schutz bleibt, wird stärker):** Der Server erzeugt pro Start ein Zufalls-Token, bettet es in die Dashboard-Seite ein und das Frontend schickt es bei jedem POST als `X-CSRF-Token`-Header mit – das funktioniert hinter jedem Proxy. Zusätzlich akzeptiert der Origin-Check jetzt auch `X-Forwarded-Host` (öffentlicher Host laut Proxy). Cross-Site-POSTs von fremden Websites ohne gültiges Token werden weiterhin mit 403 abgelehnt.
- Nach dem Update das Dashboard im Browser einmal neu laden (damit die neue Seite mit Token geladen wird).

## v9 – Teams-Browser-Login (Auth Code + PKCE)

- **Warum:** Der Schul-Tenant blockiert per Conditional Access den Device-Code-Flow („Hierauf haben Sie keinen Zugriff …“). Der neue **Browser-Login** läuft wie ein normaler Microsoft-Login im Browser und geht evtl. durch, wenn nur der Code-Flow blockiert ist. Blockiert die Schule externe Apps generell, hilft er nicht – dann bleibt nur die Schul-IT.
- **Neu im Dashboard (🟣 Microsoft Teams):** Button **„Mit Microsoft verbinden (Browser-Login)“** neben dem Code-Login (der bleibt als Fallback). Darunter aufklappbar die genaue **Redirect-URI** zum Eintragen in der Entra-App (mit Kopier-Knopf, automatisch aus der Dashboard-Adresse abgeleitet, Proxy-aware für Cloud Shell/Render) plus optionaler manueller Override.
- **Einmalig in der Entra-App nötig:** Redirect-URI unter **„Mobile and desktop applications“** eintragen (Public Client, PKCE ohne Secret). Nicht „Web“ (verlangt Secret) und nicht „SPA“ (verlangt Browser-Origin). Anleitung oben unter „Browser-Login“. Achtung: Die Cloud-Shell-Adresse kann sich pro Session ändern; `http://localhost/api/teams/callback` ist lokal die stabile Variante (Port wird von Entra ignoriert).
- **Sicherheit:** PKCE (S256) + einmaliger State (10 Min., serverseitig), Callback `/api/teams/callback` ohne Dashboard-Passwort, aber nur mit gültigem State wirksam; keine Tokens/Fehlerdetails in URLs oder Logs; Microsoft-Fehler (Admin-Consent, Conditional Access, Redirect-URI, falsche Plattform, MFA) werden auf Deutsch erklärt. Tokens wie bisher in `data/teams-tokens.json` (600), Refresh unverändert.
- 6 neue Tests (PKCE/State, Redirect-URI-Validierung/-Ableitung inkl. Cloud Shell, Callback mit Mock-Token-Endpunkt, Fehlerfälle): **32/32 grün**.

## Stoff-Dateien hochladen (Teams-Alternative, v11 / 1.8.0)

Wenn die Schule den Teams-Login blockiert (Admin-Consent), geht es ohne Teams:

1. Stoff-Datei in Teams herunterladen.
2. Dashboard öffnen → **„📎 Stoff hochladen“** → Fach eintragen, optional Datum/Titel, Datei wählen, **Hochladen**.
3. Die Klasse schreibt `!schularbeit` (oder `!schularbeit mathe`) und bekommt die Datei mit Download-Link.

- Erlaubt: PDF, DOCX, PPTX, XLSX, TXT, MD, PNG, JPG, GIF, WEBP; max. **20 MB** pro Datei, insgesamt max. **350 MB** (Bot-Hosting Free hat 512 MB Platte inkl. Bot).
- Dateien liegen persistent in `data/uploads/`, Metadaten in `data/uploads.json` (beides nicht im Git).
- Download-Link: `/files/<32-stellige Zufalls-ID>` ohne Login, damit die Klasse ihn öffnen kann. Die ID ist unratbar, aber wer den Link hat, kann die Datei herunterladen – nur Stoff hochladen, der für die Klasse bestimmt ist.
- Löschen im Dashboard in der Upload-Liste.
- `PUBLIC_BASE_URL` auf die öffentliche Dashboard-Adresse setzen, damit der Bot absolute Links schickt.
