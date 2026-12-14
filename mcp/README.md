# Handschrift-MCP-Server

Ein MCP-Server, der getippten Text als PDF in der eigenen Handschrift schreibt: A4-Seiten,
liniert, kariert oder blanko, mit Überschriften, Listen, Tabellen, Farben und Heftkopf.
Claude (und andere MCP-Clients) rufen ihn als Konnektor auf; die Antwort enthält einen
Link zum PDF, und in Hosts mit MCP Apps zeigt eine Ansicht im Chat die Seiten mit
Download.

Er ersetzt den Python-Server aus dem ML-Repo. Neu: ein einziger Node.js-Prozess (kein
Python, kein PyTorch), die Schreib-Engine der Web-App als WebAssembly in Worker-Threads,
der Schlüssel nur noch im Header, mehrere Werkzeuge und die Ansicht im Chat.

## Was er kann

| Werkzeug | Wofür |
|---|---|
| `handschrift_pdf` | schreibt einen Text als neues PDF (Name wie beim alten Server, alte Parameter gelten weiter) |
| `handschrift_status` | Stand eines Dokuments: wartet, schreibt, fertig, Fehler; Seitenzahl, Link |
| `handschrift_liste` | die zuletzt geschriebenen Dokumente des Schlüssels (7 Tage) |
| `handschrift_neu_schreiben` | dasselbe Dokument noch einmal mit anderem Schriftbild (neuer seed); immer das ganze Dokument |
| `handschrift_formatierung` | Formatierung, Zeichen, Einstellungen, Grenzen, Beispiel |

Dazu kommen zwei Werkzeuge nur für die Ansicht (`handschrift_ansicht_seite`,
`handschrift_ansicht_pdf`); das Modell sieht sie nicht. Eine Auswahl des Modells gibt es
nicht: jeder Schlüssel gehört zu einem Konto, und das Konto legt das Modell fest.

Adressen:

| Pfad | Inhalt |
|---|---|
| `POST /mcp` | MCP (Streamable HTTP, zustandslos), alle Werkzeuge |
| `POST /mcp/gen` | nur das Schreiben: `handschrift_pdf`, `handschrift_status`, `handschrift_neu_schreiben` |
| `GET /files/<id>` | das PDF; solange es entsteht, eine Seite mit Fortschritt, die sich selbst neu lädt |
| `GET /healthz` | `{"ok": true, "model": "<version>", "busy": false}` |
| alles andere | 404 (auch `/api/v1`, das ist reserviert) |

Kurze Texte sind nach wenigen Sekunden fertig. Längere antworten nach höchstens
`HANDSCHRIFT_WAIT_SECONDS` mit Status „schreibt“ und dem Link, der sich dann füllt;
währenddessen schickt der Server Fortschrittsmeldungen. So läuft kein Aufruf in eine
Zeitüberschreitung. Gemessen (4 Kerne, 3 Worker, im Container): formatiertes Blatt mit
Kopfzeile, Liste, Kasten und Tabelle (467 Zeichen, 1 Seite) 8,3 s; 2.000 Zeichen
(3 Seiten) 36 s, die Antwort kam nach 20 s mit dem Link.

## Einstellungen (Umgebungsvariablen)

| Variable | Bedeutung | Standard |
|---|---|---|
| `HANDSCHRIFT_PUBLIC_URL` | öffentliche Adresse, z. B. `https://handschrift.example`; daraus werden die Links gebaut, und nur dieser Host-Header wird angenommen (sonst 421). Immer setzen, sobald der Server von außen erreichbar ist | aus der Anfrage |
| `HANDSCHRIFT_MODEL_REPO` | privates Hugging-Face-Modell-Repo (`name/repo`); daraus kommen das neueste Modell (`models/index.json`, `models/<id>/model.json` + `model.bin`) und `mcp/keys.json` | – |
| `HF_TOKEN` | Token mit Leserecht auf dieses Repo (nur lesen) | – |
| `HANDSCHRIFT_MODEL_DIR` | stattdessen ein lokaler Ordner mit `model.json` und `model.bin` (Export der Web-App); der Ordnername ist die Version | – |
| `HANDSCHRIFT_KEY_HASHES` | SHA-256-Hashes gültiger Schlüssel, durch Komma getrennt (Konto `standard`) | – |
| `HANDSCHRIFT_KEYS_FILE` | Schlüsseldatei | `<DATA>/keys.json` |
| `HANDSCHRIFT_DATA` | Ordner für PDFs, Seitenbilder, Modell-Cache, Schlüsseldatei | `./data` (im Container `/data`) |
| `PORT` / `HANDSCHRIFT_PORT` | Port | `8080` |
| `HANDSCHRIFT_HOST` | Adresse, auf der gelauscht wird | `0.0.0.0` |
| `HANDSCHRIFT_ALLOWED_HOSTS` | weitere erlaubte Host-Header, durch Komma getrennt | – |
| `HANDSCHRIFT_ALLOWED_ORIGINS` | wenn gesetzt: nur diese `Origin`-Werte auf `/mcp` (sonst 403) | nicht geprüft, nur protokolliert |
| `HANDSCHRIFT_WORKERS` | Schreib-Worker (Rechenkerne) | Kerne − 1, höchstens 4 |
| `HANDSCHRIFT_WAIT_SECONDS` | so lange wartet die Antwort höchstens aufs PDF | `20` |
| `HANDSCHRIFT_BUDGET` | PDFs pro Schlüssel und Stunde | `30` |
| `HANDSCHRIFT_CALLS` | Schreib-Aufrufe pro Schlüssel und Stunde, abgelehnte mitgezählt | doppeltes Budget |
| `HANDSCHRIFT_QUEUE` | Texte, die höchstens warten dürfen | `3` |
| `HANDSCHRIFT_MAX_MINUTES` | danach wird ein PDF abgebrochen | `20` |
| `HANDSCHRIFT_MAX_CHARS` | Zeichen pro Text | `40000` |
| `HANDSCHRIFT_KEEP_DAYS` | Tage, die ein PDF (und sein Text, für „neu schreiben“) gespeichert bleibt | `7` |
| `HANDSCHRIFT_MAX_MB` | Platz für alle Dokumente zusammen | `500` |
| `HANDSCHRIFT_TIMEZONE` | Zeitzone für `{datum}`, wenn der Host keine schickt | `Europe/Berlin` |
| `HANDSCHRIFT_AUTH_FAILURES` | falsche Schlüssel pro Adresse und Minute bis 429 | `20` |
| `HANDSCHRIFT_LOG_LEVEL` | `debug`, `info`, `warn`, `error` | `info` |

