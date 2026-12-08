'use strict';
// fill_pdf `questions`: the AI says what to write, mcp/questions.js says where, the way the owner places working on a page
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeWord } = require('./synth-writer');
const S = require('../src/style');
const Q = require('../mcp/questions');
const PDFLib = require('../vendor/pdf-lib.min.js');
const { inspect } = require('../mcp/pdfinfo');
const { createServer } = require('../mcp/server');

const SIZE = { w: 612, h: 792 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-questions-'));

/** A letter page with three multiple-choice questions, printed like a homework sheet: number, stem, a row of choices. */
async function sheet() {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.TimesRoman);
  const pg = doc.addPage([612, 792]);
  const line = (s, x, yTop) => pg.drawText(s, { x, y: 792 - yTop - 9, size: 11, font });
  const question = (n, yTop, stem, choices) => {
    line(n + '.', 58, yTop);
    line(stem, 72, yTop);
    choices.forEach((c, i) => line(`(${'ABCDE'[i]}) ${c}`, 72 + i * 97, yTop + 24));
  };
  question(1, 100, 'What is the value of the limit?', ['6', '9', '10', 'nonexistent']);
  question(2, 260, 'A particle moves along the x-axis so that its position at time t is given by x(t). When is it at rest?', ['0', '1', '2', '3', '4']);
  question(3, 460, 'Which is true?', ['red', 'green', 'blue', 'none']);
  const p = path.join(tmp, 'sheet.pdf');
  fs.writeFileSync(p, await doc.save());
  return p;
}

let pages;
test.before(async () => {
  pages = await inspect(fs.readFileSync(await sheet()), { minRule: 36 });
});

test('findQuestion: the number, where the next question starts, and the choice labels in order', () => {
  const q = Q.findQuestion(pages[0], 2, SIZE);
  assert.ok(q && Math.abs(q.x - 58) < 1 && Math.abs(q.y - 260) < 4, JSON.stringify(q && { x: q.x, y: q.y }));
  assert.ok(Math.abs(q.bottom - 460) < 4, 'ends where question 3 starts: ' + q.bottom);
  assert.deepEqual(q.choices.map((c) => c.letter), ['A', 'B', 'C', 'D', 'E']);
  assert.ok(q.choices.every((c, i) => i === 0 || c.rect.x > q.choices[i - 1].rect.x), 'left to right');
  assert.ok(q.choices.every((c) => c.rect.y > q.y + 15 && c.rect.y < q.y + 35), 'on the choice row, not question 1 or 3');
  assert.equal(Q.findQuestion(pages[0], 7, SIZE), null);
  assert.deepEqual(Q.questionNumbers(pages[0], SIZE), [1, 2, 3]);
});

test('placeWork: short working beside the print, right after it; long working under the choices, not at the margin', () => {
  const q = Q.findQuestion(pages[0], 1, SIZE);
  const xh = 8.5;
  const short = Q.estimate('x^2 + 1', xh, 'math');
  const besides = [];
  for (let seed = 1; seed <= 12; seed++) {
    const at = Q.placeWork(q, short, SIZE, { xh, seed, place: 'beside' });
    assert.equal(at.where, 'beside');
    besides.push(at);
    const stemEnd = Math.max(...q.lines.filter((t) => t.y < q.choices[0].rect.y - 2).map((t) => t.x + t.w));
    assert.ok(at.x > stemEnd + 5 && at.x < stemEnd + 30, `seed ${seed}: starts ${(at.x - stemEnd).toFixed(1)} pt after the stem`);
    assert.ok(at.x <= 0.62 * SIZE.w, 'never pushed out to the page edge');
  }
  const long = Q.estimate('a \\\\ b \\\\ c \\\\ d', xh, 'math');
  const xs = [];
  for (let seed = 1; seed <= 20; seed++) {
    const at = Q.placeWork(q, long, SIZE, { xh, seed });
    assert.equal(at.where, 'below', 'four rows do not fit beside the question');
    assert.ok(at.y > Math.max(...q.choices.map((c) => c.rect.y + c.rect.h)) + 6, 'under the choices');
    assert.ok(at.y + at.h <= q.bottom, 'above the next question');
    assert.ok(at.x > q.choices[0].rect.x - 25, 'not hugging the margin');
    xs.push(Math.round(at.x));
  }
  assert.ok(new Set(xs).size >= 5, 'different starts from question to question: ' + xs.join(' '));
  assert.deepEqual(Q.placeWork(q, long, SIZE, { xh, seed: 3 }), Q.placeWork(q, long, SIZE, { xh, seed: 3 }), 'the same seed, the same place');
});

