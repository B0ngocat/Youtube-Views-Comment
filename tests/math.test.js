'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeWord } = require('./synth-writer');
const S = require('../src/style');
const M = require('../src/math');

const WORDS = 'the quick brown fox jumps over lazy dog pack my box with five dozen liquor jugs how vexingly daft zebras jump sphinx of black quartz judge vow'.split(' ');
const style = S.buildStyle(WORDS.map((w, i) => writeWord(w, { style: 'print', seed: i + 1 })));

const inkBox = (strokes) => {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of strokes) for (const p of s.pts) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  return { minX, maxX, minY, maxY, h: maxY - minY, w: maxX - minX };
};
const lay = (t, o) => M.layout(style, t, Object.assign({ xh: 34, width: 900, seed: 2 }, o));

test('input is read into scripts, fractions, roots and big operators', () => {
  const [l] = M.parse(String.raw`x^2 + \frac{a}{b} \sqrt{y} \int_0^1 f`);
  assert.equal(l[0].t, 'run');
  assert.equal(l[0].sup[0].s, '2');
  assert.ok(l.some((n) => n.t === 'frac' && n.a[0].s === 'a' && n.b[0].s === 'b'));
  assert.ok(l.some((n) => n.t === 'sqrt'));
  const big = l.find((n) => n.t === 'big');
  assert.equal(big.c, '∫');
  assert.equal(big.sub[0].s, '0', 'lower limit');
  assert.equal(big.sup[0].s, '1', 'upper limit is not swallowed by the lower one');
});

test('ASCII shorthand becomes the real symbols', () => {
  const [l] = M.parse('x -> 0, a <= b, c >= d, e != f');
  const syms = l.filter((n) => n.t === 'sym').map((n) => n.c);
  for (const c of ['→', '≤', '≥', '≠']) assert.ok(syms.includes(c), c);
});

test('an exponent is smaller than its base and sits higher', () => {
  const one = lay('b');
  const two = lay('b^b');
  const topAbove = (l) => l.baselines[0] - inkBox(l.strokes).minY; // how far the ink reaches above the baseline
  assert.ok(topAbove(two) > topAbove(one) + 10, 'the exponent reaches above the base');
  assert.ok(inkBox(two.strokes).w > inkBox(one.strokes).w * 1.4);
});

test('a fraction stacks the numerator over the denominator with a bar between', () => {
  const l = lay(String.raw`\frac{b+b}{b+b}`);
  const single = inkBox(lay('b').strokes);
  const all = inkBox(l.strokes);
  assert.ok(all.h > single.h * 1.6, 'two letters tall plus the bar');
  const bar = l.strokes.find((s) => inkBox([s]).w > 0.8 * all.w && inkBox([s]).h < 6);
  assert.ok(bar, 'a long, nearly flat bar stroke');
});

test('brackets stretch to cover what is inside them', () => {
  const small = inkBox(lay('(b)').strokes);
  const tall = inkBox(lay(String.raw`(\frac{b+b}{b+b})`).strokes);
  assert.ok(tall.h > small.h * 1.4, 'bracket around a fraction is taller than around a letter');
});

test('symbols that were never written are drawn rather than dropped, and nothing is NaN', () => {
  const l = lay(String.raw`a \le b \to c \pm d \sqrt{a} \sum_{i=j}^{n} \int_a^b`);
  assert.deepEqual(l.missing, [], 'nothing missing: every stand-in exists');
  for (const s of l.strokes) for (const p of s.pts) assert.ok(isFinite(p.x) && isFinite(p.y) && isFinite(p.w));
  assert.ok(l.strokes.length > 10);
});

test('characters with no sample and no drawing are reported', () => {
  const l = lay(String.raw`a \theta b`);
  assert.ok(l.missing.includes('θ'));
});

test('a new line starts a new row and the same seed gives the same page', () => {
  const a = lay('b\nb', { seed: 5 });
  assert.equal(a.baselines.length, 2);
  assert.ok(a.baselines[1] > a.baselines[0]);
  const sig = (l) => l.strokes.map((s) => s.pts.length + ':' + s.pts[0].x.toFixed(2)).join(',');
  assert.equal(sig(lay('b^b', { seed: 9 })), sig(lay('b^b', { seed: 9 })));
});

test('without a written "=" a drawn one is used', () => {
  const l = lay('b = b');
  assert.deepEqual(l.missing, []);
  assert.ok(l.strokes.length >= 3, 'two letters plus the strokes of the sign');
});

