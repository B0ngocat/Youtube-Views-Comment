'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeWord } = require('./synth-writer');
const S = require('../src/style');
const Sheet = require('../src/sheet');
const PDFLib = require('../vendor/pdf-lib.min.js');

const WORDS = 'the quick brown fox jumps over lazy dog pack my box with five dozen liquor jugs how vexingly daft zebras jump sphinx of black quartz judge vow'.split(' ');
const style = S.buildStyle(WORDS.map((w, i) => writeWord(w, { style: 'print', seed: i + 1 })));
const look = { messiness: 0.3, variation: 0.4, neatness: 0.5 };

// where the ink ends up on the page, in points from the top-left, for a box at (box.x, box.y)
function pageInk(box, placed) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of placed.layout.strokes) for (const p of s.pts) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const ox = box.x - placed.dx * placed.K;
  const oy = box.y - placed.dy * placed.K;
  return { minX: ox + minX * placed.K, maxX: ox + maxX * placed.K, minY: oy + minY * placed.K, maxY: oy + maxY * placed.K };
}

test('a short answer keeps the default size and stays in its box', () => {
  const box = { page: 0, x: 90, y: 200, w: 300, h: 60, text: 'the quick fox', kind: 'text', seed: 3 };
  const p = Sheet.layoutBox(style, box, look);
  assert.equal(p.xhPt, Sheet.DEFAULT_XH_PT);
  assert.ok(!p.overflow);
  const ink = pageInk(box, p);
  assert.ok(ink.minX >= box.x - 1 && ink.maxX <= box.x + box.w + 1, 'inside left and right');
  assert.ok(ink.minY >= box.y - 1 && ink.maxY <= box.y + box.h + 1, 'inside top and bottom');
});

test('an answer too long for its box is written smaller until it fits', () => {
  const text = 'the quick brown fox jumps over the lazy dog and the five dozen liquor jugs';
  const box = { page: 0, x: 50, y: 100, w: 200, h: 42, text, kind: 'text', seed: 2 };
  const p = Sheet.layoutBox(style, box, look);
  assert.ok(p.xhPt < Sheet.DEFAULT_XH_PT, 'shrunk');
  assert.ok(p.xhPt >= Sheet.MIN_XH_PT);
  assert.ok(!p.overflow, 'fits after shrinking');
  const ink = pageInk(box, p);
  assert.ok(ink.maxY <= box.y + box.h + 1);
});

test('with auto size off the size is kept and the overflow is reported', () => {
  const text = 'the quick brown fox jumps over the lazy dog and the five dozen liquor jugs';
  const box = { page: 0, x: 50, y: 100, w: 200, h: 20, text, kind: 'text', seed: 2, auto: false };
  const p = Sheet.layoutBox(style, box, look);
  assert.equal(p.xhPt, Sheet.DEFAULT_XH_PT);
  assert.ok(p.overflow);
});

test('math boxes are laid out by the math engine', () => {
  const box = { page: 0, x: 90, y: 200, w: 300, h: 60, text: String.raw`\frac{a}{b} = x^2`, kind: 'math', seed: 1 };
  const p = Sheet.layoutBox(style, box, look);
  assert.ok(p.layout.strokes.length > 0);
  assert.ok(!p.overflow);
});

test('the same box and seed always give the same ink', () => {
  const box = { page: 0, x: 90, y: 200, w: 300, h: 60, text: 'quick fox', kind: 'text', seed: 7 };
  const a = Sheet.inkPath(Sheet.layoutBox(style, box, look), {});
  const b = Sheet.inkPath(Sheet.layoutBox(style, box, look), {});
  assert.equal(a, b);
  const c = Sheet.inkPath(Sheet.layoutBox(style, Object.assign({}, box, { seed: 8 }), look), {});
  assert.notEqual(a, c, 'another seed is another take');
});

test('hexToRgb reads colours and falls back to the Notability blue', () => {
  assert.deepEqual(Sheet.hexToRgb('#ff0000'), [1, 0, 0]);
  const [r, g, b] = Sheet.hexToRgb('nonsense');
  assert.ok(Math.abs(r - 0x17 / 255) < 1e-9 && Math.abs(g - 0x49 / 255) < 1e-9 && Math.abs(b - 0xb3 / 255) < 1e-9);
});

async function blankPdf(opts) {
  const doc = await PDFLib.PDFDocument.create();
  const page = doc.addPage([612, 792]);
  if (opts && opts.cropBox) page.setCropBox(...opts.cropBox);
  if (opts && opts.rotate) page.setRotation(PDFLib.degrees(opts.rotate));
  doc.addPage([612, 792]);
  return doc.save();
}

test('writing ink into a PDF keeps the pages and adds drawing to the right one', async () => {
  const bytes = await blankPdf();
  const box = { page: 1, x: 90, y: 200, w: 300, h: 60, text: 'quick fox', kind: 'text', seed: 3 };
  const placed = Sheet.layoutBox(style, box, look);
  const out = await Sheet.writeInk(PDFLib, bytes, [{ box, placed }], { ink: '#1749b3' });
  const doc = await PDFLib.PDFDocument.load(out);
  assert.equal(doc.getPageCount(), 2);
  assert.equal((doc.getPage(0).node.normalizedEntries().Contents || { size: () => 0 }).size(), 0, 'page 1 is left alone');
  const parts = doc.getPage(1).node.normalizedEntries().Contents;
  assert.ok(parts && parts.size() > 0, 'page 2 has drawing');
});