test('a question with no room beside its long stem still gets its working, under the choices', () => {
  const q = Q.findQuestion(pages[0], 2, SIZE);
  const at = Q.placeWork(q, Q.estimate('x^2', 8.5, 'math'), SIZE, { xh: 8.5, seed: 1, place: 'beside' });
  assert.ok(at.where === 'below' || at.y > q.y + 5, 'not over the stem, which runs to the right margin');
});

test('connector: from the working to under a circled letter off to its right, stopping short; none when the letter is left or above', () => {
  const label = { x: 400, y: 200, w: 19, h: 11 };
  const ln = Q.connector({ x: 100, y: 230, w: 80, h: 30 }, label, 5);
  assert.ok(ln, 'drawn');
  assert.ok(ln.x1 > 180 && ln.x1 < 220, 'starts just past the working');
  assert.ok(Math.abs(ln.x2 - (label.x + label.w / 2)) < 10, 'ends under the letter');
  assert.ok(ln.y2 > label.y + label.h + 10, 'stops short of the circle');
  assert.ok(ln.curve > 0, 'sags, as their lines do');
  assert.equal(Q.connector({ x: 300, y: 230, w: 150, h: 30 }, label, 5), null, 'the letter is over the working');
  assert.equal(Q.connector({ x: 450, y: 230, w: 80, h: 30 }, label, 5), null, 'the letter is to the left');
  assert.equal(Q.connector({ x: 100, y: 180, w: 80, h: 20 }, label, 5), null, 'working beside the question');
});

// ---- through fill_pdf ----------------------------------------------------------------------------------

const WORDS = 'the quick brown fox jumps over lazy dog pack my box with five dozen liquor jugs how vexingly daft zebras jump sphinx of black quartz judge vow'.split(' ');
const samples = path.join(tmp, 'my-handwriting.json');
fs.writeFileSync(samples, S.toJSON(WORDS.map((w, i) => writeWord(w, { style: 'print', seed: i + 1 }))));
const server = createServer({ samples, out: path.join(tmp, 'out') });
let nextId = 1;
const call = (name, args) => server({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
const textOf = (res) => res.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

test('fill_pdf questions: circles the choice, places the working, and reports where', async () => {
  const pdf = await sheet();
  const res = await call('fill_pdf', { pdf, questions: [
    { page: 1, number: 1, choice: 'C', work: 'fox \\\\ jugs \\\\ dog \\\\ box' },
    { page: 1, number: 3, choice: '(b)' },
  ] });
  assert.ok(!res.result.isError, textOf(res));
  const t = textOf(res);
  assert.match(t, /question 1 \(1\., page 1\): working under the choices \(answer 1\), circled \(C\)/);
  assert.match(t, /question 2 \(3\., page 1\): circled \(B\)\./);
  const m = t.match(/answer 1 \(page 1\): written at/);
  assert.ok(m, 'the working went through the usual answer path');
  assert.match(t, /circle round the rectangle at x 2\d\d\.\d/, 'the circle is on (C), the third choice');
});

test('fill_pdf questions: a wrong number or letter stops the call and says what is there', async () => {
  const pdf = await sheet();
  const bad = async (q, re) => {
    const r = await call('fill_pdf', { pdf, questions: [q] });
    assert.ok(r.result.isError);
    assert.match(textOf(r), re);
  };
  await bad({ page: 1, number: 9, choice: 'A' }, /no question 9\. on page 1\. The numbers printed at the left of that page are 1, 2, 3/);
  await bad({ page: 1, number: 1, choice: 'E' }, /question 1 has no choice \(E\) printed on page 1; its choices are \(A\) \(B\) \(C\) \(D\)/);
  await bad({ page: 1, number: 1 }, /give the working \(work\), the chosen letter \(choice\), or both/);
});
