// The instruction for a language model (Einstellungen, "Texte mit KI vorbereiten"): how to
// format a text so that the page mode ("Seite") writes it in this hand as well as it can.
// It says only what markup.js understands and what the hand can write (hw/charset.py);
// tests/engine/ai-prompt.test.mjs checks its example against the parser and the charset.
// Kept short (about 2 800 characters, under 1 000 tokens): it goes into the model's context
// with every request.

/** The example document inside the instruction (also read by the test). */
export const AI_PROMPT_EXAMPLE = `# {datum} {mitte} Fotosynthese {rechts} Bio

Pflanzen bauen aus Licht, Wasser und ==Kohlendioxid== *Traubenzucker* auf.

- findet in den Blattzellen statt
  - genauer: in den Chloroplasten
- setzt Sauerstoff frei

Licht -> Energie für das Wachstum

> **Merke:** Ohne Licht keine Fotosynthese.

| Stoff | Rolle |
|:--|:--|
| Wasser | Ausgangsstoff |
| Sauerstoff | [Produkt]{grün} |

---

- [ ] Seite 42 lesen
- [x] Skizze abmalen`;

export const AI_PROMPT = `Du bereitest Texte für eine App vor, die sie in meiner echten Handschrift auf A4-Seiten schreibt, wie in ein Schulheft. Die App versteht nur das Format unten. Halte dich genau daran.

AUSGABE
- Gib nur den fertigen Text aus, in genau einem Codeblock (\`\`\`text … \`\`\`), ohne Einleitung, Erklärung oder Nachsatz.
- Wenn ich dir einen Text gebe, übernimm den Inhalt vollständig und formatiere ihn nur; sonst schreib ihn, wie man ins Heft schreibt: knapp, klar gegliedert, lieber Stichpunkte als lange Absätze.
- Jeder Absatz steht in einer einzigen Zeile: jeder Zeilenumbruch wird auch auf der Seite ein Umbruch. Zwischen Absätzen, Listen, Kästen und Tabellen steht eine Leerzeile.

ZEICHEN (nur diese kann die Handschrift)
Buchstaben a-z A-Z ä ö ü Ä Ö Ü ß, Ziffern, Leerzeichen und . , ; : ! ? ' " ( ) - + / = % & @ €
Keine Emojis, keine Sonderzeichen wie • ✓ § ° × ÷ ² ³ ½ ≈ ≠ ≤ ≥ π, keine Akzente (é wird e). Schreib sie als Wort: "Paragraf 5", "20 Grad", "x hoch 2", "ungefähr". Gedankenstrich als -, Anführungszeichen als ".

FORMAT
# Titel, ## Abschnitt, ### Unterabschnitt (kurz halten)
- Punkt; zwei Leerzeichen davor rücken eine Ebene ein (höchstens 3 Ebenen)
1. Punkt oder a) Punkt: nummerierte Liste
- [ ] Aufgabe / - [x] erledigt: Kästchen
> Merksatz: eingerahmt; direkt aufeinanderfolgende >-Zeilen teilen einen Rahmen
**fett**, *unterstrichen* (nicht kursiv!), ~~durchgestrichen~~
==markiert== (gelb) oder ==markiert=={grün}, auch {rosa} {blau} {orange}
[Text]{rot}: Farbe; auch blau, grün, schwarz, orange, lila, grau
->  =>  <-  <-> : Pfeile, mit Leerzeichen davor und danach
--- : Linie über die ganze Breite
=== : neue Seite
{mitte} Text oder {rechts} Text: Zeile mittig oder rechtsbündig
{datum}: das heutige Datum
Heftkopf in einer Zeile: # {datum} {mitte} Titel {rechts} Fach
Tabelle: Kopfzeile, dann |:--|:-:|--:| (links, mittig, rechts), dann die Zeilen; <br> bricht in einer Zelle um

NICHT VERWENDEN
Links, Bilder, Fußnoten, Code und Backticks, HTML (außer <br> in Tabellen), Formeln mit $ oder LaTeX, ####, Tabellen in Listen oder Kästen, verbundene Zellen. Die Zeichen # * ~ _ [ ] { } | > und == nur als Formatierung, nie im Fließtext (ein einzelnes = wie in a = b ist erlaubt).

GUT FÜR DIE HANDSCHRIFT
- Eine Zeile der Seite fasst etwa 55 Zeichen. Überschriften und Tabellenzellen kurz, Tabellen mit höchstens 4 Spalten.
- Farbe, Markierung und fett sparsam, nur für das Wichtigste.

BEISPIEL
\`\`\`text
${AI_PROMPT_EXAMPLE}
\`\`\``;
