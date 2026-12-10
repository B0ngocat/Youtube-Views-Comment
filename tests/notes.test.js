'use strict';
// fill_pdf `notes`: the AI gives the content of a sheet of notes, mcp/notes.js lays it out the way the owner writes notes
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeWord } = require('./synth-writer');
const S = require('../src/style');
const N = require('../mcp/notes');
const { createServer } = require('../mcp/server');

// a fake measure: half an x-height a character, 1.8 up and 0.6 down
const measure = (t) => ({ w: 0.5 * t.length, up: 1.8, down: 0.6 });
const AREA = { x: 40, y: 46, w: 532, h: 706 };
const sheet = (n) => ({
  title: 'Reference sheet: the country',
  sections: Array.from({ length: n }, (_, s) => ({
    heading: `${s + 1}. Section ${s + 1}`,
    items: ['a short key line', { text: 'a fact with a detail', sub: ['the detail under it'], source: 'F1' }, { text: 'the key number 32%', box: s === 0 }, 'another line of notes'],
  })),
  sources: ['F1 a source, short', 'F2 another source'],
});

test('rows: the title, headings, items without bullets, details after an arrow, sources under their own heading', () => {
  const rows = N.rowsOf({ title: 'T', sections: [{ heading: 'H', items: ['- a bullet the AI typed', { text: 'x', sub: ['y'], source: 'F2', box: true }] }], sources: ['F1 s'] });
  assert.deepEqual(rows.map((r) => r.role), ['title', 'heading', 'item', 'item', 'sub', 'heading', 'source']);
  assert.equal(rows[2].text, 'a bullet the AI typed', 'no bullets: they just write the line');
  assert.equal(rows[3].text, 'x (F2)');
  assert.ok(rows[3].box);
  assert.equal(rows[4].text, '→ y');
  assert.ok(rows[4].indent > 0, 'a detail is indented');
  assert.equal(rows[5].text, 'Fuentes');
  assert.ok(rows[0].scale > rows[1].scale && rows[1].scale > rows[2].scale, 'title > heading > item');
});

test('plan: one column at the size asked when it fits; two flowing columns when not; smaller only as a last resort', () => {
  const small = N.plan(sheet(2), AREA, { xh: 8.5, seed: 3, measure });
  assert.ok(small.fits && small.columns === 1 && small.xh === 8.5, JSON.stringify({ c: small.columns, xh: small.xh }));
  const big = N.plan(sheet(5), AREA, { xh: 8.5, seed: 3, measure });
  assert.ok(big.fits && big.columns === 2 && big.xh === 8.5, 'two columns before writing smaller');
  // the first column is used to its bottom before the second starts: no tidy half-empty columns
  const col1 = big.lines.filter((l) => l.x < AREA.x + AREA.w / 2 && l.role !== 'title');
  assert.ok(Math.max(...col1.map((l) => l.y)) > AREA.y + 0.8 * AREA.h, 'the first column runs down the page');
  const huge = N.plan(sheet(9), AREA, { xh: 8.5, seed: 3, measure });
  assert.ok(huge.fits && huge.columns === 2 && huge.xh < 8.5 && huge.xh >= 6, 'crammed smaller: ' + huge.xh);
  assert.equal(N.plan(sheet(40), AREA, { xh: 8.5, seed: 3, measure }).fits, false, 'too much for one sheet says so');
});

test('plan: the title across the top, lines between topics, nothing ruler-aligned, every line inside the area and clear of the next', () => {
  const p = N.plan(sheet(5), AREA, { xh: 8.5, seed: 7, measure });
  const title = p.lines[0];
  assert.equal(title.role, 'title');
  assert.ok(p.lines.slice(1).every((l) => l.y > title.y), 'everything under the title');
  assert.ok(p.marks.length >= 1 && p.marks.every((m) => m.type === 'line'), 'a line drawn between topics now and then');
  const items = p.lines.filter((l) => l.role === 'item' && l.x < AREA.x + AREA.w / 2);
  assert.ok(new Set(items.map((l) => Math.round(l.x))).size >= 3, 'line starts wander: ' + items.map((l) => l.x.toFixed(1)).join(' '));
  for (const l of p.lines) assert.ok(l.y - l.up >= AREA.y - 0.5 && l.y + l.down <= AREA.y + AREA.h + 0.5, 'inside the area: ' + l.text);
  for (let i = 1; i < p.lines.length; i++) {
    const a = p.lines[i - 1];
    const b = p.lines[i];
    if (Math.abs(a.x - b.x) < 100) assert.ok(b.y - b.up >= a.y + a.down - 0.01 || b.y < a.y, `"${b.text}" clear of "${a.text}"`);
  }
  assert.ok(p.lines.some((l) => l.box), 'the boxed key fact is kept');
  assert.deepEqual(N.plan(sheet(5), AREA, { xh: 8.5, seed: 7, measure }), p, 'the same seed, the same sheet');
});

