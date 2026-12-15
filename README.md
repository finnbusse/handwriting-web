# Handschrift – Web

Alles, was aus dem Projekt *Handschrift* in den Betrieb geht: die Web-App und
der Server dahinter, später auch die Anbindung an Claude und ChatGPT (MCP).

Die Forschung dazu liegt in
[handwriting-ml](https://github.com/finnbusse/handwriting-ml-fable): Modell,
Training, Messungen und die schlanke Test-App. Dort entsteht auch die
Schreib-Engine; dieses Repository übernimmt sie in festen Versionen.

## Was hier liegt

**Die Web-App zum Sammeln von Schriftproben** (<https://ink-ml.finnb.tech>): Man
meldet sich mit Hugging Face an, schreibt mit dem Stift vorgegebene Sätze ab, und
jede Zeile landet als Strichfolge in einem privaten Datensatz. Die ersten 50 Sätze
sind für alle gleich; danach kommen beliebig viele weitere.

**Die Seite „Meine Schrift“** (`/schreiben`): Getippter Text wird im Browser in
einer trainierten Handschrift geschrieben. Die Seite ist für alle aus, bis sie in
der Übersicht für eine Person freigegeben wird. Dort wird auch festgelegt, welche
Modelle die Person auswählen kann und welches davon ihr Standard ist. Admins sehen
alle Modelle. Gerechnet wird mit dem schnellen Rechenkern (WebAssembly); wo ein Browser ihn nicht ausführen kann, rechnet die Engine von selbst in JavaScript weiter.

| Ordner | Inhalt |
|---|---|
| `public/` | die Seite selbst, ohne Build-Schritt (HTML, CSS, ES-Module) |
| `public/hw/` | Schreibfeld, Vorlagen und Speicher, unverändert übernommen aus handwriting-ml (siehe unten) |
| `public/ink/` | Schreib-Ansicht und Schreib-Engine für „Meine Schrift“, unverändert übernommen aus handwriting-ml (`MANIFEST.json` nennt Commit und Prüfsummen) |
| `server/` | die API: Anmeldung, Zeilen, Abgleich mit dem Datensatz, Übersicht für Admins, Modelle und Trainingsstart |
| `worker/` | Einstieg für Cloudflare Workers; reicht `/api/*` und `/auth/*` an die API, alles andere an `public/` |
| `db/migrations/` | das Datenbankschema (PostgreSQL bei Neon) |
| `tests/` | API-Tests gegen ein lokales PostgreSQL, ein Browser-Test mit simuliertem Stift |
| `tools/` | lokaler Server, Migration, Übernahme des Schreibfelds, Commit-Hook |

## Lokal starten

Gebraucht werden Node.js 22 und ein PostgreSQL.

```bash
npm install
```

```bash
DATABASE_URL=postgresql://… npm run migrate
```

```bash
DATABASE_URL=postgresql://… npm run dev
```

```bash
npm test
```

```bash
npm run test:browser
```

Die Tests legen sich ihre Datenbank selbst an und sprechen mit einem
nachgebauten Hugging Face; echte Konten oder Datensätze berühren sie nicht.

## Betrieb

Cloudflare baut und veröffentlicht den Worker bei jedem Push auf `main`
(`npx wrangler deploy`). Einstellungen ohne Geheimnis stehen in `wrangler.jsonc`;
alles Geheime ist ein Secret am Worker und steht nirgends im Repository:

| Name | Zweck |
|---|---|
| `DATABASE_URL` | die Datenbank |
| `TOKEN_KEY` | verschlüsselt die Hugging-Face-Zugänge der Angemeldeten in der Datenbank |
| `HF_DATASET_TOKEN` | Schreibrecht auf den Sammel-Datensatz; am besten ein fein eingestellter Token, der nur diesen einen Datensatz schreiben darf |
| `HF_OAUTH_CLIENT_SECRET` | nur nötig, wenn die Hugging-Face-App ein Client-Secret verlangt |
| `HF_MODELS_TOKEN` | Leserecht auf das private Modell-Repo; fehlt er, wird `HF_DATASET_TOKEN` benutzt, der das Repo dann lesen können muss |
| `GH_TRAIN_TOKEN` | startet das Training einer Person aus der Übersicht; ein fein eingestellter GitHub-Token nur für das Repository handwriting-ml-fable mit dem Recht „Actions: Read and write“. Fehlt er, zeigt die Übersicht den Weg von Hand |

Die Modelle für „Meine Schrift“ liegen im privaten Modell-Repo `HF_MODELS`
(Standard: `finnbusse/handwriting-ml-usermodels`). Der Browser bekommt sie nie
direkt von Hugging Face, sondern nur über die App, und nur die Modelle, die der
angemeldeten Person zugewiesen sind. Ein Modell heißt nach der Person, deren
Schrift es ist: `<nutzername>-v<version>-<datum>-<uhrzeit>`.

Wer die Übersicht über alle Personen sehen darf, steht in `ADMIN_HF_USERS`
(Hugging-Face-Namen, durch Komma getrennt).

### Ein Modell trainieren

In der Übersicht steht bei jeder Person „Neues Modell trainieren“: nur Adapter
oder ganzes Modell, als Probe (nur für Admins sichtbar) oder als fertiges Modell.
Das Training selbst läuft nicht hier, sondern kostenlos auf GitHub, im Workflow
`train-writer.yml` von handwriting-ml. Die App startet ihn, zeigt den Stand und
nimmt das fertige Modell in die Liste der Person auf. Nötig sind mindestens
20 Zeilen, die schon im Datensatz liegen.

Das Protokoll des Workflows ist öffentlich. Deshalb geht nur der zufällige
Schlüssel der Person hinein, nie ein Name und nie ein Text; am Titel
`<schlüssel> <umfang> <verwendung>` erkennt die App, zu wem ein Lauf gehört.

Ohne Einstellung gelten `finnbusse/handwriting-ml-fable`, der Branch `master` und
das Grundmodell `mixbf`; `TRAIN_REPO`, `TRAIN_REF` und `TRAIN_BASE` ändern das.

## Das Schreibfeld kommt aus handwriting-ml

Die Dateien unter `public/hw/` werden hier nie von Hand geändert. Änderungen
entstehen in handwriting-ml (`web/`), werden dort committet und dann übernommen:

```bash
node tools/sync-capture.mjs ../handwriting-ml-fable
```

`public/hw/MANIFEST.json` nennt den Commit und die Prüfsummen;
`npm run check:capture` vergleicht sie.

Dasselbe gilt für `public/ink/`. Die Ansicht dort erwartet Einstellungen, die in
handwriting-ml ein eigenes Skript setzt; hier setzt sie `public/js/write-boot.js`,
das vor den Modulen der Seite geladen wird.

Der Browser-Test der Seite braucht echte Modelldateien und läuft deshalb nur mit
einem Ordner, der `models/<id>/model.json` und `model.bin` enthält:

```bash
MODELS=<ordner> node tests/browser/write.mjs
```

Den Trainingsstart prüft ein eigener Browser-Test mit nachgebautem GitHub:

```bash
node tests/browser/train.mjs
```

## Was hier nie liegt

Keine Handschrift-Aufnahmen, keine trainierten Modelle, keine Schlüssel. Die
liegen in privaten Repos oder in der Umgebung des Servers.

## Lizenz

Der Code und die Dokumentation stehen unter der [Apache-Lizenz 2.0](LICENSE),
Copyright 2026 Finn Busse (siehe [NOTICE](NOTICE)). Die Lizenz gilt nicht für
Handschrift-Aufnahmen und nicht für trainierte Modelle.
