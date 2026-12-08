'use strict';
/*
 * Answering a printed question the way the owner does, so the AI only says WHAT to write (fill_pdf `questions`). Pure: it works
 * on the data pdfinfo.inspect() returns, like placing.js, so the build without PDF support can carry it. Positions are points
 * from the page's top-left corner, y down.
 *
 * Measured on the owner's Derivatives #3 (nine multiple-choice questions, their best reference):
 *   - the letter they chose is circled every time (a tall loop round the label);
 *   - short working (one or two rows, a fraction) goes BESIDE the question, in the white space right of the stem or of a short
 *     choice line, 10 to 25 pt after the print (questions 2 and 9);
 *   - longer working goes in the blank space UNDER the choices, 8 to 25 pt below them, starting under one of the first three
 *     choices (questions 3, 4, 5, 6, 7, 8), never in a neat column at the left margin;
 *   - when the circled letter is then off to the right of the working, a long line sweeps from the end of the working towards it
 *     and stops short, under the circle (questions 3, 5 and 8, every time); when it is above or to the left, no line (4, 6, 7);
 *   - a sign chart goes under the choices with the working beside it (question 4).
 */
const Anchors = require('./anchors');

const MARGIN = 40; // pt kept clear at the page's edges
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

/** Small deterministic stream from a seed (mulberry32), so the same page always gives the same placing. */
function rngOf(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Where question `number` is on a page: {x, y (top of its number), bottom (where the next question starts, or the page's bottom
 * margin), lines (the printed lines of the question, in reading order), choices: [{letter, rect}]}, or null.
 * The number is a printed item "4." (or "4)") in the left quarter of the page.
 */
function findQuestion(pg, number, size) {
  if (!pg) return null;
  const isNum = (s, n) => new RegExp('^\\s*' + n + '\\s*[.)]\\s*$').test(s) || new RegExp('^\\s*' + n + '[.)]\\s').test(s);
  const items = pg.items || [];
  const start = items.filter((it) => isNum(it.str, number) && it.x < size.w * 0.25).sort((a, b) => a.y - b.y)[0];
  if (!start) return null;
  let bottom = size.h - MARGIN;
  for (const it of items) {
    const m = /^\s*(\d+)\s*[.)]/.exec(it.str);
    if (m && Number(m[1]) > number && Math.abs(it.x - start.x) < 15 && it.y > start.y + 2 && it.y < bottom) bottom = it.y;
  }
  const lines = (pg.text || []).filter((t) => t.y + t.h > start.y - 1 && t.y < bottom - 1).sort((a, b) => a.y - b.y || a.x - b.x);
  const choices = [];
  for (const letter of LETTERS) {
    const label = `(${letter})`;
    const n = Anchors.countText([pg], { page: pg.page, text: label });
    for (let k = 1; k <= n; k++) {
      const hit = Anchors.findText([pg], { page: pg.page, text: label, nth: k });
      if (hit && hit.rect && hit.rect.y >= start.y - 2 && hit.rect.y < bottom - 1) {
        choices.push({ letter, rect: hit.rect });
        break;
      }
    }
  }
  return { x: start.x, y: start.y, bottom, lines, choices };
}