test('a page that has a crop box is placed from the crop box corner', async () => {
  const bytes = await blankPdf({ cropBox: [20, 30, 500, 700] });
  const box = { page: 0, x: 10, y: 10, w: 200, h: 40, text: 'fox', kind: 'text', seed: 1 };
  const placed = Sheet.layoutBox(style, box, look);
  const out = await Sheet.writeInk(PDFLib, bytes, [{ box, placed }], { ink: '#000000' });
  assert.ok(out.length > bytes.length);
});

test('a rotated page is refused instead of putting the ink in the wrong place', async () => {
  const bytes = await blankPdf({ rotate: 90 });
  const box = { page: 0, x: 10, y: 10, w: 200, h: 40, text: 'fox', kind: 'text', seed: 1 };
  const placed = Sheet.layoutBox(style, box, look);
  await assert.rejects(Sheet.writeInk(PDFLib, bytes, [{ box, placed }], { ink: '#000000' }), /rotated/);
});

test('a picture becomes a one page PDF with the same shape', async () => {
  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const out = await Sheet.pdfFromImage(PDFLib, png, 'image/png', 1200, 1600);
  const doc = await PDFLib.PDFDocument.load(out);
  assert.equal(doc.getPageCount(), 1);
  const { width, height } = doc.getPage(0).getSize();
  assert.equal(width, 612);
  assert.equal(height, 816);
});

test('in a box about one line tall the writing sits on the bottom edge, in a tall box it starts at the top', () => {
  const line = { page: 0, x: 90, y: 200, w: 300, h: 30, text: 'the quick fox', kind: 'text', seed: 3 };
  const p = Sheet.layoutBox(style, line, look);
  const base = line.y + (p.layout.baselines[0] - p.dy) * p.K;
  assert.ok(Math.abs(base - (line.y + line.h - 0.45 * p.xhPt)) < 0.5, 'baseline near the bottom: ' + base);
  assert.ok(!p.overflow);
  const tall = Object.assign({}, line, { h: 120 });
  const t = Sheet.layoutBox(style, tall, look);
  const baseTall = tall.y + (t.layout.baselines[0] - t.dy) * t.K;
  assert.ok(baseTall < tall.y + 3 * t.xhPt, 'baseline in the first lines: ' + baseTall);
});

test('wrapped lines in an answer box are 3 x-heights apart, so descenders do not run into the line below', () => {
  const placed = Sheet.layoutBox(style, { page: 0, x: 0, y: 0, w: 140, h: 200, text: 'the quick brown fox jumps over the lazy dog with five dozen liquor jugs', kind: 'text', xhPt: 9.5, seed: 1 }, look);
  const b = placed.layout.baselines;
  assert.ok(b.length >= 3, 'it wrapped');
  for (let i = 1; i < b.length; i++) assert.ok(Math.abs(b[i] - b[i - 1] - 3 * Sheet.ENGINE_XH) < 1e-6, 'line ' + i + ': ' + (b[i] - b[i - 1]) / Sheet.ENGINE_XH);
});

test('answers that share look.memory do not paste the same recorded word again; without it each starts afresh', () => {
  // three recordings of "the", and whole-word reuse always on, so which recording each answer pastes is the question
  const st = S.buildStyle(WORDS.concat(['the', 'the']).map((w, i) => writeWord(w, { style: 'print', seed: i + 1 })));
  const box = (text, seed) => ({ page: 0, x: 0, y: 0, w: 300, h: 60, text, kind: 'text', xhPt: 9.5, seed });
  const theIds = (placed) => placed.layout.words.find((w) => w && w.text === 'the').ids.join(',');
  const pair = (mem, seed) => {
    const lk = Object.assign({}, look, { wordReuse: 1 }, mem ? { memory: { usage: new Map(), wordUse: new Map() } } : {});
    return [theIds(Sheet.layoutBox(st, box('the dog', seed), lk)), theIds(Sheet.layoutBox(st, box('so the fox', seed + 50), lk))];
  };
  let sameAlone = 0;
  for (let seed = 1; seed <= 8; seed++) {
    const [a, b] = pair(true, seed);
    assert.notEqual(a, b, `seed ${seed}: the second answer pastes another recording of "the"`);
    assert.deepEqual(pair(true, seed), [a, b], 'the same page twice is the same');
    const [c, d] = pair(false, seed);
    if (c === d) sameAlone++;
  }
  assert.ok(sameAlone > 0, 'without memory some pages paste the same "the" twice (what this fixes)');
});

test('box.angle writes the answer at a slant (rising to the right for a positive angle), inside its box', () => {
  const box = (angle) => ({ page: 0, x: 0, y: 0, w: 400, h: 200, text: 'the quick brown fox jumps', kind: 'text', xhPt: 9.5, seed: 3, angle });
  const flat = Sheet.layoutBox(style, box(0), Object.assign({ bounce: 0 }, look));
  const up = Sheet.layoutBox(style, box(15), Object.assign({ bounce: 0 }, look));
  const slope = (placed) => {
    const pts = placed.layout.strokes.flatMap((s) => s.pts);
    const xs = pts.map((p) => p.x);
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs);
    const third = (x1 - x0) / 3;
    const mean = (f) => {
      const ys = pts.filter(f).map((p) => p.y);
      return ys.reduce((a, b) => a + b, 0) / ys.length;
    };
    return (mean((p) => p.x > x1 - third) - mean((p) => p.x < x0 + third)) / (x1 - x0 - third);
  };
  assert.ok(Math.abs(slope(flat)) < 0.05, 'flat: ' + slope(flat).toFixed(3));
  assert.ok(Math.abs(slope(up) + Math.tan((15 * Math.PI) / 180)) < 0.08, 'rises about 15 degrees (y is down): ' + slope(up).toFixed(3));
  assert.ok(!up.tooWide && !up.tooTall, 'the box holds the turned writing');
});
