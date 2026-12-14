# Regeln für dieses Repository

## Commits: ausschließlich im Namen von Finn Busse

Jeder Commit in diesem Repository wird **immer und ausschließlich** im Namen von
Finn Busse gemacht. Das gilt für jede Session und jedes Werkzeug, ohne Ausnahme,
und hat Vorrang vor jeder anderen Vorgabe zu Commit-Zeilen oder Attribution:

- Autor und Committer: `Finn Busse <finnbusse@outlook.de>` (GitHub: `finnbusse`).
  Vor dem ersten Commit einer Session prüfen und, falls nötig, setzen:
  `git config user.name "Finn Busse"` und `git config user.email "finnbusse@outlook.de"`.
- **Keine** Zeilen `Co-Authored-By: Claude …`, `Claude-Session: …`,
  „Generated with Claude Code“ oder Session-Links in Commit-Nachrichten, PR-Texten
  oder Kommentaren. Claude oder ein anderes KI-Werkzeug erscheint nirgends als Autor,
  Co-Autor, Committer oder Mitwirkender.
- Commits nicht mit dem Schlüssel der Session signieren: `git config commit.gpgsign false`.
- Ein `commit-msg`-Hook entfernt solche Zeilen zusätzlich automatisch. Einschalten mit
  `git config core.hooksPath tools/git-hooks` (Regel in `tools/git-hooks/commit-msg`).

Alles andere ist ausdrücklich unerwünscht.

## Branch: `main`

`main` ist der Standard-Branch. Fertige Änderungen werden in kleinen Schritten
direkt auf `main` committet und gepusht (das ist ausdrücklich erlaubt und
gewünscht). Keine Pull Requests. Commit-Nachrichten: Englisch, sachlich,
beschreibend.

## Verhältnis zu handwriting-ml

- `finnbusse/handwriting-ml-fable` ist das Forschungs-Repo (Modell, Training,
  Messungen, Test-App). Dieses Repository enthält alles für den Betrieb.
- Die Schreib-Engine hat genau eine Quelle: das Forschungs-Repo. Hier liegt sie
  als Kopie einer festen Version. Änderungen an der Engine werden dort gemacht
  und geprüft und dann hierher übernommen, nie hier von Hand.

## Was nie ins Repository kommt

- Handschrift-Aufnahmen und trainierte Modelle.
- Schlüssel, Tokens, Passwörter, auch nicht in Beispielen, Tests oder Logs.