test('\\text{} writes its words as plain text, not the word "text"', () => {
  const [l] = M.parse(String.raw`y\text{-int} = 3`);
  assert.deepEqual(l.map((n) => n.t), ['run', 'text', 'sym', 'run']);
  assert.equal(l[1].s, '-int');
  const [m] = M.parse(String.raw`\text{ so the } x`);
  assert.equal(m[0].s, ' so the ');
  const withText = lay(String.raw`y\text{-int}`);
  assert.deepEqual(withText.missing.filter((c) => c !== '-'), [], 'nothing outside the samples');
  assert.ok(lay(String.raw`y\text{-int}`).strokes.length < lay('ytext-int').strokes.length, 'the letters t-e-x-t are not written');
  assert.ok(inkBox(lay(String.raw`\text{the fox}`).strokes).w > inkBox(lay('the').strokes).w, 'two words');
  const wd = (t) => inkBox(lay(t).strokes).w;
  assert.ok(wd(String.raw`a\text{ the }b`) > wd(String.raw`a\text{the}b`) + 0.5 * 34, 'spaces inside the braces are spaces');
  assert.ok(lay(String.raw`\mathrm{box} + \textbf{fox}`).strokes.length > 0, 'the other text commands work too');
});

test('a backslash and a space is a space that stays, and so are \\, \; \\quad', () => {
  const w = (t) => inkBox(lay(t).strokes).w;
  const tight = w('so{x}');
  assert.ok(w(String.raw`so\ x`) > tight + 0.3 * 34, 'wider than a plain space, which TeX ignores: ' + w(String.raw`so\ x`) + ' vs ' + tight);
  assert.ok(w(String.raw`so\quad x`) > w(String.raw`so\ x`) + 0.3 * 34);
  assert.ok(w(String.raw`so\, x`) > tight);
  const syms = M.parse(String.raw`100\%`)[0].filter((n) => n.t === 'sym').map((n) => n.c);
  assert.deepEqual(syms, ['%'], 'an escaped percent sign is a percent sign, not a space');
});

test('sqrt, cbrt and cubert typed as words become roots', () => {
  const root = (src) => M.parse(src)[0].find((n) => n.t === 'sqrt');
  assert.deepEqual(root('sqrt(x + 1)').a.map((n) => n.t), ['run', 'sym', 'run']);
  assert.equal(root('sqrt{x}').a[0].s, 'x');
  assert.equal(root('sqrt x').a[0].s, 'x');
  assert.equal(root('sqrt25').a[0].s, '25');
  assert.equal(root('√(x)').a[0].s, 'x');
  assert.equal(root('cubert(8)').idx[0].s, '3');
  assert.equal(root('cbrt{8}').idx[0].s, '3');
  assert.equal(root(String.raw`\sqrt[4]{x}`).idx[0].s, '4', 'the index of an n-th root');
  assert.equal(root(String.raw`\sqrt{x}`).idx, null);
  assert.equal(root('sqrt(x) + 1').a.length, 1, 'only what is in the brackets is under the root');
  // the test handwriting has no digits, so use a letter for the index
  const plain = inkBox(lay(String.raw`\sqrt{o}`).strokes).w;
  assert.ok(inkBox(lay(String.raw`\sqrt[n]{o}`).strokes).w > plain + 3, 'the little n takes room at the hook');
  assert.ok(!lay('sqrt(x)').missing.length);
  assert.equal(lay('sqrt(x)').strokes.length, lay(String.raw`\sqrt{x}`).strokes.length, 'same picture as the TeX form');
});

test('math mode writes a word the writer recorded (dy, dx, 12) from their own strokes when asked to', () => {
  const words = WORDS.concat(['dy', 'dx', 'dy', 'dx', 'dy', 'dx']);
  const own = S.buildStyle(words.map((w, i) => writeWord(w, { style: 'print', seed: i + 1 })));
  assert.ok(own.wholeWords.has('dy') && own.wholeWords.has('dx'));
  const at = (t, wordReuse) => JSON.stringify(M.layout(own, t, { xh: 34, width: 700, seed: 3, messiness: 0, variation: 0, wordReuse }).strokes);
  for (const t of ['dy', String.raw`\frac{dy}{dx}`]) {
    assert.notEqual(at(t, 1), at(t, 0), t + ': the recorded word is used');
    assert.equal(at(t, undefined), at(t, 0), t + ': without the setting nothing changes');
  }
  assert.equal(at('xz', 1), at('xz', 0), 'a word the writer did not record is built as before');
});

