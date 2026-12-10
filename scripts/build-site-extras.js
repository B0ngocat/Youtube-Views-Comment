#!/usr/bin/env node
/*
 * The plain files published next to the protected page, so an AI assistant can fetch the MCP server (and, locked with the
 * password, the handwriting) by address instead of the user uploading them each time:
 *
 *   handwriting-mcp.js        the server, one file, no dependencies          (+ .sha256)
 *   handwriting-mcp-pdf.js    the same with inspect_pdf and fill_pdf          (+ .sha256)
 *   handwriting.enc.json      the user's samples, sealed with the password (only when there is one to publish)
 *   handwriting-engine.zip    everything for someone starting from scratch: the project, both servers, the guide (+ .sha256)
 *   mcp.txt                   how to fetch and run it all, in plain text
 *
 * The program files hold none of the user's handwriting. The samples are only ever published sealed (mcp/sealed.js).
 * When a sealed file is there, the published servers know its address, so they need only the password.
 *
 *   SITE_PASSWORD=... HANDWRITING_FILE=my-handwriting.json node scripts/build-site-extras.js <outDir> [site address]
 *
 * Without HANDWRITING_FILE, a handwriting.enc.json already in <outDir> is kept and used.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { build } = require('./build-mcp');
const { seal, unseal } = require('../mcp/sealed');
const { buildZip } = require('./pack');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ENC = 'handwriting.enc.json';

function instructions(base, hashes, hasSamples) {
  const url = (f) => (base ? base.replace(/\/?$/, '/') + f : f);
  const run = hasSamples
    ? `Run it (speaks MCP over stdin/stdout). The owner's handwriting is published on the site, locked with a password, and this copy
already knows where it is, so all it needs is the password, which the owner gives you:
  HANDWRITING_PASSWORD='<the password>' node handwriting-mcp.js
  (put the password in the environment, not on the command line, so it stays out of process lists and logs)
If this computer cannot reach the site from Node (a proxy), download the sealed file with curl and point at it:
  curl -fsSLO ${url(ENC)}
  HANDWRITING_PASSWORD='<the password>' node handwriting-mcp.js --samples handwriting.enc.json
If the owner gives you an unlocked my-handwriting.json instead:  node handwriting-mcp.js --samples my-handwriting.json`
    : `Run it (speaks MCP over stdin/stdout). It needs the owner's samples file:
  node handwriting-mcp.js --samples /path/to/my-handwriting.json
  (without --samples it looks for my-handwriting.json in the current folder, then next to the file)`;
  return `Handwriting MCP server
======================

Writes text or math in the owner's own handwriting and returns it as a PNG or an SVG. One file of plain Node.js (18 or newer),
no npm packages. The program contains no handwriting. ${hasSamples ? "The handwriting is in a separate sealed file on this site (AES-256, password needed) or in the owner's own unlocked export." : 'The handwriting is in a separate file the owner exports from the Teach tab of the app.'}
It is read into memory and never sent anywhere.

Everything, for someone starting from scratch (no password): the whole project, both servers and a setup guide.
Give this to an AI assistant and tell it to read START-HERE.txt inside:
  curl -fsSLO ${url('handwriting-engine.zip')}
  sha256sum handwriting-engine.zip     # should be ${hashes['handwriting-engine.zip']}
  unzip handwriting-engine.zip

Just the server
  curl -fsSLO ${url('handwriting-mcp.js')}
  sha256sum handwriting-mcp.js     # should be ${hashes['handwriting-mcp.js']}

A version that can also read and fill PDFs (2 MB) is ${url('handwriting-mcp-pdf.js')}
  sha256 ${hashes['handwriting-mcp-pdf.js']}

${run}

As a web address instead of a program (add to the command above)
  --http 8787 --token <a secret of 16+ characters>
  then POST http://127.0.0.1:8787/mcp with the header  Authorization: Bearer <token>

Tools
  handwriting_status   is the handwriting loaded, which characters have no sample
  write_text           {text, kind: "text"|"math"|"mixed" (words with $math$ inside, one answer), width_pt, letter_height_pt, ink, seed, format, include_base64}
                       format "png" (default): a PNG as MCP image content (include_base64 also gives it as text)
                       format "svg": the SVG markup itself as text, transparent, sized in points
                       format "both": both. Start with --format svg to make SVG the default.
  write_batch          {items: [{text, kind, seed, ...}], format, return_images}   many at once, handwriting loaded once
  inspect_pdf, fill_pdf   (PDF version only) find where answers go on a PDF, and write them in
                       fill_pdf also takes notability: true (and pen_width): it then saves a Notability note
                       (<name>-filled.note) whose pages are the worksheet and whose answers are editable pen
                       strokes. Tell the person to open it from Files with Share, then Notability.
                       fill_pdf also takes marks: [{page, type: circle|tick|cross|underline|strike|box|arrow|line, text: "B)" (printed text,
                       optional nth) or x, y, width, height (points from the top-left) or x1, y1, x2, y2 (arrow, line), seed,
                       letter_height_pt}]: hand-drawn pen marks in the same pen; answers may then be left out. inspect_pdf lists
                       checkbox-like squares as "box x= y= w= h=".
  write_text with format "note" makes a one page Notability note of text (editable pen strokes).

Characters with no sample: write_text, write_batch and fill_pdf check every character before drawing. One the person never
wrote (a degree sign, a macron, a skipped digit) STOPS the call with the exact characters and the words (and answer or item)
they are in; nothing is skipped or guessed. Fix the text or have the person teach them, or pass on_missing: "fallback" to draw
a clean stand-in for symbols and punctuation that have one (listed in the reply: not the person's handwriting, say so).
Letters and digits can never be faked. handwriting_status {check: "<text>"} checks in advance.

seed (write_text, write_batch, each fill_pdf answer): a whole number from 0 (a fill_pdf answer with none gets its own from where it sits, the report says so; write_text defaults to 1); the same seed is the same writing, another is
another take. For digits it picks another of the person's clean examples: re-roll one bad digit by changing that answer's seed.
redo (write_text, each write_batch item, each fill_pdf answer): [{word: "9.81", nth, take}] draws only that word again (another example of its letters; take 1 is another drawing, take 2 yet another) and keeps every other word's letters as they were. In kind mixed a piece of math is one word (its TeX, or math: 2); In kind math, word is a written run as it appears in the TeX ("9.81" in F = 9.81 \\times 4.5); in kind mixed {math: 1, word: "9.81"} redoes a run inside that piece.
Own size and pen: letter_height_pt and pen_pt (points; the pen does not thin with smaller letters) on every call, or --letter-pt / --pen-pt when the server starts. Worked math: one row per step with \\\\ and & before each = (f(x) &= ... \\\\ &= ...); rows are placed by hand (hand: false for ruler straight). Compare with a page the person wrote: show the working, not answer-key notes.
Notes / reference sheets / study guides: fill_pdf with pdf "blank" and "notes": {title, sections: [{heading, items: ["short line", {text, sub: [...], box, source}]}], sources: ["F1 short source"]}. The tool lays them out as the person writes notes (title, headings set apart, lines between topics, details after arrows, page filled). Front and back: a list of these with page 1 and 2. A section's tag ("2") is circled before its heading; main facts as items, extra under them as sub. Key words, not sentences; each number once with its (F1); sources short and handwritten, never typed URLs.
Multiple choice: fill_pdf "questions": [{page, number, choice, work?, kind?, sign_chart?}]. You say what to write; the tool places it as the person does (circles the chosen letter, short working beside the question, longer working under the choices, a long line from the working to a circled letter off to its right). Working is one to three short rows, no words; some questions get only the circle.
fill_pdf preview: "digits" | "all": a small picture of each answer's ink (5 to 10 KB) to check digits without rendering pages.
Math TeX: only commands listed by handwriting_status {math_help: true} work (\\Rightarrow \\implies \\iff \\in \\cup \\bar{x} \\vec{v} y' ...);
others are refused with suggestions, never written out as words.

fill_pdf placing: an answer can give after_text (printed text such as "3.", optional nth) and place ("line" | "right" | "below" | "auto") instead of
x and y/line_y: it goes on the printed ruled line after that text, or in the blank space right of or below it (anything you also give wins; a text
not printed on the page, or place "line" with no line, stops the call; the report says what was resolved). An answer on a printed rule with more
evenly spaced rules under it (10 to 60 pt) is written on each rule in turn; line_spacing_pt gives the spacing for lined paper the PDF does not draw,
follow_lines: false turns it off. WARNING lines say when the writing covers printed text or another answer or leaves the page. inspect_pdf adds
what each line follows (after "Name:") and its place in a run of rules (line 2 of 4, 18 pt apart).

fill_pdf fitting: too long for a box means wrap onto more lines, then grow the box downward (max_height; default stops above the
nearest printed text; grow: false forbids it), and only then shrink, never below min_size_ratio (default 0.8) of the size asked
for. The report says per answer: fits as it is / WRAPPED / box GROWN / SHRUNK / DOES NOT FIT. Read it, and fix the box or the text
instead of handing in answers at visibly different sizes.

Their page, not a generated one (from the owner's real homework next to an AI's): --letter-pt 7.5 on letter paper (they write
small); in kind math a/b is stacked as they write it (dy/dx, x/2; exponents keep the slash; \\slash stays a slash) and typed
spaces are kept; write the work (f'(x) = ..., factor, solve), not answer-key labels (Der:, CP:, EP:); one statement per row;
32^2 not "32 squared"; kind mixed for sentences with math; a sign_chart mark (x, y, width, points, signs, label) on every
increasing/decreasing or extrema problem; use the room in the box; short pieces and arrows, not full sentences; now and then a
false start crossed out with the scribble mark; give all of a page's answers in ONE fill_pdf call (a recorded word is then not
pasted twice); not one column: rows of math wander right as they would by hand, \\\\> puts a side result beside its row, and a
problem is split into two or three answers around the box (working left, chart and conclusion right, arrow marks); mark up
the printed question now and then (circle part of it, marks on a printed graph); copy the owner's habits from their own page
("0 = ..." on the left, Inc/Dec, circle the final answer, cross off used numbers in a bank) and bring in none of your own;
write less than you think, leaving blank space; a final answer about 15% bigger than the working. Each answer's size already
varies a little (same_size: true turns that off); a document filled in several calls carries its memory on if each call is
given the PDF the previous one saved (<pdf>.hw-memory.json).
Not a font: scrawl (0 to 1, default 0.35, also per answer) gives each letter its own size and lean and each line its own slant;
angle_deg on an answer writes it diagonally (a margin note); circles are round loose loops; a long arrow curves by itself and
"curve" (-1 to 1) sets how much. The pen stays one even width (the output is digital). Read "Looking like THEIR page" in FOR-THE-AI.txt.

Big pages and picture pages: letter_height_pt defaults to 9.5 (right for letter/A4). On a slide-sized page (1920 or 2560 pt wide,
a Canva export) scale it with the page, around 16 pt on a 2560 pt page, and compare an x with the print; fill_pdf warns when you do not.
inspect_pdf saying NO TEXT means the page is a picture: render it, look at it, put each answer inside its answer field under its
question, and check the filled page by eye (the box cannot be stopped from growing over printed text there).

Spanish: send the text with its real characters ("¿Cómo estás? Mañana, pingüino, Ángel"). á é í ó ú ü ñ, the capitals
and ¿ ¡ all work: drawn in the person's own accents if they wrote them, otherwise as their plain letter with an accent
over it. Do not remove the accents. Check each accent is over the right letter.

Math input: x^2, \\frac{a}{b}, \\sqrt{x} or sqrt(x), \\sqrt[3]{x} or cubert(x), \\int_0^1, \\sum_{i=1}^{n},
\\text{ words }, and "\\ " for a space that stays (plain spaces are ignored, as in TeX). Digits are the weakest part:
check numbers by looking at the picture. A multiplication sign the person wrote too small to read is left out (handwriting_status says so) and
a clean one is drawn with on_missing "fallback". Every line slides slightly up and down (bounce, 0 to 3, default 1.5; 0 is straight): keep it. Em dashes are refused: use commas. Write only what the owner asked for.

The first call after a fresh start builds the handwriting (about 7 seconds) and caches it in a .handwriting-cache
folder (next to the samples file, or in the current folder when it came from the site), so later starts take under
half a second. That cache holds the handwriting unlocked, so keep it private and do not commit it.
`;
}

function buildExtras(outDir, base, opts) {
  const o = opts || {};
  fs.mkdirSync(outDir, { recursive: true });
  if (o.sealFrom) {
    const plain = fs.readFileSync(o.sealFrom);
    const sealed = seal(plain, o.password, { allowShort: o.allowShort });
    if (!unseal(Buffer.from(sealed), o.password).equals(plain)) throw new Error('the sealed file did not open back to the original, so it was not written'); // prove it opens before publishing it
    fs.writeFileSync(path.join(outDir, ENC), sealed);
  }
  const hasSamples = fs.existsSync(path.join(outDir, ENC));
  const samplesUrl = hasSamples && base ? base.replace(/\/?$/, '/') + ENC : undefined;
  const hashes = {};
  for (const [name, pdf] of [['handwriting-mcp.js', false], ['handwriting-mcp-pdf.js', true]]) {
    const code = build({ pdf, samplesUrl });
    hashes[name] = sha(code);
    fs.writeFileSync(path.join(outDir, name), code);
    fs.writeFileSync(path.join(outDir, name + '.sha256'), `${hashes[name]}  ${name}\n`);
  }
  const zip = buildZip();
  hashes['handwriting-engine.zip'] = sha(zip);
  fs.writeFileSync(path.join(outDir, 'handwriting-engine.zip'), zip);
  fs.writeFileSync(path.join(outDir, 'handwriting-engine.zip.sha256'), `${hashes['handwriting-engine.zip']}  handwriting-engine.zip\n`);
  fs.writeFileSync(path.join(outDir, 'mcp.txt'), instructions(base, hashes, hasSamples));
  return hashes;
}

if (require.main === module) {
  const [, , out, base] = process.argv;
  if (!out) {
    console.error('usage: node scripts/build-site-extras.js <outDir> [site address]');
    process.exit(2);
  }
  try {
    const h = buildExtras(path.resolve(out), base, { sealFrom: process.env.HANDWRITING_FILE, password: process.env.SITE_PASSWORD, allowShort: process.env.ALLOW_SHORT_PASSWORD === '1' });
    console.log('Wrote ' + Object.keys(h).join(', ') + ', mcp.txt' + (fs.existsSync(path.join(out, ENC)) ? ', ' + ENC : ''));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { buildExtras, ENC };
