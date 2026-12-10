'use strict';
/*
 * A page of notes laid out the way the owner writes notes (fill_pdf `notes`): a reference sheet, a study guide, class notes.
 * The AI gives the content (title, sections of short items, sources); this decides where every line goes. Pure: the caller
 * passes measure(text) (the width and the height above and below the baseline of that text written at 1 pt per x-height), so
 * it is tested without the engine. Positions are points from the page's top-left corner, y down.
 *
 * From the owner's own notes (three notebook pages of class notes, Derivatives #3) and what gave an AI's reference sheet away:
 *   - one page that FILLS: the writing flows down the page and on into a second column only when it has to, a section split
 *     across the columns if that is where the column ends; never two tidy columns with half the page left empty;
 *   - the title a little bigger, at the top; a heading a little bigger than its items, now and then underlined, and a line drawn
 *     across between topics;
 *   - no bullets: an item is a short line; a detail of an item goes under it, indented, after an arrow (→); steps are numbered;
 *   - the key result boxed (their "CH4 empirical formula"), once or twice on a page, not on everything;
 *   - every line starts a little left or right of the last, and the gaps between lines vary; nothing is ruler-aligned;
 *   - sources are written by hand like everything else, short ("F1 INDEC pobreza 1er sem 2026"), never typed.
 */

const MARGIN = 40;

/** Small deterministic stream from a seed (mulberry32). */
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
const gauss = (rng) => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());

/**
 * The rows of the sheet before placing: {text, role: 'title' | 'heading' | 'item' | 'sub' | 'source', box, scale, indent}.
 * spec: {title, sections: [{heading, tag?, items: [string | {text, sub: [string], box, source}]}], sources: [string]}. A tag ("2")
 * is written before its heading and circled.
 */
function rowsOf(spec, arrow) {
  const to = arrow || '→';
  const rows = [];
  const clean = (s) => String(s === undefined || s === null ? '' : s).replace(/^\s*[-•*·]\s+/, '').trim(); // no bullets: they write the line
  if (spec.title) rows.push({ text: clean(spec.title), role: 'title', scale: 1.3, indent: 0 });
  for (const sec of spec.sections || []) {
    // tag: a number written before the heading and circled (their own notes circle step numbers: "②"), e.g. which paragraph
    // of an essay the section is for
    const tag = sec.tag !== undefined && sec.tag !== null && String(sec.tag).trim() ? String(sec.tag).trim() : '';
    if (sec.heading || tag) rows.push({ text: (tag ? tag + '  ' : '') + clean(sec.heading), role: 'heading', scale: 1.12, indent: tag ? 0.4 : 0, tag });
    for (const it of sec.items || []) {
      const o = typeof it === 'string' ? { text: it } : it || {};
      const text = clean(o.text) + (o.source ? ` (${String(o.source).trim()})` : '');
      if (text) rows.push({ text, role: 'item', scale: 1, indent: 0, box: o.box === true });
      for (const s of o.sub || []) if (clean(s)) rows.push({ text: to + ' ' + clean(s).replace(/^→\s*/, ''), role: 'sub', scale: 0.95, indent: 1.6 });
    }
  }
  if (spec.sources && spec.sources.length) {
    rows.push({ text: spec.sources_heading ? clean(spec.sources_heading) : 'Fuentes', role: 'heading', scale: 1.05, indent: 0 });
    for (const s of spec.sources) if (clean(s)) rows.push({ text: clean(s), role: 'source', scale: 0.85, indent: 0 });
  }
  return rows;
}

/**
 * Lines too wide for the column are split at a space, the rest on the next line a little further in. measure(text) -> {w, up,
 * down} at 1 pt per x-height. Returns new rows with w, up, down (all per x-height) on each.
 */
function wrapRows(rows, measure, colW1) {
  const out = [];
  for (const r of rows) {
    const room = (colW1 - r.indent) / r.scale;
    let rest = r.text;
    let first = true;
    while (rest) {
      let m = measure(rest);
      let line = rest;
      if (m.w > room) {
        const words = rest.split(' ');
        let k = words.length - 1;
        while (k > 1 && measure(words.slice(0, k).join(' ')).w > room) k--;
        line = words.slice(0, Math.max(1, k)).join(' ');
        // a short tag left over ("(F2)", "(YPF)") is squeezed onto the line, a little past the column, as a hand does,
        // rather than put on a line of its own
        const left = words.slice(Math.max(1, k)).join(' ');
        if (left.length <= 6 && measure(rest).w <= room * 1.05) line = rest;
        m = measure(line);
      }
      out.push(Object.assign({}, r, { text: line, w: m.w * r.scale, up: m.up * r.scale, down: m.down * r.scale, cont: !first, indent: r.indent + (first ? 0 : 1.2), box: first && r.box }));
      rest = rest.slice(line.length).trim();
      first = false;
    }
  }
  return out;
}

/**
 * Places the sheet. area: {x, y, w, h} in points; opts: {xh (the letter height to aim for, pt), min_xh, seed, columns (1 or 2,
 * default: as needed), measure, arrow (what starts a detail line: '→', or '$\\to$' for a writer who never wrote one)}. Returns {xh, columns, lines: [{text, x, y (the line it sits on), xh, role, w, up, down, colRight, box,
 * underline}], marks: [the pen lines between topics, in page points], fits}.
 */
