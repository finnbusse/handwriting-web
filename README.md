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

| Ordner | Inhalt |
|---|---|
| `public/` | die Seite selbst, ohne Build-Schritt (HTML, CSS, ES-Module) |
| `public/hw/` | Schreibfeld, Vorlagen und Speicher, unverändert übernommen aus handwriting-ml (siehe unten) |
| `server/` | die API: Anmeldung, Zeilen, Abgleich mit dem Datensatz, Übersicht für Admins |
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

Wer die Übersicht über alle Personen sehen darf, steht in `ADMIN_HF_USERS`
(Hugging-Face-Namen, durch Komma getrennt).

## Das Schreibfeld kommt aus handwriting-ml

Die Dateien unter `public/hw/` werden hier nie von Hand geändert. Änderungen
entstehen in handwriting-ml (`web/`), werden dort committet und dann übernommen:

```bash
node tools/sync-capture.mjs ../handwriting-ml-fable
```

`public/hw/MANIFEST.json` nennt den Commit und die Prüfsummen;
`npm run check:capture` vergleicht sie.

## Was hier nie liegt

Keine Handschrift-Aufnahmen, keine trainierten Modelle, keine Schlüssel. Die
liegen in privaten Repos oder in der Umgebung des Servers.

## Lizenz

Der Code und die Dokumentation stehen unter der [Apache-Lizenz 2.0](LICENSE),
Copyright 2026 Finn Busse (siehe [NOTICE](NOTICE)). Die Lizenz gilt nicht für
Handschrift-Aufnahmen und nicht für trainierte Modelle.