// ---- the AI's homework next to the user's own (Nov 30) ---------------------------------------------------------------

test('a typed space between words is kept (TeX drops it, a hand does not); round = and + the spacing is the usual one', () => {
  const w = (t) => inkBox(lay(t).strokes).w;
  assert.ok(w('discont at x') > w('discontatx') + 1.2 * 34, 'two word gaps: ' + w('discont at x') + ' vs ' + w('discontatx'));
  assert.equal(w('x = 2'), w('x=2'), 'spaces round = change nothing');
  assert.equal(w('2x + 1'), w('2x+1'), 'spaces round + change nothing');
  assert.equal(w('(x - 1)'), w('(x-1)'));
  assert.ok(w('f(y) = 0, f(x) = 2') > w('f(y)=0,f(x)=2') + 0.25 * 34, 'a space after a comma is kept, so the comma does not read as part of the 0');
  assert.ok(w('\\text{disc ont at} x') > w('\\text{discontat} x') + 1.2 * 34, 'words inside \\text get word gaps');
});

test('a/b typed on one line is stacked the way the writer does it: dy/dx, x/2, (x+1)/(x-1), but not in an exponent', () => {
  const kinds = (t) => M.parse(t)[0].map((n) => n.t);
  assert.deepEqual(kinds('x/2 = 1/x'), ['frac', 'sym', 'frac']);
  const d = M.parse('dy/dx')[0][0];
  assert.equal(d.t, 'frac');
  assert.deepEqual([d.a[0].s, d.b[0].s], ['dy', 'dx']);
  const q = M.parse('(x+1)/(x-1)')[0];
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].a.map((n) => n.t), ['run', 'sym', 'run'], 'the brackets round a whole side are dropped');
  assert.deepEqual(M.parse('f(x)/2')[0][0].a.map((n) => n.s || n.c), ['f', '(', 'x', ')'], 'f(x) keeps its brackets');
  assert.deepEqual(kinds('-4/e^2'), ['sym', 'frac']);
  assert.deepEqual(kinds('1/2(x+1)'), ['frac', 'sym', 'run', 'sym', 'run', 'sym'], '1/2(x+1) is a half of (x+1)');
  assert.deepEqual(kinds('1/(2\\sqrt{x-3})'), ['frac']);
  assert.equal(M.parse('x^{-1/3}')[0][0].sup.some((n) => n.t === 'sym' && n.c === '/'), true, 'an exponent keeps its slash');
  assert.deepEqual(kinds('a\\slash b'), ['run', 'sym', 'run'], '\\slash is a slash that stays');
  assert.ok(inkBox(lay('x/n', { slash: 'inline' }).strokes).w > inkBox(lay('x/n').strokes).w + 0.8 * 34, 'slash: inline keeps it on the line (x, slash and n side by side)');
});

test('an exponent sits above the letter, not against its shoulder', () => {
  const base = M.inline(style, 'x', { seed: 3 });
  const both = M.inline(style, 'x^n', { seed: 3 });
  const sup = both.strokes.filter((st) => Math.min(...st.pts.map((p) => p.x)) > base.w);
  assert.ok(sup.length, 'the n is drawn to the right of the x');
  const foot = Math.min(...sup.flatMap((st) => st.pts.map((p) => p.y)));
  assert.ok(foot > 0.75, 'the foot of the n is at ' + foot.toFixed(2) + ' x-heights (was about 0.6, against the top of the x)');
  const left = Math.min(...sup.flatMap((st) => st.pts.map((p) => p.x)));
  assert.ok(left > base.w + 0.08, 'and clear of it to the right');
});