Ohne Schlüssel lehnt der Server jede MCP-Anfrage ab (401).

## Schlüssel

Der Schlüssel steht **nur im Header**: `Authorization: Bearer <schlüssel>` (oder
`X-API-Key: <schlüssel>`). In der Adresse wird er nicht mehr angenommen. Gespeichert wird
nur sein SHA-256-Hash; in Protokollen erscheinen nur die ersten 8 Zeichen des Hashes.

Einen Schlüssel anlegen (zeigt ihn genau einmal):

```
npm run key -- create --label "Claude"
```

Im Container (Volume wie unten):

```
docker exec -it handschrift-mcp node src/keys-cli.js create --label "Claude"
```

Weitere Befehle: `list`, `revoke <id>`, `rotate <id>` (neuer Schlüssel, der alte gilt
noch 7 Tage), `hash` (liest einen Schlüssel von der Eingabe, gibt den Hash aus). Der
laufende Server liest die Datei nach spätestens 2 Sekunden neu.

Andere Quellen, alle zusammen gültig: `HANDSCHRIFT_KEY_HASHES` und `mcp/keys.json` im
Modell-Repo (`{"keys": [{"sha256": "…", "account": "standard", "label": "…"}],
"accounts": {"standard": {"model": "neuest"}}}`, höchstens einmal pro Minute gelesen, nach
einer Stunde ohne erfolgreiches Lesen ungültig). Ein Eintrag mit `"revoked": true` in
irgendeiner Quelle sperrt den Schlüssel. Schlüssel des alten Servers (43 Zeichen) gelten
weiter, nur eben im Header.

## Bauen und starten

Docker (aus diesem Ordner `mcp/`):

```
docker build -t handschrift-mcp .
```

Das Image braucht nur Node.js 22 und läuft auf linux/amd64 und linux/arm64 (Raspberry Pi:
dort bauen oder `docker buildx build --platform linux/arm64 -t handschrift-mcp .`).
Antwortet Docker Hub mit „429 Too Many Requests“, geht dasselbe Basis-Image auch über einen
Spiegel: `--build-arg NODE_IMAGE=mirror.gcr.io/library/node:22-slim`.

Die Einstellungen kommen in eine Datei `handschrift.env` (`chmod 600 handschrift.env`):

```
HANDSCHRIFT_PUBLIC_URL=https://<deine-adresse>
HANDSCHRIFT_MODEL_REPO=<name/repo>
HF_TOKEN=<token>
HANDSCHRIFT_KEY_HASHES=<hash>
```

```
docker run -d --name handschrift-mcp --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v handschrift-mcp-daten:/data \
  --env-file handschrift.env handschrift-mcp
```

Ohne Docker: `npm ci --omit=dev`, dann `npm start` (Node.js 22).

### Den alten Server ersetzen

Der alte Container hieß `handschrift` (Image `handschrift`, Volume `handschrift-daten`).
Der neue bekommt einen eigenen Namen und ein eigenes Volume, damit ein Zurück jederzeit geht:

