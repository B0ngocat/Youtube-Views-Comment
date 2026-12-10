/*
 * Putting handwriting onto a sheet (a PDF or a picture of a worksheet). This file is the part that needs no screen:
 * fitting an answer into the box it was given, and writing the ink into the PDF. The screen part is sheetui.js.
 *
 * Boxes are in PDF points, from the top-left corner of the page, the way a person looks at it:
 *   {page, x, y, w, h, text, kind: 'text' | 'math' | 'mixed', xhPt, seed, auto}
 * (mixed: words with $math$ inside, see mixed.js)
 */
(function (root) {
  'use strict';

  const Y = typeof require !== 'undefined' ? require('./synth') : root.HW.synth;
  const M = typeof require !== 'undefined' ? require('./math') : root.HW.math;
  const X = typeof require !== 'undefined' ? require('./mixed') : root.HW.mixed;
  const R = typeof require !== 'undefined' ? require('./render') : root.HW.render;

  const ENGINE_XH = 34; // the engine lays out at this x-height in its own pixels; everything is scaled to points afterwards
  const DEFAULT_XH_PT = 9.5; // a lowercase letter this tall looks like handwriting on a letter-size worksheet
  const MIN_XH_PT = 5;

  function inkBounds(strokes) {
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
   * Write `box.text` in the writer's hand to fit `box`. When it does not fit at the size asked for, in this order:
   *   1. it is wrapped onto more lines (the engine always wraps words to the box's width);
   *   2. the box grows downward, as far as box.growTo (points, the tallest the box may become; default: it may not grow);
   *   3. only then is the letter size reduced, a little at a time, down to box.minRatio times the size asked for (unless
   *      box.auto === false, which never shrinks). Without minRatio it goes down to MIN_XH_PT, as the Sheet tab always did.
   * look: the sliders of the Write tab (messiness, variation, slantDelta, wordSpacing, neatness, wordReuse), and
   * fallbackGlyphs (draw clean stand-ins for symbols the writer has not written).
   * Returns {layout, K, xhPt, dx, dy, overflow, missing, substituted, standIns} and what was done to make it fit:
   *   wantXh (the size asked for), lines, wrapped (more lines than the text has), h (the box height in the end),
   *   grown ({from, to} or null), shrunk ({from, to} or null), tooWide (a word wider than the box, which only shrinking fixes).
   * box.lineStep (points, optional): the answer sits on printed ruled lines that far apart. The writing's line height becomes that,
   * the first baseline sits 0.45 x-heights above the box's bottom edge (the first rule), every later line 0.45 above the next rule,
   * and the box grows one rule at a time (as far as box.growTo). Letters taller than the rules allow (more than lineStep / 1.9)
   * are made smaller, within minRatio (unless auto === false); the result says so in `pitch`. `ruled` in the result holds
   * {step, off: lines whose spacing is not a whole number of steps, skips: [{line, rules}] lines that skip rules to make room for tall math, rules: rules used, tall}.
   * (synth.layout's snapLines makes tall math's extra room whole line steps, so lines stay on rules.)
   * K is points per layout pixel, and the layout belongs at (box.x - dx * K, box.y - dy * K) in points.
   */
  /**
   * box.angle (degrees, positive rises to the right): the whole answer written at a slant across the page, as notes squeezed into a
   * margin or run diagonally are. The layout's strokes are turned about the start of its first line, before it is fitted to the box
   * (so the box holds the turned ink). Copies of the points; the layout object is this call's own.
   */
  function tilt(lay, deg) {
    const a = (Math.max(-45, Math.min(45, Number(deg) || 0)) * Math.PI) / 180;
    if (!a) return;
    const px = Math.min(...lay.strokes.flatMap((st) => st.pts.map((p) => p.x)));
    const py = lay.baselines[0] || 0;
    const c = Math.cos(a);
    const sn = Math.sin(a);
    // y is down on the page: rising to the right is a turn the other way round
    lay.strokes = lay.strokes.map((st) => Object.assign({}, st, { pts: st.pts.map((p) => ({ x: px + (p.x - px) * c + (p.y - py) * sn, y: py - (p.x - px) * sn + (p.y - py) * c, w: p.w })) }));
  }

  function layoutBox(style, box, look) {
    const text = String(box.text || '');
    const wantXh = box.xhPt || DEFAULT_XH_PT;
    const gen = box.kind === 'math' ? M : box.kind === 'mixed' ? X : Y;
    const pad = 0.1 * ENGINE_XH;
    const floor = box.minRatio ? Math.max(MIN_XH_PT, wantXh * box.minRatio) : MIN_XH_PT;
    const explicitLines = text.split('\n').length;
    // box.redo (words to draw again, see synth.redoLayout) goes into every pass of the fitting below, so a redone word stays the same word
    const redoOpt = box.redo && box.redo.length ? { redo: box.redo } : {};
    const step = box.lineStep > 0 ? Number(box.lineStep) : 0; // ruled lines: the pitch in points
    const allowed = step ? 1 + Math.floor((Math.max(box.h, box.growTo || 0) - box.h) / step + 0.03) : 0; // lines the box may hold on its rules

    // the writing at one size, in a box h points tall
    function fitAt(xhPt, h) {
      const K = xhPt / ENGINE_XH;
      const lay = gen.layout(
        style,
        text,
        Object.assign({}, look || {}, {
          xh: ENGINE_XH,
          width: Math.max(60, Math.round(box.w / K)),
          lineHeight: step ? step / xhPt : box.kind === 'math' ? 2.8 : 3, // text at 2.5 let descenders touch the next line; the owner's rows of working are 2.4 to 3.3 apart
          snapLines: step ? true : undefined,
          sizeDrift: look && look.sizeDrift !== undefined ? look.sizeDrift : 0.35, // a short answer does not change size from word to word the way a page does
          scrawlBig: h > 3.4 * xhPt, // scrawl's now-and-then much bigger letter only where there is room for it, not on an answer line
          seed: box.seed === undefined ? 1 : box.seed, // 0 is a seed too
          margin: 8,
        }, box.climb !== undefined ? { climb: box.climb } : {}, redoOpt)
      );
      if (box.angle) tilt(lay, box.angle);
      const moved = R.fitLayout(lay, pad);
      const b = inkBounds(lay.strokes);
      // A box about one line tall is an answer line: the writing sits on its bottom edge (descenders cross it, as they
      // do on paper) instead of hanging from the top with a gap above the printed line.
      const oneLine = box.kind !== 'math' && !box.angle && lay.baselines.length === 1 && h <= 3.4 * xhPt;
      let dy = moved.dy; // the layout's origin is box.y - dy * K points from the top of the page
      if (step) {
        // every line sits on its rule: the first rule is the box's bottom edge, the others are `step` apart below it
        dy = lay.baselines[0] - (box.h / K - 0.45 * ENGINE_XH);
        const n = lay.baselines.length;
        // count RULES: a line may skip whole rules (room for tall math) and still be on its rule
        const gaps = [];
        const skips = [];
        let rules = 1;
        for (let i = 1; i < n; i++) {
          const d = (lay.baselines[i] - lay.baselines[i - 1]) * K;
          const k = Math.max(1, Math.round(d / step));
          if (Math.abs(d - k * step) > 1) gaps.push(i + 1);
          else if (k > 1) skips.push({ line: i + 1, rules: k - 1 });
          rules += k;
        }
        const tooTallRules = rules > allowed;
        const right2 = (b.maxX - moved.dx) * K;
        const wide = right2 > box.w + 1;
        const ruled = { step, off: gaps, skips, rules, tall: (lay.lineInk || []).some((l) => l.tall) };
        return { layout: lay, K, xhPt, dx: moved.dx, dy, overflow: wide || tooTallRules, tooWide: wide, tooTall: tooTallRules, bottom: box.h + (rules - 1) * step, h: box.h + (Math.min(rules, allowed) - 1) * step, missing: lay.missing || [], substituted: lay.substituted || lay.standIns || [], unknown: lay.unknown || [], ruled };
      }
      if (oneLine) {
        const top = b.minY - dy; // ink top, below the box top, in layout px
        const down = h / K - 0.45 * ENGINE_XH - (lay.baselines[0] - dy); // to put the baseline there
        dy -= Math.max(down, -top); // moving up is limited so the tops of the letters stay in the box
      }
      // where the ink ends, measured from the box's own top-left corner
      const right = (b.maxX - moved.dx) * K;
      const bottom = (b.maxY - dy) * K;
      const tooWide = right > box.w + 1;
      const tooTall = bottom > h + (oneLine ? 0.9 * xhPt : 1); // descenders cross the line; letters also wander up to 0.2 x-heights in a word
      return { layout: lay, K, xhPt, dx: moved.dx, dy, overflow: tooWide || tooTall, tooWide, tooTall, bottom, h, missing: lay.missing || [], substituted: lay.substituted || lay.standIns || [], unknown: lay.unknown || [] };
    }

    const maxH = Math.max(box.h, box.growTo || 0);
    let xhPt = wantXh;
    let pitch = null;
    if (step && box.auto !== false && wantXh > step / 1.9 + 0.05) {
      // letters this tall would touch the lines above and below: smaller, as far as min_size_ratio lets them
      xhPt = Math.max(floor, step / 1.9);
      pitch = { from: wantXh, to: xhPt, step, tight: xhPt > step / 1.9 + 0.05 };
    }
    let out = null;
    for (let tries = 0; tries < 40; tries++) {
      out = fitAt(xhPt, box.h);
      if (out.tooTall && !out.tooWide && maxH > box.h) {
        // too tall, not too wide: let the box grow down to hold it, if it may grow that far
        const need = Math.ceil(out.bottom + 1);
        if (need <= maxH + 0.5) out = fitAt(xhPt, Math.max(need, box.h));
      }
      if (!out.overflow || box.auto === false || xhPt <= floor + 1e-9) break;
      xhPt = Math.max(floor, xhPt * 0.93);
    }
    // look.memory: the page remembers what this answer used (only the drawing kept: every pass above started from the same memory)
    if (look && look.memory && out.layout.memory) Object.assign(look.memory, out.layout.memory);
    const lines = out.layout.baselines.length;
    out.wantXh = wantXh;
    out.lines = lines;
    out.wrapped = box.kind !== 'math' && lines > explicitLines;
    out.grown = out.h > box.h + 0.01 ? { from: box.h, to: out.h } : null;
    out.redo = out.layout.redo || null; // what was done for each box.redo entry (see synth.redoLayout)
    out.shrunk = out.xhPt < wantXh - 0.05 ? { from: wantXh, to: out.xhPt } : null;
    out.pitch = pitch; // set when the printed lines' spacing made the letters smaller (see lineStep)
    return out;
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    const n = m ? parseInt(m[1], 16) : 0x1749b3;
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  // The constant pen is this many letter heights wide at pen 1 (render.js: 0.085 x CONSTANT_W), so 1.14 pt at the default 9.5 pt.
  const PEN_PER_XH = 0.12;

  /**
   * The pen multiplier render.js wants for a placed box. look.penPt is the pen's width in points, the same on every answer however
   * big its letters are (a real pen does not get thinner when someone writes smaller, or when an answer is shrunk to fit its box);
   * without it, look.pen scales with the letters as before.
   */
  function penFor(placed, look) {
    if (look && look.penPt > 0) return Math.round((look.penPt / (PEN_PER_XH * placed.layout.xh * placed.K)) * 1e6) / 1e6; // 1, not 0.9999999999999998, at the default size
    return look && look.pen !== undefined ? look.pen : 1;
  }

  /** The ink of a placed box as SVG path data in layout pixels. */
  function inkPath(placed, look) {
    return R.layoutToPath(placed.layout, penFor(placed, look), look.constant !== false);
  }

  /**
   * Write the boxes' ink into a PDF as vector shapes, on top of what is already on the pages.
   * PDFLib: the pdf-lib module. bytes: the PDF. items: [{box, placed}] with placed from layoutBox.
   * look: {ink: '#rrggbb', pen, penPt, constant} (penPt: the pen's width in points, see penFor). Returns the new PDF's bytes.
   */
  async function writeInk(PDFLib, bytes, items, look) {
    const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    const pages = doc.getPages();
    const [r, g, b] = hexToRgb(look.ink);
    for (const { box, placed } of items) {
      const page = pages[box.page];
      if (!page) continue;
      if (page.getRotation().angle % 360 !== 0) throw new Error('Page ' + (box.page + 1) + ' is rotated, and rotated pages are not supported yet.');
      const view = page.getCropBox ? page.getCropBox() : page.getMediaBox();
      // In pieces: pdf-lib turns a path into operators and pushes them all in one call (push(...ops)), which runs out of stack
      // past about 120,000 operators, so an answer of 250 characters or more failed with "Maximum call stack size exceeded".
      // Each piece is whole subpaths filled the same way, so the ink is the same as one path.
      for (const d of pathPieces(inkPath(placed, look))) {
        page.drawSvgPath(d, {
          x: view.x + box.x - placed.dx * placed.K,
          y: view.y + view.height - (box.y - placed.dy * placed.K),
          scale: placed.K,
          color: PDFLib.rgb(r, g, b),
          borderWidth: 0,
        });
      }
    }
    return doc.save();
  }

  /** SVG path data cut into pieces of whole subpaths (each starts with M), each at most about `max` characters. */
  function pathPieces(d, max) {
    const limit = max || 60000;
    if (d.length <= limit) return [d];
    const out = [];
    let cur = '';
    for (const sub of d.split(/(?=M)/)) {
      if (cur && cur.length + sub.length > limit) {
        out.push(cur);
        cur = '';
      }
      cur += sub;
    }
    if (cur) out.push(cur);
    return out;
  }

  /** A PDF with one page that is the given picture (PNG or JPEG bytes), 612 pt wide, so a photo of a worksheet works like a PDF. */
  async function pdfFromImage(PDFLib, bytes, mime, width, height) {
    const doc = await PDFLib.PDFDocument.create();
    const img = mime === 'image/jpeg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
    const w = 612;
    const h = (w * height) / width;
    const page = doc.addPage([w, h]);
    page.drawImage(img, { x: 0, y: 0, width: w, height: h });
    return doc.save();
  }

  const api = { layoutBox, writeInk, inkPath, pathPieces, penFor, pdfFromImage, hexToRgb, DEFAULT_XH_PT, MIN_XH_PT, ENGINE_XH, PEN_PER_XH };
  root.HW = root.HW || {};
  root.HW.sheet = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