/** The numbers of the questions printed on a page, for the error when one is not found. */
function questionNumbers(pg, size) {
  const out = [];
  for (const it of (pg && pg.items) || []) {
    const m = /^\s*(\d+)\s*[.)]/.exec(it.str);
    if (m && it.x < size.w * 0.25) out.push(Number(m[1]));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * About how big the working will be when written at xh points: rows of math split on \\, each about 0.62 xh a character.
 * side: the rows written one after the other on one line (as beside a question, with \\>), not stacked.
 */
function estimate(text, xh, kind, side) {
  const rows = String(text)
    .split(/\\\\>?/)
    .map((r) => r.replace(/\\(frac|dfrac)\{([^{}]*)\}\{([^{}]*)\}/g, (m, f, a, b) => (a.length > b.length ? a : b)).replace(/\\[a-zA-Z]+|[{}^_&$]/g, (m) => (m.length > 1 ? 'x' : '')).trim())
    .filter(Boolean);
  const tall = /\\frac|\\dfrac/.test(text) ? 1.6 : 1;
  const per = kind === 'text' ? 0.55 : 0.62;
  const w = Math.max(...rows.map((r) => r.length), 1) * per * xh;
  const n = rows.length || 1;
  if (side) return { rows: 1, w: rows.reduce((t, r) => t + r.length * per * xh, 0) + (n - 1) * 3 * xh, h: 2.4 * xh * tall };
  return { rows: n, w, h: (n - 1) * 2.9 * xh + 2.4 * xh * tall }; // rows 2.9 x-heights apart, the last one's own ink
}

/** The right end of the printed ink in a band of the page (lines overlapping y0..y1). */
function rightEnd(lines, y0, y1) {
  let r = -Infinity;
  for (const t of lines) if (t.y < y1 && t.y + t.h > y0) r = Math.max(r, t.x + t.w);
  return r;
}

/**
 * Where the working of one question goes. q from findQuestion; est from estimate; opts: {xh, seed, chart (width of a sign chart
 * to put first, or 0), place ('auto' | 'beside' | 'below'), side (estimate of the rows written on one line)}. Returns {x, y, w, h,
 * where: 'beside' | 'below', side (beside, written on one line: join the rows with \\>), chartAt?: {x, y}}.
 */
function placeWork(q, est, size, opts) {
  const rng = rngOf(opts.seed);
  const xh = opts.xh;
  const right = size.w - MARGIN;
  const choiceBottom = q.choices.length ? Math.max(...q.choices.map((c) => c.rect.y + c.rect.h)) : Math.max(...q.lines.map((t) => t.y + t.h), q.y + 12);
  // beside: the first band, from the stem's last line down through the choice lines, where the white space to the right of the
  // print holds the working (their question 9 sits right of the short first choice line, under the stem's long line)
  // beside: the topmost spot, from just above the question down to its choices, where the white space right of the print holds
  // the working written on one line (their question 2: the fraction, then 3/2 beside it; question 9: under the stem's long
  // line, right of the short first choice). It starts right after the print, never out at the page's edge.
  const beside = () => {
    const e = opts.side || est;
    for (let y0 = q.y - 12; y0 + e.h <= Math.min(q.bottom - 4, choiceBottom + e.h * 0.5); y0 += 2) {
      // clear of the print with room: writing can rise a third of its height over its box (a fraction's top), and a circle round
      // a letter on the line under it reaches up about half a letter
      const x = rightEnd(q.lines, y0 - 0.35 * e.h, y0 + e.h + 6) + 10 + 12 * rng();
      if (x <= 0.62 * size.w && right - x >= e.w + 6) return { x, y: y0, w: right - x, h: e.h, where: 'beside', side: e !== est };
    }
    return null;
  };
  const below = () => {
    const y = choiceBottom + 8 + 16 * rng();
    const room = q.bottom - 6 - y;
    if (room < 2.6 * xh) return null;
    // start under one of the first three choices (their working never hugs the left margin), a little either side of it
    const cols = q.choices.length ? q.choices.slice(0, 3).map((c) => c.rect.x) : [q.x + 40, q.x + 120];
    let x = cols[Math.floor(rng() * cols.length)] + (rng() - 0.4) * 30;
    let chartAt = null;
    if (opts.chart) {
      chartAt = { x, y: y + 3.2 * xh };
      x += opts.chart + 2.5 * xh;
    }
    x = Math.max(MARGIN, Math.min(x, right - Math.min(est.w, 200)));
    return { x, y, w: right - x, h: Math.min(room, Math.max(est.h, 3 * xh)), where: 'below', chartAt, room };
  };
  const short = est.rows <= 2 && (opts.side || est).w < 0.4 * size.w && !opts.chart;
  if (opts.place === 'beside') return beside() || below();
  if (opts.place === 'below') return below() || beside();
  if (short && rng() < 0.6) return beside() || below();
  return below() || beside();
}

/**
 * The line from the working to the circled letter, when the letter is off to the right of the working (their questions 3, 5, 8):
 * from just past the working's right end, sweeping (sagging) towards the circle and stopping short, under it. ink: the working's
 * ink box {x, y, w, h}; label: the circled label's rect. Returns a line mark's geometry or null.
 */
function connector(ink, label, seed) {
  if (!ink || !label) return null;
  const lx = label.x + label.w / 2;
  if (lx < ink.x + ink.w + 25) return null; // the letter is above the working or to its left: they draw no line then
  if (ink.y < label.y + label.h) return null; // the working is beside the question, next to the letters already
  const rng = rngOf(seed ^ 0x51ed27);
  const x1 = ink.x + ink.w + 6 + 30 * rng();
  const y1 = ink.y + ink.h * (0.45 + 0.4 * rng());
  const x2 = lx - 6 + 10 * rng();
  const y2 = label.y + label.h + 14 + 14 * rng();
  if (Math.hypot(x2 - x1, y2 - y1) < 30) return null;
  return { x1, y1, x2, y2, curve: 0.18 + 0.25 * rng() };
}

module.exports = { findQuestion, questionNumbers, estimate, placeWork, connector, rngOf };