function plan(spec, area, opts) {
  const measure = opts.measure;
  const want = opts.xh;
  const least = opts.min_xh || Math.min(want, 6);
  const rng = rngOf(opts.seed || 1);
  // the gaps between lines, drawn once so every size tried shares them (in x-heights): 2.6 to 3.2 between items, more before a
  // heading, and a line drawn between topics now and then
  const base = rowsOf(spec, opts.arrow);
  const tryLayout = (xh, cols) => {
    const gutter = cols > 1 ? 2.2 * xh : 0;
    const colW = (area.w - gutter) / cols;
    // the title runs across the whole page; everything else flows down the column(s) under it
    const titles = wrapRows(base.filter((r) => r.role === 'title'), measure, area.w / xh);
    const rows = wrapRows(base.filter((r) => r.role !== 'title'), measure, colW / xh);
    const r2 = rngOf((opts.seed || 1) ^ 0x2545f491);
    const lines = [];
    const marks = [];
    let drift = 0;
    let y = area.y;
    let prev = null;
    for (const r of titles) {
      const baseY = prev ? y + Math.max((2.4 + 0.4 * r2()) * xh, (prev.down + r.up + 0.3) * xh) : area.y + r.up * xh;
      lines.push({ text: r.text, x: area.x + (r.cont ? r.indent * xh : 0) + 0.6 * xh * r2(), y: baseY, xh: xh * r.scale, role: r.role, w: r.w * xh, up: r.up * xh, down: r.down * xh, colRight: area.x + area.w, box: false, underline: false });
      y = baseY;
      prev = r;
    }
    const colTop = prev ? y + (prev.down + 0.9) * xh : area.y;
    let col = 0;
    let first = true; // the first line of a column
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const fresh = !r.cont; // the second line of a wrapped item is part of it: no heading gap, no line drawn over it
      let gap = (2.6 + 0.6 * r2()) * xh;
      if (r.role === 'heading' && fresh) gap += (0.6 + 0.6 * r2()) * xh;
      const rule = r.role === 'heading' && fresh && !first && r2() < 0.45;
      if (rule) gap += 0.9 * xh;
      if (r.cont) gap = (2.2 + 0.3 * r2()) * xh;
      // never closer than the measured ink allows (the line above's descenders, this line's ascenders)
      let baseY = first ? colTop + r.up * xh : y + Math.max(gap, (prev.down + r.up + 0.35) * xh);
      // a heading never ends a column: if it and the line after it do not both fit, it starts the next one
      const need = r.down * xh + (r.role === 'heading' && rows[i + 1] ? 2.8 * xh : 0);
      let startCol = first;
      if (baseY + need > area.y + area.h) {
        if (col + 1 >= cols) return { fits: false };
        col++;
        baseY = colTop + r.up * xh;
        drift = 0;
        startCol = true;
      }
      const colX = area.x + col * (colW + gutter);
      // each line starts a little off the last (a slow walk, kept near the column's edge); headings a touch further left
      drift = Math.max(-0.4 * xh, Math.min(1.1 * xh, 0.6 * drift + 0.45 * xh * gauss(r2)));
      const x = colX + r.indent * xh + drift + (r.role === 'heading' ? -0.2 * xh : 0);
      if (rule && !startCol) {
        // halfway between the ink of the line above and the top of this one, so it never runs through either
        const ry = (y + prev.down * xh + baseY - r.up * xh) / 2;
        marks.push({ type: 'line', x1: colX - 0.3 * xh, y1: ry, x2: colX + (0.55 + 0.4 * r2()) * colW, y2: ry + 0.5 * xh * gauss(r2), curve: 0 });
      }
      // a heading now and then underlined (not one that already has a line over it); boxes and underlines are drawn round the
      // line's own ink once it is written (the writing climbs, so they cannot be placed from the plan)
      const wraps = rows[i + 1] && rows[i + 1].cont; // a heading on two lines is not underlined (the line would run through the second)
      const underline = r.role === 'heading' && fresh && !wraps && !(rule && !startCol) && r2() < 0.4;
      const ring = r.tag && fresh ? measure(r.tag).w * xh * r.scale : 0; // the width of the circled tag at the start of the line
      lines.push({ text: r.text, x, y: baseY, xh: xh * r.scale, role: r.role, w: r.w * xh, up: r.up * xh, down: r.down * xh, colRight: colX + colW, box: r.box, underline: underline && !ring, ring });
      y = baseY;
      prev = r;
      first = false;
    }
    return { fits: true, xh, columns: cols, lines, marks };
  };
  const orders = opts.columns === 1 ? [1] : opts.columns === 2 ? [2] : [1, 2];
  // the size they aim for, in one column if it fits, else two; only then smaller, a quarter point at a time, as they cram
  for (let xh = want; xh >= least - 1e-9; xh -= 0.25) {
    for (const cols of orders) {
      if (cols === 1 && xh < want && orders.length > 1) continue; // shrink only once two columns are in use
      const got = tryLayout(xh, cols);
      if (got.fits) return got;
    }
  }
  const last = tryLayout(least, orders[orders.length - 1]);
  return last.fits ? last : Object.assign(tryLayoutLoose(), { fits: false });
  function tryLayoutLoose() {
    return { xh: least, columns: orders[orders.length - 1], lines: [], marks: [] };
  }
}

/** The page area to write in: the whole page inside the margins unless the spec says x, y, width, height. */
function areaOf(spec, size) {
  const n = (v) => Number.isFinite(Number(v)) && v !== null && v !== '';
  const x = n(spec.x) ? Number(spec.x) : MARGIN;
  const y = n(spec.y) ? Number(spec.y) : MARGIN + 6;
  return { x, y, w: n(spec.width) ? Number(spec.width) : size.w - MARGIN - x, h: n(spec.height) ? Number(spec.height) : size.h - MARGIN - y };
}

module.exports = { rowsOf, wrapRows, plan, areaOf, rngOf };
