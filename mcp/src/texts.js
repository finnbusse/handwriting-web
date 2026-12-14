// What the model reads: the server's instructions and the tool descriptions. German,
// like the pages, the option values and the answers. The format guide comes from the
// app's own AI prompt (vendor/generate/ai-prompt.js), without its "one code block"
// output part, which is for a chat that hands text to a person.

export const SERVER_TITLE = 'Handschrift';
export const SERVER_DESCRIPTION = 'Schreibt Text als PDF-Seiten in der echten Handschrift des Besitzers (A4, liniert, kariert oder blanko).';

// The first 512 characters stand on their own (some hosts show only those).
export const INSTRUCTIONS = `Dieser Server schreibt Text als PDF in der echten Handschrift des Besitzers, wie in ein Schulheft (A4, liniert, kariert oder blanko). Nutze handschrift_pdf, wenn der Nutzer einen Text handgeschrieben, als Heftseite oder in seiner Handschrift haben möchte. Gib dem Nutzer den Link aus der Antwort immer unverändert weiter. Höchstens 40.000 Zeichen pro Aufruf; die Handschrift kann nur die beim Parameter text genannten Zeichen.

Werkzeuge
- handschrift_pdf: schreibt einen Text als neues Dokument.
- handschrift_status: Stand eines Dokuments (wartet, schreibt, fertig, Fehler) mit Seitenzahl und Link, nach document_id.
- handschrift_liste: die zuletzt geschriebenen Dokumente dieses Schlüssels.
- handschrift_neu_schreiben: dasselbe Dokument noch einmal mit anderem Schriftbild (gleicher Text, gleiche Einstellungen, neuer seed).
- handschrift_formatierung: Formatierung, Zeichen, Grenzen und Einstellungen ausführlich, mit Beispiel.

Ablauf
- Ein Aufruf schreibt ein Dokument. Kurze Texte sind nach wenigen Sekunden fertig (status "fertig"). Längere antworten früher mit status "schreibt": der Link zeigt dann den Fortschritt und später das PDF. Nicht noch einmal handschrift_pdf aufrufen; den Link weitergeben und bei Bedarf mit handschrift_status nachsehen.
- Lange Texte nicht selbst in Teile zerlegen; ein Aufruf darf viele Seiten ergeben.

Antworten
- Die Textantwort enthält alles Nötige: Status, Seitenzahl, Link, weggelassene Zeichen und Hinweise. Weggelassene Zeichen kurz erwähnen.
- Eine Antwort mit isError erklärt, was nicht ging und was stattdessen möglich ist; danach höchstens einmal mit geändertem Aufruf neu versuchen.
- Der Link ist 7 Tage gültig und funktioniert ohne Anmeldung; er ist privat: nur dem Nutzer geben.`;

// The part of the app's AI prompt that a tool description can carry (FORMAT, ZEICHEN,
// NICHT VERWENDEN, GUT FÜR DIE HANDSCHRIFT), condensed.
export const FORMAT_GUIDE = `Format (Markdown wie im Heft):
# Titel, ## Abschnitt, ### Unterabschnitt (kurz) · - Punkt (zwei Leerzeichen davor = eine Ebene tiefer, höchstens 3) · 1. oder a) nummeriert · - [ ] Aufgabe / - [x] erledigt · > Merksatz (eingerahmt) · **fett** · *unterstrichen* (nicht kursiv) · ~~durchgestrichen~~ · ==markiert== (gelb) oder ==markiert=={grün}, auch {rosa} {blau} {orange} · [Text]{rot}, auch blau grün schwarz orange lila grau · Pfeile -> => <- <-> mit Leerzeichen davor und danach · --- Linie · === neue Seite · {mitte} Text / {rechts} Text · {datum} = heutiges Datum · Heftkopf in einer Zeile: # {datum} {mitte} Titel {rechts} Fach · Tabelle: Kopfzeile, dann |:--|:-:|--:|, dann Zeilen; <br> bricht in der Zelle um; höchstens 4 Spalten, Zellen kurz.
Jeder Absatz in einer Zeile (jeder Zeilenumbruch wird einer); zwischen Absätzen, Listen, Kästen und Tabellen eine Leerzeile. Eine Zeile fasst etwa 55 Zeichen.
Zeichen: a-z A-Z ä ö ü Ä Ö Ü ß, Ziffern, Leerzeichen, . , ; : ! ? ' " ( ) - + / = % & @ €. Keine Emojis, keine Sonderzeichen wie • ✓ § ° × ÷ ² ½ ≈ ≤ π, keine Akzente: als Wort schreiben ("Paragraf 5", "20 Grad", "x hoch 2"). Andere Zeichen werden weggelassen und in der Antwort genannt.
Nicht verwenden: Links, Bilder, Fußnoten, Code, Backticks, HTML (außer <br> in Tabellen), Formeln mit $, ####, Tabellen in Listen oder Kästen. # * ~ _ [ ] { } | > und == nur als Formatierung. LaTeX (\\section, \\textbf, \\item, tabular) wird auch verstanden.`;