1. Im Repo den neuen Stand holen, dann `cd mcp && docker build -t handschrift-mcp .`
2. `handschrift.env` übernehmen. `HANDSCHRIFT_KEY_HASHES`, `HANDSCHRIFT_MODEL_REPO`,
   `HF_TOKEN` und `HANDSCHRIFT_PUBLIC_URL` bleiben gleich. `HANDSCHRIFT_THREADS` heißt jetzt
   `HANDSCHRIFT_WORKERS`; `HANDSCHRIFT_NODE` entfällt. `HANDSCHRIFT_MODEL_DIR` muss, falls
   benutzt, auf einen Ordner mit `model.json` und `model.bin` zeigen (nicht mehr `model.pt`).
3. Alten Container anhalten (nicht löschen): `docker stop handschrift`
4. Neuen starten (Befehl oben, gleicher Port, damit Tunnel oder Proxy unverändert bleiben).
5. Prüfen: `curl https://<deine-adresse>/healthz` zeigt `{"ok":true,"model":"<version>",…}`
   (das Modell lädt beim ersten Start einige Sekunden), und `docker ps` zeigt `healthy`.
6. Den Konnektor in Claude neu anlegen (nächster Abschnitt): die alte Adresse
   `/k/<schlüssel>/mcp` gibt es nicht mehr.
7. Läuft alles: `docker rm handschrift`, später `docker volume rm handschrift-daten`.
   Zurück zum alten: `docker stop handschrift-mcp && docker start handschrift`.

Alte PDF-Links (aus dem alten Volume) gehen beim Wechsel verloren; sie wären ohnehin
nach 7 Tagen abgelaufen.

## In Claude hinzufügen

claude.ai, Desktop oder App: Einstellungen → Konnektoren → „Benutzerdefinierten
Konnektor hinzufügen“.

- Name: „Handschrift“, URL: `https://<deine-adresse>/mcp`
- Anmeldung: **API key**, „Send as“ **Authorization: Bearer**, als Wert nur den
  Schlüssel. Bietet der Dialog kein „API key“: „No sign-in“ wählen und unter „Request
  headers“ `Authorization` mit dem Wert `Bearer <schlüssel>` eintragen.
- Schneller: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Handschrift&connectorUrl=https%3A%2F%2F<deine-adresse>%2Fmcp`
  öffnet den Dialog schon ausgefüllt; den Schlüssel trägt man trotzdem selbst ein (er
  gehört nie in einen Link).
- Die Anmeldung lässt sich nachträglich nicht ändern; für einen neuen Schlüssel den
  Konnektor entfernen und neu anlegen.

Claude Code:

```
claude mcp add --transport http handschrift https://<deine-adresse>/mcp \
  --header "Authorization: Bearer <schlüssel>"
```

Danach im Chat: „Schreib diesen Text als PDF in meiner Handschrift, kariert.“

**ChatGPT** kann einem eigenen Konnektor keinen Header mitgeben (nur „OAuth“ oder „keine
Anmeldung“). Mit diesem Server geht ChatGPT deshalb erst, wenn eine Anmeldung über OAuth
dazukommt. Die Stelle dafür ist `src/auth.js`: dort würde ein geprüftes OAuth-Token in
dasselbe Konto übersetzt wie heute der Schlüssel; dazu kämen
`/.well-known/oauth-protected-resource`, ein Autorisierungsserver und ein
`resource_metadata`-Verweis im 401. Die Ansicht im Chat ist schon für beide Hosts gebaut.

## Datenschutz und Sicherheit

- Der Text eines Dokuments wird mit dem PDF bis zu 7 Tage gespeichert (für
  `handschrift_neu_schreiben`) und danach gelöscht; in Protokollen steht er nie, nur
  Länge, Stückzahl und Einstellungen.
- Wer einen PDF-Link hat, kann das PDF lesen (128-Bit-Zufalls-ID, nicht erratbar). Links
  nur dem Nutzer geben.
- Antworten tragen `Cache-Control: no-store`, `Referrer-Policy: no-referrer` und
  `X-Robots-Tag: noindex`. Der Schlüssel erscheint in keiner Antwort, keinem Link, keinem
  Protokoll und keiner Ansicht; die Schreib-Worker bekommen keine Umgebungsvariablen.
- Ein Tunnel oder Proxy davor sollte Header nicht protokollieren.

## Entwicklung

```
npm ci
npm test
```

Die Tests brauchen für die Teile, die wirklich schreiben, ein Modell:
`HANDSCHRIFT_TEST_MODEL=<ordner mit model.json und model.bin> npm test`. Ohne es werden
diese Tests mit Hinweis übersprungen.

Die Engine (`vendor/`) stammt unverändert aus dem ML-Repo (`web/js/`) und wird nie von
Hand geändert. Neuen Stand übernehmen (aus dem Hauptordner dieses Repos, das ML-Repo
daneben ausgecheckt und sauber):

```
node tools/sync-engine.mjs ../handwriting-ml-fable
node tools/sync-engine.mjs --check
cd mcp && npm test
```

`vendor/MANIFEST.json` nennt den Commit und die Prüfsumme jeder Datei.