test('a bracket the writer drew tall on the pad is brought to about 1.2 digits, and still grows round something tall', () => {
  const words = WORDS.concat(['(', ')', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '12', '345', '(x)']);
  // brackets written 1.6 times as tall as the fake writer's usual ones (round the middle of the x-height), as the user's were
  const taller = (r) => Object.assign({}, r, { strokes: r.strokes.map((st) => st.map(([x, y, t, pr]) => [x, r.baseline - r.xh / 2 + (y - (r.baseline - r.xh / 2)) * 1.6, t, pr])) });
  const st = S.buildStyle(words.map((w, i) => (/^[()]$/.test(w) ? taller : (r) => r)(writeWord(w, { style: 'print', seed: 300 + i }))));
  assert.ok(st.byChar.has('('), 'the writer has brackets');
  const digits = M.inline(st, '7', { seed: 1 });
  const paren = M.inline(st, '(x)', { seed: 1 });
  assert.ok(paren.up + paren.down < 1.35 * (digits.up + digits.down) + 0.05, `brackets ${(paren.up + paren.down).toFixed(2)} high against a digit of ${(digits.up + digits.down).toFixed(2)}`);
  const tall = M.inline(st, '(\\frac{x+1}{x+1})', { seed: 1 });
  assert.ok(tall.up + tall.down > paren.up + paren.down + 0.8, 'round a fraction they still stretch');
});

test('a comma keeps clear of the digit or letter before it, and a space after it is kept', () => {
  const x = M.inline(style, 'x', { seed: 4 });
  const xc = M.inline(style, 'x,', { seed: 4 });
  const comma = xc.strokes.slice(x.strokes.length);
  assert.ok(comma.length, 'the comma is drawn');
  const left = Math.min(...comma.flatMap((st) => st.pts.map((p) => p.x)));
  assert.ok(left > x.w + 0.09, `the comma starts ${(left - x.w).toFixed(2)} x-heights after the x`);
});

test('a small fraction (1/2, x/n, 1/x^2) is written small, as the owner writes it; one with more in it is near full size', () => {
  const h = (t) => inkBox(lay(t).strokes).h;
  const one = h('b');
  assert.ok(h('b/b') < 1.75 * one, `b/b is ${(h('b/b') / one).toFixed(2)} letters tall`);
  assert.ok(h('(b+b)/(b+b)') > 1.75 * one, `(b+b)/(b+b) is ${(h('(b+b)/(b+b)') / one).toFixed(2)}`);
});

test('an exponent is about 0.6 of the writing it sits on', () => {
  const base = M.inline(style, 'x', { seed: 3 });
  const both = M.inline(style, 'x^x', { seed: 3 });
  const sup = both.strokes.filter((st) => Math.min(...st.pts.map((p) => p.x)) > base.w);
  const ys = sup.flatMap((st) => st.pts.map((p) => p.y));
  const hb = Math.max(...base.strokes.flatMap((st) => st.pts.map((p) => p.y))) - Math.min(...base.strokes.flatMap((st) => st.pts.map((p) => p.y)));
  const r = (Math.max(...ys) - Math.min(...ys)) / hb;
  assert.ok(r > 0.45 && r < 0.68, 'the exponent x is ' + r.toFixed(2) + ' of the x under it');
});

test('\\\\> puts the next piece beside the row above (side working), and under it when there is no room', () => {
  const t = 'x = 0 \\\\> y = n \\\\ z = n';
  const wide = lay(t, { width: 900 });
  assert.equal(wide.baselines.length, 2, 'two rows: the piece after \\\\> shares the first');
  const xs = (l) => l.strokes.map((st) => Math.min(...st.pts.map((p) => p.x)));
  const plain = lay('x = 0 \\\\ y = n \\\\ z = n', { width: 900 });
  assert.equal(plain.baselines.length, 3);
  assert.ok(Math.max(...xs(wide)) > Math.max(...xs(plain)) + 2 * 34, 'it is written to the right');
  const narrow = lay(t, { width: 6 * 34 + 2 * 34 * 1.2 });
  assert.equal(narrow.baselines.length, 3, 'no room beside: it goes under, as a hand would');
  assert.deepEqual(M.parse('a \\\\> b').length, 2);
});

test('a union the writer never wrote is their own capital U (as written on paper), not a clean drawn one; without a U it is drawn', () => {
  const withU = S.buildStyle(WORDS.concat(['U', 'U', 'Up']).map((w, i) => writeWord(w, { style: 'print', seed: 500 + i })));
  assert.ok(withU.byChar.has('U') && !withU.byChar.has('∪'));
  const l = M.layout(withU, 'a \\cup b', { xh: 34, width: 900, seed: 2 });
  assert.deepEqual(l.standIns, [], 'nothing drawn for them');
  assert.ok(l.strokes.length >= 3);
  assert.deepEqual(lay('a \\cup b').standIns, ['∪'], 'a writer with no U still gets the drawn one');
});