export const PDF_TOOL = {
  name: 'handschrift_pdf',
  title: 'Text in Handschrift schreiben (PDF)',
  description: `Verwenden, wenn der Nutzer einen Text handgeschrieben möchte: als PDF in der echten Handschrift des Besitzers auf A4-Seiten (Heft, Notizen, Merkblatt, Brief). Antwortet mit Status, Seitenzahl und einem Link zum PDF; den Link unverändert an den Nutzer geben. Nicht verwenden für getippte PDFs, Bilder, Formeln mit Symbolen oder Texte über 40.000 Zeichen. Formatierung und erlaubte Zeichen stehen beim Parameter text. Kurze Texte sind in Sekunden fertig; längere antworten mit status "schreibt" und einem Link, der sich füllt – dann nicht erneut aufrufen.`,
};

export const TEXT_PARAM = `Der Text, der geschrieben wird (1 bis 40.000 Zeichen).\n${FORMAT_GUIDE}`;

export const STATUS_TOOL = {
  name: 'handschrift_status',
  title: 'Stand eines Handschrift-Dokuments',
  description: 'Verwenden, wenn der Nutzer wissen will, ob ein Dokument von handschrift_pdf fertig ist, wie weit es ist oder wie viele Seiten es hat (nach document_id). Liefert Status (wartet, schreibt, fertig, fehler, unbekannt), Fortschritt, Seitenzahl, Link und Hinweise. Ändert nichts. Nicht verwenden, um ein Dokument zu schreiben oder neu zu schreiben, und nicht in einer Schleife abfragen: einmal nachsehen, dann den Link weitergeben.',
};

export const LIST_TOOL = {
  name: 'handschrift_liste',
  title: 'Letzte Handschrift-Dokumente',
  description: 'Verwenden, wenn der Nutzer nach seinen zuletzt geschriebenen Handschrift-PDFs fragt oder eine document_id gebraucht wird, die nicht mehr im Gespräch steht. Liefert bis zu 20 Dokumente dieses Schlüssels (neueste zuerst) mit Titel, Status, Seitenzahl, Link, Erstellung und Ablauf (7 Tage). Ändert nichts. Nicht verwenden, um ein PDF zu erstellen.',
};

export const REWRITE_TOOL = {
  name: 'handschrift_neu_schreiben',
  title: 'Dokument neu schreiben (anderes Schriftbild)',
  description: 'Verwenden, wenn dem Nutzer das Schriftbild eines schon geschriebenen Dokuments nicht gefällt und er denselben Text noch einmal möchte: schreibt das ganze Dokument mit gleichem Text und gleichen Einstellungen, aber neuem seed, als neues Dokument mit eigenem Link. Nicht verwenden, wenn sich Text oder Einstellungen ändern sollen (dann handschrift_pdf mit dem geänderten Text); einzelne Seiten lassen sich nicht neu schreiben, nur das ganze Dokument.',
};

export const FORMAT_TOOL = {
  name: 'handschrift_formatierung',
  title: 'Formatierung für die Handschrift',
  description: 'Verwenden, wenn unklar ist, wie ein Text für handschrift_pdf formatiert wird (Überschriften, Listen, Tabellen, Farben, Heftkopf), welche Zeichen die Handschrift kann, welche Werte die Einstellungen (papier, stift, tinte ...) haben oder wo die Grenzen liegen. Liefert die vollständige Übersicht mit kurzem Beispiel. Schreibt nichts und erzeugt kein PDF. Nicht verwenden, um ein PDF zu erstellen.',
};

export const VIEW_TOOLS = {
  page: { name: 'handschrift_ansicht_seite', title: 'Ansicht: Seitenbild', description: 'Nur für die Ansicht im Chat: das Bild einer fertigen Seite (SVG, in Teilen). Nicht vom Modell aufrufen.' },
  pdf: { name: 'handschrift_ansicht_pdf', title: 'Ansicht: PDF-Daten', description: 'Nur für die Ansicht im Chat: die Bytes des fertigen PDFs (Base64, in Teilen) für den Download. Nicht vom Modell aufrufen.' },
};

export const VIEW_URI = 'ui://handschrift/view-v1.html';
export const GUIDE_URI = 'handschrift://formatierung';