test('plan: a long line wraps inside its column, the rest a little further in; a short tag is squeezed on instead', () => {
  const spec = { sections: [{ heading: 'H', items: ['word '.repeat(40).trim(), 'ten chars! (F2)'] }] };
  const p = N.plan(spec, { x: 40, y: 40, w: 120, h: 700 }, { xh: 8, seed: 1, measure, columns: 1 });
  const parts = p.lines.filter((l) => l.text.startsWith('word'));
  assert.ok(parts.length > 3, 'wrapped');
  assert.ok(parts.every((l) => l.w <= 120 + 1e-6), 'inside the column');
  assert.ok(parts.slice(1).every((l) => l.x > parts[0].x - 0.5 * 8), 'continued lines further in');
  // "ten chars! (F2)" is 7.5 x-heights at this measure = 60 pt: fits; make the column just short of it
  const q = N.plan({ sections: [{ heading: 'H', items: ['ten chars! (F2)'] }] }, { x: 40, y: 40, w: 58, h: 700 }, { xh: 8, seed: 1, measure, columns: 1 });
  assert.ok(q.lines.some((l) => l.text === 'ten chars! (F2)'), 'the tag stays on its line: ' + q.lines.map((l) => l.text).join(' | '));
});

// ---- through fill_pdf ----------------------------------------------------------------------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-notes-'));
const WORDS = 'the quick brown fox jumps over lazy dog pack my box with five dozen liquor jugs how vexingly daft zebras jump sphinx of black quartz judge vow'.split(' ');
const samples = path.join(tmp, 'my-handwriting.json');
fs.writeFileSync(samples, S.toJSON(WORDS.map((w, i) => writeWord(w, { style: 'print', seed: i + 1 }))));
const server = createServer({ samples, out: path.join(tmp, 'out') });
let nextId = 1;
const call = (name, args) => server({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
const textOf = (res) => res.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

test('fill_pdf notes on a blank page: every line written by hand, reported, and no line over another', async () => {
  const notes = { title: 'the quick fox', sections: [{ heading: 'the lazy dog', items: ['pack my box', { text: 'five dozen jugs', sub: ['vow'], box: true }, 'black quartz'] }, { heading: 'sphinx', items: ['judge my vow', 'how daft'] }], sources: ['the box', 'the jugs'], sources_heading: 'the zebras' };
  const res = await call('fill_pdf', { pdf: 'blank', out: path.join(tmp, 'n.pdf'), notes });
  assert.ok(!res.result.isError, textOf(res));
  const t = textOf(res);
  assert.match(t, /notes \(page 1\): 12 written lines at [\d.]+ pt letters in one column/);
  assert.match(t, /1 boxed/);
  assert.doesNotMatch(t, /overlap by|DOES NOT FIT/, t);
  assert.ok(fs.statSync(path.join(tmp, 'n.pdf')).size > 1000);
});

test('fill_pdf notes: no sections, or too much for a page, stops with what to do', async () => {
  const bad = async (notes, re) => {
    const r = await call('fill_pdf', { pdf: 'blank', out: path.join(tmp, 'b.pdf'), notes });
    assert.ok(r.result.isError);
    assert.match(textOf(r), re);
  };
  await bad({ title: 'the fox' }, /give sections/);
  await bad({ sections: Array.from({ length: 30 }, () => ({ heading: 'the lazy dog', items: Array(8).fill('pack my box with five dozen jugs') })) }, /do not fit on page 1 even at [\d.]+ pt letters in two columns/);
});

test('climb scales how much a hand-written line rises (notes lines climb a quarter); 1 is the same writing as without it', () => {
  const Y = require('../src/synth');
  const style = S.buildStyle(WORDS.slice(0, 12).map((w, i) => writeWord(w, { style: 'print', seed: i + 1 })));
  const text = 'the quick brown fox jumps over the lazy dog';
  const lay = (climb) => Y.layout(style, text, { xh: 30, width: 4000, hand: true, seed: 4, climb });
  assert.deepEqual(lay(1).strokes, lay(undefined).strokes, 'byte for byte the same at 1');
  const rise = (l) => {
    const pts = l.strokes.flatMap((s) => s.pts);
    const x0 = Math.min(...pts.map((p) => p.x));
    const x1 = Math.max(...pts.map((p) => p.x));
    const low = (a, b) => Math.max(...pts.filter((p) => p.x >= a && p.x <= b).map((p) => p.y)); // y is down: the lowest ink
    return low(x0, x0 + 60) - low(x1 - 60, x1);
  };
  assert.ok(rise(lay(0.25)) < rise(lay(1)) - 5, `less climb: ${rise(lay(0.25)).toFixed(1)} against ${rise(lay(1)).toFixed(1)} px`);
});

test('a section tag is written before its heading and circled, small and round; notes can run front and back', async () => {
  const rows = N.rowsOf({ sections: [{ tag: '2', heading: 'Industrias', items: ['x'] }] });
  assert.equal(rows[0].text, '2  Industrias');
  assert.equal(rows[0].tag, '2');
  const p = N.plan({ sections: [{ tag: '2', heading: 'Industrias', items: ['x'] }] }, AREA, { xh: 8.5, seed: 1, measure });
  assert.ok(Math.abs(p.lines[0].ring - 0.5 * 8.5 * 1.12) < 1e-6, 'the circle is as wide as the tag was measured');
  assert.ok(!p.lines[0].underline, 'a circled heading is not also underlined');
  // the tight circle: nearly round and close round its target, not the tall loop round an answer choice
  const M = require('../src/marks');
  for (let seed = 0; seed < 10; seed++) {
    const b = M.bounds(M.draw({ type: 'circle', tight: true, x: 100, y: 100, w: 6, h: 12 }, { seed, xh: 8 }).strokes);
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    assert.ok(h < 22 && w < 22 && w / h > 0.7 && w / h < 1.45, `seed ${seed}: ${w.toFixed(1)} x ${h.toFixed(1)}`);
  }
  const notes = [
    { page: 1, sections: [{ tag: 'a', heading: 'the lazy dog', items: ['pack my box'] }] }, // (the test writer has no digits)
    { page: 2, sections: [{ tag: 'b', heading: 'sphinx', items: ['judge my vow'] }] },
  ];
  const res = await call('fill_pdf', { pdf: 'blank', out: path.join(tmp, 'two.pdf'), notes });
  assert.ok(!res.result.isError, textOf(res));
  const t = textOf(res);
  assert.match(t, /notes \(page 1\): 2 written lines/);
  assert.match(t, /notes \(page 2\): 2 written lines/);
  assert.match(t, /1 numbers? circled/);
  assert.doesNotMatch(t, /runs through the writing|DOES NOT FIT/, 'the circles are meant to be on their headings: no warnings');
  const PDFLib = require('../vendor/pdf-lib.min.js');
  assert.equal((await PDFLib.PDFDocument.load(fs.readFileSync(path.join(tmp, 'two.pdf')))).getPageCount(), 2, 'blank made two pages');
});

test('a line drawn between topics sits halfway between the line above and the heading, through neither', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const p = N.plan(sheet(4), AREA, { xh: 8.5, seed, measure });
    for (const m of p.marks) {
      const above = p.lines.filter((l) => l.y < m.y1 && Math.abs(l.x - m.x1) < 60).pop();
      const below = p.lines.find((l) => l.y > m.y1 && Math.abs(l.x - m.x1) < 60);
      if (!above || !below) continue;
      assert.ok(m.y1 > above.y + above.down - 0.01 && m.y1 < below.y - below.up + 0.01, `seed ${seed}: the line at ${m.y1.toFixed(1)} clears both`);
    }
  }
});
