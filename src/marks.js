/*
 * Hand-drawn marks for a worksheet: a circle round an option, a tick or cross in a checkbox, an underline, a line through
 * a word, a box round an answer, a line or an arrow. This file is only geometry: a description of the mark plus a seed
 * go in, wobbly pen strokes come out, in PDF points from the top-left corner of the page (y down), the same units the
 * answer boxes use. It knows nothing about PDFs or about the writer's samples.
 *
 *   draw(mark, {xh, seed})  ->  {type, strokes: [{pts: [{x, y, w}], taperStart, taperEnd}]}
 *   toPlaced(drawn, {xh, page})  ->  {box, placed}   the same shape Sheet.writeInk / Notability.noteFromBoxes take
 *
 * mark: {type, x, y, w, h} (a rectangle: what is circled, boxed, underlined, struck, ticked or crossed) or
 *       {type: 'arrow' | 'line', x1, y1, x2, y2}. xh is the letter height in points the writing on the page is done at; the
 * pen is the one the answers use at that letter height, because toPlaced gives the strokes the same layout scale (K) a
 * written answer at that xh has, and the pen width comes from layout.xh * K.
 */
(function (root) {
  'use strict';

  const G = typeof require !== 'undefined' ? require('./geometry') : root.HW.geometry;

  const TYPES = ['circle', 'tick', 'cross', 'underline', 'strike', 'box', 'arrow', 'line', 'scribble'];
  const ENGINE_XH = 34; // the engine's own letter height in layout pixels (sheet.js ENGINE_XH): K = xh / ENGINE_XH
  const DEFAULT_XH = 9.5;

  /**
   * A stroke along the control points: densified to about one point per `step`, corners rounded (`round` samples of
   * smoothing), and wobbled sideways by smooth noise of amplitude `amp` points and wavelength `wave` points. With
   * `pin` the wobble dies away at both ends, so a line or arrow still starts and ends where it was told to.
   */
  function shape(ctrl, rng, o) {
    let pts = G.resample(ctrl.map((p) => ({ x: p[0], y: p[1] })), o.step || 1);
    if (o.round) pts = G.smooth(pts, o.round);
    const nx = G.makeNoise(rng);
    const ny = G.makeNoise(rng);
    const px = rng() * 50;
    const py = rng() * 50;
    const total = G.pathLength(pts);
    let s = 0;
    const out = pts.map((p, i) => {
      if (i) s += G.dist(pts[i - 1], p);
      const env = o.pin ? Math.min(1, s / 6, (total - s) / 6) : 1;
      return { x: p.x + o.amp * nx(px + s / o.wave) * env, y: p.y + o.amp * ny(py + s / o.wave) * env, w: 1 };
    });
    return { pts: out, taperStart: 0.1, taperEnd: 0.1 };
  }

  const jit = (rng, a) => (rng() * 2 - 1) * a;
  const need = (m, keys) => {
    for (const k of keys) if (!Number.isFinite(Number(m[k]))) throw new Error(`mark of type ${m.type} needs ${keys.join(', ')} (${k} is missing or not a number)`);
  };

  /** A loop round the rectangle: an ellipse a little bigger than the target, tilted, a bit more than one turn, so the ends overlap off the line. */
  function circle(m, rng, xh) {
    const cx = m.x + m.w / 2;
    const cy = m.y + m.h / 2;
    let rx;
    let ry;
    let tilt;
    if (m.tight) {
      // a number circled in the writer's own notes ("②" before a step): a small, nearly round loop close round the digit
      const r = (Math.max(m.w, m.h) / 2) * (1.12 + 0.18 * rng()) + 0.15 * xh;
      rx = r * (0.88 + 0.2 * rng());
      ry = r;
      tilt = jit(rng, 0.15);
    } else if (m.w < 2.2 * m.h) {
      // Round a short target ("(B)", a number) the owner draws a quick loop TALLER than it is wide, reaching well above and
      // below the letters and narrower than the target: it holds the letter and cuts through the brackets (measured: 16 x 27
      // pt round an 18 x 11 pt "(B)"; round their "(C)" a tighter one, about 17 x 20). Tall enough first, then wide enough that
      // the middle two thirds of the target stay inside, with room for the wobble.
      const fy = 1.7 + 0.9 * rng();
      const fx = 1.1 / Math.sqrt(1 - 1 / (fy * fy));
      rx = 0.32 * m.w * fx + 0.3 * xh;
      ry = (m.h / 2) * fy + 0.25 * xh;
      tilt = jit(rng, 0.2);
    } else {
      // an ellipse through the rectangle's corners has radii 1.414 x half the sides; the extra covers the spiral and the wobble
      rx = (m.w / 2) * 1.5 + 0.45 * xh;
      ry = (m.h / 2) * 1.5 + 0.38 * xh;
      // Round a wide target the loop is made taller (it reaches a little above and below the word) rather than squashed flat.
      // Only so far, though: round a whole phrase the loop would be the size of the page, so it grows at most 2 letter heights.
      const aspect = 1.25 + 0.35 * rng();
      if (rx / ry > aspect) ry = Math.min(rx / aspect, ry + 2 * xh);
      // a long oval round a phrase stays nearly level (tilted, its ends would swing over the lines)
      tilt = jit(rng, 0.26 * Math.min(1, (1.6 * ry) / rx));
    }
    const dir = rng() < 0.8 ? -1 : 1; // most people go round anticlockwise
    const a0 = -Math.PI / 2 + jit(rng, 0.6);
    // often a little past the start, now and then stopping just short of it
    const sweep = 2 * Math.PI * (rng() < 0.3 ? 0.95 + 0.03 * rng() : 1.04 + 0.1 * rng());
    const k = (rng() < 0.5 ? -1 : 1) * (0.05 + 0.06 * rng()); // the end does not meet the start: it spirals in or out
    const n = Math.ceil((sweep * Math.max(rx, ry)) / 1);
    const nz = G.makeNoise(rng);
    const ph = rng() * 40;
    const egg = (0.05 + 0.1 * rng()) * (m.tight ? 0.5 : m.w < 2.2 * m.h ? 1 : 0.3); // round a long phrase the bulge would be lines tall
    const eggAt = rng() * 2 * Math.PI;
    const hook = (0.08 + 0.17 * rng()) * (m.tight ? 0.4 : m.w < 2.2 * m.h ? 1 : 0.3);
    const ctrl = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const a = a0 + dir * sweep * t;
      // loopy: the radius wanders as the hand goes round; lopsided (one side bulges, an egg, never a stamped ellipse); and
      // the pen comes in from outside, so the start curls in with a little tail (only ever outwards, the target stays inside)
      const f = (1 + k * (t - 0.5) + 0.045 * nz(ph + t * 5)) * (1 + egg * 0.5 * (1 + Math.cos(a - eggAt))) + hook * Math.max(0, 1 - t / 0.07) ** 2;
      const ex = rx * f * Math.cos(a);
      const ey = ry * f * Math.sin(a);
      ctrl.push([cx + ex * Math.cos(tilt) - ey * Math.sin(tilt), cy + ex * Math.sin(tilt) + ey * Math.cos(tilt)]);
    }
    return [shape(ctrl, rng, { amp: 0.05 * xh, wave: 9 })];
  }

  /** The unit square's size and place for a tick or cross: inside the rectangle, a little smaller so the wobble stays in. */
  function squareIn(m) {
    const side = 0.88 * Math.min(m.w, m.h);
    return { x: m.x + (m.w - side) / 2, y: m.y + (m.h - side) / 2, s: side };
  }

  /** A check mark: a short stroke down, a long one up and out. One stroke, rounded at the bottom. */
  function tick(m, rng, xh) {
    const q = squareIn(m);
    const u = [[0.08, 0.54], [0.36, 0.9], [0.94, 0.08]].map(([a, b]) => [q.x + (a + jit(rng, 0.03)) * q.s, q.y + (b + jit(rng, 0.03)) * q.s]);
    return [shape(u, rng, { amp: Math.min(0.04 * xh, 0.03 * q.s), wave: 6, round: 2 })];
  }

  /** An X: two strokes, the second drawn from either top corner. */
  function cross(m, rng, xh) {
    const q = squareIn(m);
    const p = (a, b) => [q.x + (a + jit(rng, 0.04)) * q.s, q.y + (b + jit(rng, 0.04)) * q.s];
    const amp = Math.min(0.04 * xh, 0.03 * q.s);
    const one = [p(0.1, 0.1), p(0.9, 0.9)];
    let two = [p(0.9, 0.1), p(0.1, 0.9)];
    if (rng() < 0.4) two = two.reverse();
    return [shape(one, rng, { amp, wave: 7 }), shape(two, rng, { amp, wave: 7 })];
  }

  /** One stroke along a nearly straight line: a little slope, a slow bow, a wobble. Used for underline and strike. */
  function along(x0, y0, x1, y1, rng, xh) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const bow = jit(rng, 0.1) * xh;
    const nx = -(y1 - y0) / len;
    const ny = (x1 - x0) / len;
    const ctrl = [];
    for (let i = 0; i <= 8; i++) {
      const t = i / 8;
      const b = bow * 4 * t * (1 - t);
      ctrl.push([x0 + (x1 - x0) * t + nx * b, y0 + (y1 - y0) * t + ny * b]);
    }
    return shape(ctrl, rng, { amp: 0.07 * xh, wave: 22 });
  }

  /** A line under the rectangle (below its bottom edge, a bit past both ends). */
  function underline(m, rng, xh) {
    const y = m.y + m.h + 0.3 * xh;
    const x0 = m.x - (0.1 + 0.2 * rng()) * xh;
    const x1 = m.x + m.w + (0.1 + 0.25 * rng()) * xh;
    return [along(x0, y + jit(rng, 0.1) * xh, x1, y + jit(rng, 0.2) * xh, rng, xh)];
  }

  /** A line through the rectangle: at `mid` of its height (0.5 unless the caller knows the printed text sits lower). */
  function strike(m, rng, xh) {
    const y = m.y + m.h * (m.mid === undefined ? 0.5 : m.mid);
    const x0 = m.x - (0.1 + 0.2 * rng()) * xh;
    const x1 = m.x + m.w + (0.1 + 0.2 * rng()) * xh;
    return [along(x0, y + jit(rng, 0.08) * xh, x1, y + jit(rng, 0.15) * xh, rng, xh)];
  }

  /**
   * A word scribbled out, as the owner does on their homework: one stroke going back and forth over the rectangle in tight loops,
   * left to right and back, two or three times, so the word under it cannot be read. A little past the ends, and not a neat block.
   */
  function scribble(m, rng, xh) {
    const x0 = m.x - (0.15 + 0.2 * rng()) * xh;
    const x1 = m.x + m.w + (0.1 + 0.2 * rng()) * xh;
    const top = m.y - 0.1 * xh;
    const bot = m.y + m.h + 0.1 * xh;
    const passes = 3;
    const pitch = (0.2 + 0.08 * rng()) * xh; // how far along each zig goes: tight, so the word under it is gone
    const ctrl = [];
    for (let k = 0; k < passes; k++) {
      const n = Math.max(3, Math.ceil((x1 - x0) / pitch));
      const ph = rng();
      for (let i = 0; i <= n; i++) {
        const t = i === 0 || i === n ? i / n : (i + ph - 0.5) / n; // every pass reaches both ends
        const x = k % 2 === 0 ? x0 + (x1 - x0) * t : x1 - (x1 - x0) * t;
        const up = i % 2 === 0;
        ctrl.push([x + jit(rng, 0.08 * xh), (up ? top : bot) + jit(rng, 0.12 * (bot - top))]);
      }
    }
    return [shape(ctrl, rng, { amp: 0.05 * xh, wave: 6, round: 1 })];
  }

  /** A rectangle drawn round the target in one stroke: the corners are a little off and rounded, and the end overshoots the start. */
  function box(m, rng, xh) {
    const p = 0.3 * xh + 0.5;
    const L = m.x - p;
    const R = m.x + m.w + p;
    const T = m.y - p;
    const B = m.y + m.h + p;
    const j = () => jit(rng, 0.1 * xh);
    const ctrl = [
      [L + j(), T + (0.2 + 0.5 * rng()) * xh],
      [L + j(), T + j()],
      [R + j(), T + j()],
      [R + j(), B + j()],
      [L + j(), B + j()],
      [L + j(), T - (0.02 + 0.1 * rng()) * xh],
    ];
    return [shape(ctrl, rng, { amp: 0.05 * xh, wave: 12, round: 2.5 })];
  }

  /** A line from (x1, y1) to (x2, y2); with `head`, two short strokes back from the tip at (x2, y2). */
  function line(m, rng, xh, head) {
    const len = Math.hypot(m.x2 - m.x1, m.y2 - m.y1);
    // m.curve (-1 to 1): how far the line bows out to one side, as a share of a quarter of its length. Without it a long arrow
    // (over about 15 letter heights: a hand sweeps those in an arc) curves a little either way, and a short one is all but straight.
    // (a long plain line too: the owner joins their working to the option they chose with one long sweeping stroke)
    const sweepArrow = m.curve === undefined && len > 15 * xh;
    const bow = m.curve !== undefined ? Math.max(-1, Math.min(1, Number(m.curve) || 0)) * 0.25 * len : sweepArrow ? (rng() < 0.5 ? -1 : 1) * (0.08 + 0.1 * rng()) * len : jit(rng, 0.02) * len;
    const nx = -(m.y2 - m.y1) / len;
    const ny = (m.x2 - m.x1) / len;
    const ctrl = [];
    for (let i = 0; i <= 8; i++) {
      const t = i / 8;
      const b = bow * 4 * t * (1 - t);
      ctrl.push([m.x1 + (m.x2 - m.x1) * t + nx * b, m.y1 + (m.y2 - m.y1) * t + ny * b]);
    }
    const out = [shape(ctrl, rng, { amp: 0.1 * xh, wave: 25, pin: true })];
    // the head points back along the end of the shaft, which on a curved arrow is not the way back to its start
    const headAt = (px, py, back) => {
      const hl = Math.min(1.3 * xh * (0.9 + 0.2 * rng()), 0.45 * len);
      for (const side of [-1, 1]) {
        const a = back + side * ((24 + 8 * rng()) * Math.PI) / 180;
        const l = hl * (0.92 + 0.16 * rng());
        const tip = [px + jit(rng, 0.03) * xh, py + jit(rng, 0.03) * xh];
        out.push(shape([tip, [px + l * Math.cos(a), py + l * Math.sin(a)]], rng, { amp: 0.03 * xh, wave: 6 }));
      }
    };
    if (head) headAt(m.x2, m.y2, Math.atan2(ctrl[7][1] - ctrl[8][1], ctrl[7][0] - ctrl[8][0]));
    // m.both: a head at the start too, for a number line drawn in one stroke (two arrows out from the middle left a kink)
    if (head && m.both) headAt(m.x1, m.y1, Math.atan2(ctrl[1][1] - ctrl[0][1], ctrl[1][0] - ctrl[0][0]));
    return out;
  }

  /** The default size of a tick or cross given only a point: a square this many points on a side. */
  const defaultSquare = (xh) => 1.4 * (xh || DEFAULT_XH);

  /**
   * The strokes of one mark. The same mark and seed always give the same strokes; another seed gives another hand.
   * opts: {xh: letter height in points (default 9.5), seed: a whole number (default 1)}.
   */
  function draw(mark, opts) {
    const o = opts || {};
    const xh = o.xh > 0 ? o.xh : DEFAULT_XH;
    const m = Object.assign({}, mark);
    if (!TYPES.includes(m.type)) throw new Error(`mark type ${JSON.stringify(m.type)} is not one of ${TYPES.join(', ')}`);
    const rng = G.mulberry32(o.seed === undefined ? 1 : o.seed);
    if (m.type === 'arrow' || m.type === 'line') {
      need(m, ['x1', 'y1', 'x2', 'y2']);
      if (Math.hypot(m.x2 - m.x1, m.y2 - m.y1) < 1) throw new Error(`mark of type ${m.type} starts and ends at the same point`);
      return { type: m.type, strokes: line(m, rng, xh, m.type === 'arrow') };
    }
    if ((m.type === 'tick' || m.type === 'cross') && !(Number(m.w) > 0 && Number(m.h) > 0)) {
      need(m, ['x', 'y']);
      m.w = m.h = defaultSquare(xh);
    }
    need(m, ['x', 'y', 'w', 'h']);
    if (!(m.w > 0 && m.h > 0)) throw new Error(`mark of type ${m.type} needs a width and height above 0`);
    const f = { circle, tick, cross, underline, strike, box, scribble }[m.type];
    return { type: m.type, strokes: f(m, rng, xh) };
  }

  /** The bounding box {minX, maxX, minY, maxY} of strokes. */
  function bounds(strokes) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of strokes) {
      for (const p of s.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    return { minX, maxX, minY, maxY };
  }

  /**
   * The {box, placed} item Sheet.writeInk and Notability.noteFromBoxes take. opts: {xh, page} (page counted from 0, as in
   * a box). The layout is cut down to the ink and sits at the box's corner with dx = dy = 0; K is points per layout pixel,
   * the same xh / 34 a written answer at that letter height has, so the pen is the same width.
   */
  function toPlaced(drawn, opts) {
    const xh = opts.xh > 0 ? opts.xh : DEFAULT_XH;
    const K = xh / ENGINE_XH;
    const b = bounds(drawn.strokes);
    const pad = 2;
    const ox = b.minX - pad;
    const oy = b.minY - pad;
    const strokes = drawn.strokes.map((s) => ({ pts: s.pts.map((p) => ({ x: (p.x - ox) / K, y: (p.y - oy) / K, w: p.w })), taperStart: s.taperStart, taperEnd: s.taperEnd }));
    const w = b.maxX - b.minX + 2 * pad;
    const h = b.maxY - b.minY + 2 * pad;
    const layout = { strokes, xh: ENGINE_XH, width: w / K, height: h / K, baselines: [], lineHeightPx: 2.5 * ENGINE_XH };
    return { box: { page: opts.page, x: ox, y: oy, w, h, text: '', kind: 'mark' }, placed: { layout, K, dx: 0, dy: 0, xhPt: xh } };
  }

  /**
   * A sign chart (a number line for the first or second derivative test), the way the user draws one on every such problem: a line
   * with an arrow head at each end, a tick at each critical number with the number written under it, the sign of the derivative
   * written over each piece, and optionally a name at the left (f'). The numbers are evenly spaced: it is a chart, not a scale.
   * spec: {x, y (the line), width, points: ["-1", "1"], signs: ["+", "-", "+"] (one more than points, or none), label: "f'"}.
   * Returns {marks: [arrow, arrow, line...] in the same shape draw() takes, writing: [{text, x, line_y, width}]} in points, the
   * writing to be done in the person's hand (an answer each, kind math) at letter height xh.
   */
  function signChart(spec, xh) {
    const h = xh > 0 ? xh : DEFAULT_XH;
    const x = Number(spec.x);
    const y = Number(spec.y);
    const w = Number(spec.width);
    if (![x, y, w].every(Number.isFinite) || !(w > 4 * h)) throw new Error(`a sign chart needs x, y (the line) and a width of at least ${Math.ceil(4 * h)} pt`);
    const points = (spec.points || []).map((p) => String(p).trim());
    if (!points.length || points.length > 8 || points.some((p) => !p)) throw new Error('a sign chart needs points: 1 to 8 critical numbers, as text ("-1", "\\frac{\\pi}{2}")');
    const signs = (spec.signs || []).map((p) => String(p).trim());
    if (signs.length && signs.length !== points.length + 1) throw new Error(`a sign chart with ${points.length} points has ${points.length + 1} signs (one for each piece of the line), or none; got ${signs.length}`);
    const est = (t) => Math.max(1, t.replace(/\\[a-z]+|[{}^_ ]/g, (m) => (m.length > 1 ? 'x' : '')).length) * 0.75 * h; // about how wide it is written
    const xs = points.map((_, k) => x + (w * (k + 1)) / (points.length + 1));
    const marks = [
      { type: 'arrow', x1: x, y1: y, x2: x + w, y2: y, both: true }, // one stroke, as a hand draws it, with a head at each end
      ...xs.map((px) => ({ type: 'line', x1: px, y1: y - 0.6 * h, x2: px + 0.05 * h, y2: y + 0.6 * h })),
    ];
    const writing = points.map((t, k) => ({ text: t, x: xs[k] - est(t) / 2, line_y: y + 3.1 * h, width: est(t) + 3 * h }));
    const edges = [x + 1.2 * h, ...xs, x + w - 1.2 * h];
    signs.forEach((t, k) => {
      if (t) writing.push({ text: t, x: (edges[k] + edges[k + 1]) / 2 - est(t) / 2, line_y: y - 0.9 * h, width: est(t) + 2 * h });
    });
    if (spec.label) writing.push({ text: String(spec.label), x: x - est(String(spec.label)) - 0.8 * h, line_y: y + 0.45 * h, width: est(String(spec.label)) + 0.8 * h });
    return { marks, writing };
  }

  const api = { TYPES, DEFAULT_XH, draw, toPlaced, bounds, defaultSquare, signChart };
  root.HW = root.HW || {};
  root.HW.marks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
