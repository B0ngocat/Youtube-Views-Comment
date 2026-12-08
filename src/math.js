/*
 * Math mode: lays out TeX-style input (x^2, x_1, \frac{a}{b}, \sqrt{x}, \lim_{x \to 0}, \int_0^1,
 * \sum_{i=1}^n, brackets that stretch to fit) using the writer's own letters and symbols.
 * A symbol the writer has not written yet is drawn as a plain hand-wobbled stand-in.
 *
 * Boxes are in engine units: x from 0, y up from the baseline, x-height = 1.
 */
(function (root) {
  'use strict';

  const G = typeof require !== 'undefined' ? require('./geometry') : root.HW.geometry;
  const Y = typeof require !== 'undefined' ? require('./synth') : root.HW.synth;
  const Gl = typeof require !== 'undefined' ? require('./glyphs') : root.HW.glyphs;

  // ---- reading the input ----------------------------------------------------------------------

  // TeX names for symbols: the character each one is. The writer's own symbol is used if they wrote one (an operator needs two
  // samples), and otherwise one with a clean drawing in glyphs.js is drawn. Greek letters and the like have no drawing: they
  // are the writer's own or reported as missing, never faked.
  const COMMANDS = {
    // arrows and relations
    to: '→', rightarrow: '→', longrightarrow: '→', Rightarrow: '⇒', Longrightarrow: '⇒', implies: '⇒', leftarrow: '←', gets: '←',
    longleftarrow: '←', Leftarrow: '⇐', Longleftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔', Longleftrightarrow: '⇔', iff: '⇔', mapsto: '↦',
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝', ll: '≪', gg: '≫',
    perp: '⊥', parallel: '∥', angle: '∠', triangle: '△',
    // sets and logic
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃',
    therefore: '∴', because: '∵', neg: '¬', lnot: '¬', land: '∧', wedge: '∧', lor: '∨', vee: '∨',
    // operators and dots
    pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷', ast: '*', circ: '∘', bullet: '•', ldots: '…', dots: '…', cdots: '⋯', degree: '°',
    // the rest
    infty: '∞', partial: '∂', nabla: '∇',
    // Greek
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  };
  // a mark over what is in the braces: \bar{x}, \vec{v}, \hat{x}, \dot{x}, \ddot{x}, \tilde{x}
  const OVER = { bar: 'bar', overline: 'bar', vec: 'vec', hat: 'hat', widehat: 'hat', dot: 'dot', ddot: 'ddot', tilde: 'tilde', widetilde: 'tilde' };
  const FRACTIONS = new Set(['frac', 'dfrac', 'tfrac']);
  const TEXT_COMMANDS = new Set(['text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mbox', 'operatorname']);
  // widths, in x-heights, of the spaces TeX has names for (a plain space between things is ignored, as in TeX)
  const SPACES = { ' ': 0.8, ',': 0.45, ';': 0.6, ':': 0.5, quad: 1.2, qquad: 2.4 };
  const spaceOf = (k) => (Object.prototype.hasOwnProperty.call(SPACES, k) ? SPACES[k] : undefined);
  const WORDS = new Set(['sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'ker', 'gcd', 'mod', 'arg', 'deg']);
  const RELATIONS = new Set(['=', '<', '>', '≤', '≥', '≠', '≈', '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '∈', '∉', '⊂', '⊆', '≡', '∼', '∝', '≪', '≫', '⊥', '∥']);
  const BINARY = new Set(['+', '-', '×', '÷', '±', '∓', '·', '*', '∘', '∪', '∩', '∧', '∨']);
  // One quick sample of these tends to look like a scribble, so wait for two before using the writer's own
  const OPERATORS = new Set(['+', '-', '=', '<', '>', '≤', '≥', '≠', '≈', '±', '∓', '×', '÷', '·', '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '∈', '∉', '⊂', '⊆', '∪', '∩', '∘', '∼', '≡', '∝', '≪', '≫', '⋯']);
  const OPEN = new Set(['(', '[', '{']);
  const CLOSE = new Set([')', ']', '}']);

  function tokenize(src) {
    const s = src.replace(/\r/g, '').replace(/->/g, '→').replace(/<=/g, '≤').replace(/>=/g, '≥').replace(/!=/g, '≠').replace(/\+-/g, '±');
    const out = [];
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '\n') {
        out.push({ k: 'nl' });
        i++;
      } else if (/[ \t]/.test(c)) {
        while (i < s.length && /[ \t]/.test(s[i])) i++;
        out.push({ k: 'sp' });
      } else if (c === '\\') {
        if (s[i + 1] === '\\') {
          // \\> : the next piece goes beside this row, not under it (side working, as the owner writes it)
          if (s[i + 2] === '>') out.push({ k: 'nl', side: true });
          else out.push({ k: 'nl' });
          i += s[i + 2] === '>' ? 3 : 2;
        } else if (/[A-Za-z]/.test(s[i + 1] || '')) {
          let j = i + 1;
          while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
          const name = s.slice(i + 1, j);
          i = j;
          if (TEXT_COMMANDS.has(name)) {
            // \text{some words}: the braces hold plain text, written as it is (spaces count, commands do not)
            let k = i;
            while (k < s.length && /[ \t]/.test(s[k])) k++;
            if (s[k] === '{') {
              let depth = 0;
              let e = k;
              for (; e < s.length; e++) {
                if (s[e] === '{') depth++;
                else if (s[e] === '}' && --depth === 0) break;
              }
              out.push({ k: 'text', v: s.slice(k + 1, e) });
              i = Math.min(s.length, e + 1);
              continue;
            }
          }
          if (name === 'prime') out.push({ k: 'prime' });
          else if (name === 'slash') out.push({ k: 'ch', v: '/', keep: true }); // a slash that stays a slash (a/b is stacked)
          else if (spaceOf(name) !== undefined) out.push({ k: 'gap', v: spaceOf(name) });
          else out.push({ k: 'cmd', v: name });
        } else if (spaceOf(s[i + 1]) !== undefined) {
          out.push({ k: 'gap', v: spaceOf(s[i + 1]) }); // "\ " is a space that stays, like \, and \;
          i += 2;
        } else if (s[i + 1] === '!' || i + 1 >= s.length) {
          i += 2;
        } else {
          out.push({ k: 'ch', v: s[i + 1] }); // \% \$ \{ and so on: the character itself
          i += 2;
        }
      } else if (c === '&') {
        out.push({ k: 'align' }); // f(x) &= ... \\ &= ...: the rows line up at their & (the = signs under each other)
        i++;
      } else if (c === '{' || c === '}' || c === '^' || c === '_') {
        out.push({ k: c });
        i++;
      } else if (c === '√' || c === '∛') {
        out.push({ k: 'cmd', v: c === '√' ? 'sqrt' : 'cbrt' });
        i++;
      } else if (c === "'") {
        out.push({ k: 'prime' }); // y' is a y with a prime over it, not a word with an apostrophe in it
        i++;
      } else if (/[A-Za-z0-9.]/.test(c)) {
        let j = i;
        while (j < s.length && /[A-Za-z0-9.]/.test(s[j])) j++;
        const word = s.slice(i, j);
        const root = /^(sqrt|cbrt|cubert|cuberoot)(\d[\d.]*)?$/i.exec(word); // typed as words: sqrt(x), cubert 8
        if (root) {
          out.push({ k: 'cmd', v: root[1].toLowerCase() === 'sqrt' ? 'sqrt' : 'cbrt' });
          if (root[2]) out.push({ k: 'run', v: root[2] });
        } else out.push({ k: 'run', v: word });
        i = j;
      } else {
        out.push({ k: 'ch', v: c });
        i++;
      }
    }
    return out;
  }

  /**
   * a/b typed on one line, written the way the writer does it by hand: stacked (x/2, 1/x, dy/dx, -4/e^2, (x+1)/(x-1), 5π/6).
   * Each side is what is stuck to the slash: numbers, letters, a root, a fraction, and brackets (dropped when one pair holds the
   * whole side, kept for f(x)). Not in exponents (x^{-1/3} stays on its line, as people write it), and \slash is a slash that stays.
   */
  function stackSlashes(nodes) {
    const isOrd = (n) => n && (n.t === 'run' || n.t === 'group' || n.t === 'sqrt' || n.t === 'frac' || n.t === 'over' || (n.t === 'sym' && !RELATIONS.has(n.c) && !BINARY.has(n.c) && !OPEN.has(n.c) && !CLOSE.has(n.c) && !/[,;:/!?]/.test(n.c) && n.c !== '|'));
    const deep = (n) => {
      if (n.t === 'group') n.a = stackSlashes(n.a);
      else if (n.t === 'frac') {
        n.a = stackSlashes(n.a);
        n.b = stackSlashes(n.b);
      } else if (n.t === 'sqrt') n.a = stackSlashes(n.a);
      return n;
    };
    const out = nodes.map(deep);
    const match = (k, dir) => {
      // the index of the bracket that pairs with the one at k (dir -1: k is a close, look left; +1: k is an open, look right)
      let depth = 0;
      for (let j = k; j >= 0 && j < out.length; j += dir) {
        const c = out[j].t === 'sym' ? out[j].c : '';
        if ((dir < 0 ? CLOSE : OPEN).has(c)) depth++;
        else if ((dir < 0 ? OPEN : CLOSE).has(c) && --depth === 0) return j;
      }
      return -1;
    };
    const strip = (side) => {
      if (side.length >= 2 && side[0].t === 'sym' && OPEN.has(side[0].c) && !side[side.length - 1].sup && side[side.length - 1].t === 'sym' && CLOSE.has(side[side.length - 1].c)) {
        let depth = 0;
        for (let j = 0; j < side.length; j++) {
          const c = side[j].t === 'sym' ? side[j].c : '';
          if (OPEN.has(c)) depth++;
          else if (CLOSE.has(c) && --depth === 0) return j === side.length - 1 ? side.slice(1, -1) : side;
        }
      }
      return side;
    };
    for (let k = 1; k < out.length - 1; k++) {
      const sl = out[k];
      if (sl.t !== 'sym' || sl.c !== '/' || sl.keep || sl.sup || sl.sub) continue;
      // the left side, leftwards from the slash
      let lo = k;
      for (let j = k - 1; j >= 0; ) {
        if (j < k - 1 && out[j + 1].sp) break;
        const n = out[j];
        if (n.t === 'sym' && CLOSE.has(n.c)) {
          const o = match(j, -1);
          if (o < 0) break;
          lo = o;
          j = o - 1;
        } else if (isOrd(n)) {
          lo = j;
          j--;
        } else break;
      }
      // the right side
      let hi = k;
      for (let j = k + 1; j < out.length; ) {
        if (j > k + 1 && out[j].sp) break;
        const n = out[j];
        if (n.t === 'sym' && OPEN.has(n.c)) {
          // a bracket right after the slash, or after a function name: g(x). After a number it is a product: 1/2(x+1) is half of (x+1)
          const prev = out[j - 1];
          if (j > k + 1 && !(prev.t === 'run' && /[A-Za-z]$/.test(prev.s))) break;
          const c = match(j, 1);
          if (c < 0) break;
          hi = c;
          j = c + 1;
        } else if (isOrd(n)) {
          hi = j;
          j++;
        } else break;
      }
      if (lo === k || hi === k) continue;
      const frac = { t: 'frac', a: strip(out.slice(lo, k)), b: strip(out.slice(k + 1, hi + 1)) };
      if (out[lo].sp) frac.sp = true;
      out.splice(lo, hi - lo + 1, frac);
      k = lo;
    }
    return out;
  }

  /** Tokens -> lines of nodes. A node is {t, ...} with optional .sup / .sub (each a node list). */
  function parse(src, opts) {
    const o = opts || {};
    const toks = tokenize(src);
    const unknown = new Set(); // commands that are not supported: they are reported, not written out as words
    let i = 0;

    function skipSpace() {
      while (i < toks.length && toks[i].k === 'sp') i++;
    }

    function group() {
      // expects toks[i] to be '{'
      i++;
      const nodes = seq(true);
      if (i < toks.length && toks[i].k === '}') i++;
      return nodes;
    }

    function arg() {
      skipSpace();
      if (i < toks.length && toks[i].k === '{') return group();
      const a = atom(true);
      return a ? [a] : [];
    }

    // parsing can be limited to the tokens before `end`, for sqrt(...) and \sqrt[3]{...}
    let end = Infinity;
    function until(close) {
      // tokens up to the matching close bracket, parsed as a row; leaves i after it
      let depth = 0;
      let j = i;
      for (; j < toks.length; j++) {
        if (toks[j].k === 'ch' && toks[j].v === (close === ')' ? '(' : '[')) depth++;
        else if (toks[j].k === 'ch' && toks[j].v === close && depth-- === 0) break;
      }
      const saved = end;
      end = j;
      const nodes = seq(false);
      end = saved;
      i = Math.min(toks.length, j + 1);
      return nodes;
    }

    function atom(noScripts) {
      skipSpace();
      const t = toks[i];
      if (!t || i >= end || t.k === '}' || t.k === 'nl') return null;
      let n = null;
      if (t.k === 'gap') {
        i++;
        return { t: 'gap', w: t.v };
      } else if (t.k === 'align') {
        i++;
        return { t: 'align' };
      } else if (t.k === 'text') {
        i++;
        n = { t: 'text', s: t.v };
      } else if (t.k === '{') {
        n = { t: 'group', a: group() };
      } else if (t.k === 'run') {
        i++;
        n = { t: 'run', s: t.v };
      } else if (t.k === 'ch') {
        i++;
        n = t.keep ? { t: 'sym', c: t.v, keep: true } : { t: 'sym', c: t.v };
      } else if (t.k === 'cmd') {
        i++;
        if (FRACTIONS.has(t.v)) {
          const a = arg();
          const b = arg();
          n = { t: 'frac', a, b };
        } else if (t.v === 'sqrt' || t.v === 'cbrt') {
          let idx = t.v === 'cbrt' ? [{ t: 'run', s: '3' }] : null;
          skipSpace();
          if (!idx && toks[i] && toks[i].k === 'ch' && toks[i].v === '[') {
            i++;
            idx = until(']');
            skipSpace();
          }
          let body;
          if (toks[i] && toks[i].k === 'ch' && toks[i].v === '(') {
            i++;
            body = until(')'); // sqrt(x + 1)
          } else body = arg();
          n = { t: 'sqrt', a: body, idx };
        } else if (t.v === 'int' || t.v === 'sum' || t.v === 'prod') {
          n = { t: 'big', c: t.v === 'int' ? '∫' : t.v === 'sum' ? '∑' : '∏' };
        } else if (t.v === 'left' || t.v === 'right') {
          skipSpace();
          const f = toks[i];
          if (f && f.k === 'ch') i++;
          return f && f.k === 'ch' && f.v !== '.' ? { t: 'sym', c: f.v } : atom();
        } else if (Object.prototype.hasOwnProperty.call(OVER, t.v)) {
          n = { t: 'over', k: OVER[t.v], a: arg() };
        } else if (WORDS.has(t.v)) {
          n = { t: 'run', s: t.v };
        } else if (Object.prototype.hasOwnProperty.call(COMMANDS, t.v)) {
          n = { t: 'sym', c: COMMANDS[t.v] };
        } else {
          unknown.add(t.v); // not supported: say so, and write nothing for it
          return null;
        }
      } else if (t.k === 'prime') {
        i++;
        n = { t: 'sym', c: '\u2032' }; // a prime with nothing before it
      } else if (t.k === '^' || t.k === '_') {
        n = { t: 'group', a: [] }; // a script with nothing before it
      } else {
        i++;
        return atom(noScripts);
      }
      // scripts: x^2, x_1, x_i^2 (the argument of a script does not take scripts of its own: _0^1)
      while (!noScripts) {
        const save = i;
        skipSpace();
        const nx = toks[i];
        if (nx && nx.k === 'prime' && !n.sup && n.t !== 'sym') {
          i++;
          n.primes = (n.primes || 0) + 1; // y', f'': marks over the top right of what came before
        } else if (nx && nx.k === '^' && !n.sup) {
          i++;
          n.sup = arg();
        } else if (nx && nx.k === '_' && !n.sub) {
          i++;
          n.sub = arg();
        } else {
          i = save;
          break;
        }
      }
      return n;
    }

    function seq(inGroup) {
      const out = [];
      for (;;) {
        const spaced = i < toks.length && toks[i].k === 'sp'; // a typed space: kept between words, see keptSpace
        skipSpace();
        const t = toks[i];
        if (!t || i >= end || t.k === 'nl' || (inGroup && t.k === '}')) break;
        if (t.k === '}') {
          i++;
          continue;
        }
        const a = atom();
        if (a) {
          if (spaced && out.length) a.sp = true;
          out.push(a);
        }
      }
      return out;
    }

    const lines = [];
    let side = false;
    for (;;) {
      const ln = o.stack === false ? seq(false) : stackSlashes(seq(false));
      if (side) ln.side = true;
      lines.push(ln);
      side = false;
      if (i < toks.length && toks[i].k === 'nl') {
        side = !!toks[i].side;
        i++;
      } else break;
    }
    lines.unknown = Array.from(unknown);
    return lines;
  }

  // ---- boxes ----------------------------------------------------------------------------------

  const clone = (strokes, dx, dy, sx, sy) =>
    strokes.map((s) => ({
      taperStart: s.taperStart,
      taperEnd: s.taperEnd,
      pts: s.pts.map((p) => ({ x: dx + p.x * sx, y: dy + p.y * sy, w: p.w })),
    }));

  function measure(strokes) {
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

  /** A box from strokes: shifted so the ink starts at x = 0. */
  function boxOf(strokes, minUp, minDown) {
    if (!strokes.length) return { w: 0, up: minUp || 0, down: minDown || 0, strokes: [] };
    const m = measure(strokes);
    const moved = clone(strokes, -m.minX, 0, 1, 1);
    return { w: m.maxX - m.minX, up: Math.max(minUp || 0, m.maxY), down: Math.max(minDown || 0, -m.minY), strokes: moved };
  }

  const place = (into, box, dx, dy) => {
    for (const s of clone(box.strokes, dx, dy, 1, 1)) into.push(s);
  };

  // ---- the layout engine ----------------------------------------------------------------------

  function createEngine(style, rng, opts) {
    const messiness = opts.messiness;
    // wordReuse: a word the writer recorded (dy, dx, x, 12) is written back from their own strokes, as in plain text
    const ctx = { variation: opts.variation, messiness, usage: new Map(), missing: new Set(), substituted: new Set(), glyphs: true, standIns: new Set(), rhythm: true, wordReuse: opts.wordReuse, wordUse: new Map(), ids: [], runs: [], runNo: 0, scrawl: Math.max(0, Math.min(1, Number(opts.scrawl) || 0)), scrawlBig: opts.scrawlBig }; // ids: the examples written, in order (a redo compares them)
    // In math every symbol is written on its own, so the writer's single letters are the right examples, more than in words:
    // neatness a quarter higher (0.75 at the default). Without it a t in "3t" came from a word and read as an r (a blind test).
    ctx.neat = 4 * Math.min(1, (opts.neatness === undefined ? 0.5 : Number(opts.neatness) || 0) + 0.25);
    Y.remember(ctx, opts.memory); // what earlier answers on the page used (synth.remember)
    const sample = Y.synthWord(style, 'x', G.mulberry32(1), { variation: 0, messiness: 0, usage: new Map(), missing: new Set(), rhythm: true });
    const ws = sample ? sample.strokes.flatMap((s) => s.pts.map((p) => p.w)).sort((a, b) => a - b) : [1.2];
    const PEN = ws[ws.length >> 1] || 1.2;

    /** The writer's own writing of `text`, scaled by sc. */
    function written(text, sc) {
      // redo: opts.runSet = {pins, take} by run number (the order of calls to this function). synthWord takes ONE number from the shared
      // rng whatever it draws, and this function takes one gaussian after it, so pinning or retaking one run moves no other run's stream.
      const k = ctx.runNo++;
      const rs = opts.runSet;
      const w = Y.synthWord(style, text, rng, ctx, rs && rs.pins ? rs.pins[k] || null : null, rs && rs.take ? rs.take[k] || 0 : 0);
      if (!w) return null;
      const ids = w.choices.map((c) => c.unit.id);
      ctx.runs[k] = { text, pins: w.pins, ids };
      for (const id of ids) ctx.ids.push(id);
      const jitter = 1 + 0.03 * messiness * G.gaussian(rng);
      return boxOf(clone(w.strokes, 0, 0, sc * jitter, sc * jitter));
    }

    /** A drawn stand-in: polylines in engine units, densified, smoothed and wobbled like handwriting. */
    function drawn(polys, sc) {
      const strokes = [];
      for (const poly of polys) {
        const pts = [];
        for (let i = 0; i < poly.length - 1; i++) {
          const a = poly[i];
          const b = poly[i + 1];
          const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.04));
          for (let k = 0; k < n; k++) pts.push({ x: a[0] + ((b[0] - a[0]) * k) / n, y: a[1] + ((b[1] - a[1]) * k) / n, w: PEN });
        }
        const last = poly[poly.length - 1];
        pts.push({ x: last[0], y: last[1], w: PEN });
        strokes.push({ pts: pts.length >= 5 ? G.smooth(pts, 2, ['w']) : pts, taperStart: 0.12, taperEnd: 0.12 });
      }
      Y.deform(strokes, rng, messiness, false);
      return boxOf(clone(strokes, 0, 0, sc, sc));
    }

    const line = (x0, y0, x1, y1) => [[x0, y0], [x1, y1]];

    /** Hand-drawn glyphs for symbols the writer has not written (the drawings are in glyphs.js). */
    function standIn(c, sc, up, down) {
      const p = Gl.polys(c, up, down);
      return p ? drawn(p, sc) : null;
    }

    // Where the middle of a digit is. An operator written on its own sits wherever the writer put it on the pad (a + at the
    // height of the top of an x, a minus near the top of a digit), which in a line of digits looks like it is floating,
    // so operators are centred on the middle of the writer's digits.
    const digitHeights = [];
    for (const d of '0123456789') for (const u of (style.byChar.get(d) || []).slice(0, 6)) if (u.strokes.length) digitHeights.push(u.box.maxY - u.box.minY);
    digitHeights.sort((a, b) => a - b);
    const DIGIT = digitHeights.length >= 3 ? digitHeights[digitHeights.length >> 1] : 1.7;
    const AXIS = 0.45 * DIGIT;

    /**
     * A bracket written on its own (the Symbols round) is as tall as the writer made it on the pad: in the user's data 2.6 x-heights
     * from above an f to well under the line, so f(x) and (x+4)(3x-2) wore brackets twice the height of their own on paper (about
     * 1.2 digits). It is brought down to that, centred where digits are; anything taller inside still stretches it (fence).
     */
    function tameBracket(box, sc) {
      const m = measure(box.strokes);
      const h = m.maxY - m.minY;
      const want = 1.2 * DIGIT * sc;
      if (!(h > want * 1.05)) return box;
      const k = want / h;
      const kx = Math.sqrt(k);
      const top = AXIS * sc + want / 2;
      return boxOf(box.strokes.map((st) => ({ taperStart: st.taperStart, taperEnd: st.taperEnd, pts: st.pts.map((p) => ({ x: (p.x - m.minX) * kx, y: top - (m.maxY - p.y) * k, w: p.w })) })));
    }

    /** The box of an operator moved up or down so its middle is on the axis. */
    function onAxis(box, sc) {
      if (!box || !box.strokes.length) return box;
      const m = measure(box.strokes); // the ink itself: box.down cannot say that a symbol floats wholly above the baseline
      const shift = AXIS * sc - (m.minY + m.maxY) / 2;
      return Math.abs(shift) < 0.02 * sc ? box : boxOf(clone(box.strokes, 0, shift, 1, 1));
    }

    // The size of the writer's own +, in x-heights (the larger side of its ink box), or null: a drawn x is sized to it, because the
    // stand-in on its own (0.7 x-heights) came out visibly smaller than the + and = around it and read as a dot or a letter x.
    const plusSizes = (style.byChar.get('+') || []).filter((u) => u.strokes.length).map((u) => Math.max(u.box.maxX - u.box.minX, u.box.maxY - u.box.minY));
    plusSizes.sort((a, b) => a - b);
    const PLUS = plusSizes.length ? plusSizes[plusSizes.length >> 1] : null;

    /** A drawn x as big as the writer's + (its arms on the diagonals of a box 0.85 of the +), and never under 0.8 x-heights. */
    function likePlus(box, sc) {
      const m = measure(box.strokes);
      const size = Math.max(m.maxX - m.minX, m.maxY - m.minY);
      const want = Math.min(1.6, Math.max(0.8, PLUS ? 0.85 * PLUS : 0.8)) * sc;
      if (!(size > 0) || Math.abs(want - size) < 0.02 * sc) return box;
      const k = want / size;
      const cy = (m.minY + m.maxY) / 2;
      return boxOf(box.strokes.map((s) => ({ taperStart: s.taperStart, taperEnd: s.taperEnd, pts: s.pts.map((p) => ({ x: (p.x - m.minX) * k, y: cy + (p.y - cy) * k, w: p.w })) })));
    }

    /** A comma hangs from the line: its top a little over the baseline, the rest under it (one cut from a word can sit high). */
    function hang(box, sc) {
      const m = measure(box.strokes);
      const shift = Math.min(0, 0.18 * sc - m.maxY);
      return Math.abs(shift) < 0.02 * sc ? box : boxOf(clone(box.strokes, 0, shift, 1, 1));
    }

    /** A box for a single symbol: the writer's own if they have written it, else a stand-in. */
    // A union the writer never wrote on its own is the capital U they write for it on paper ("(-inf, -1] U [1, inf)"): the clean drawn
    // one looked machine-made next to their brackets. Their own U, from their samples, at the size they write it.
    const ASIS = { '\u222a': 'U' };

    function symbol(c, sc, up, down) {
      const have = style.byChar.get(c);
      const own = !(have && have.length) && ASIS[c] && (style.byChar.get(ASIS[c]) || []).length ? ASIS[c] : null;
      if (own) return onAxis(written(own, sc), sc);
      const mine = have && have.length >= (OPERATORS.has(c) ? 2 : 1) ? written(c, sc) : null;
      if (mine) return OPERATORS.has(c) ? onAxis(mine, sc) : OPEN.has(c) || CLOSE.has(c) ? tameBracket(mine, sc) : c === ',' || c === ';' ? hang(mine, sc) : mine;
      let stand = standIn(c, sc, up, down);
      if (stand && c === '×') stand = likePlus(stand, sc);
      if (stand) {
        ctx.standIns.add(c);
        const placed = OPERATORS.has(c) ? onAxis(stand, sc) : stand;
        placed.stand = true; // drawn, not the writer's own
        return placed;
      }
      ctx.missing.add(c);
      return null;
    }

    /** A bracket stretched to cover content from -down up to up (in this box's own scale). */
    function fence(c, sc, up, down) {
      const natural = symbol(c, sc);
      if (!natural) return null;
      const wantUp = up + 0.2 * sc;
      const wantDown = down + 0.2 * sc;
      if (natural.up >= wantUp - 0.05 && natural.down >= wantDown - 0.05) return natural;
      if (natural.stand) return standIn(c, 1, wantUp, wantDown);
      // the writer's own bracket, stretched
      const sy = (wantUp + wantDown) / (natural.up + natural.down);
      const sx = Math.min(1.5, Math.sqrt(sy));
      const strokes = natural.strokes.map((s) => ({
        taperStart: s.taperStart,
        taperEnd: s.taperEnd,
        pts: s.pts.map((p) => ({ x: p.x * sx, y: (p.y + natural.down) * sy - wantDown, w: p.w })),
      }));
      return { w: natural.w * sx, up: wantUp, down: wantDown, strokes };
    }

    // the writer's own room round =, + and brackets (style.mathGaps), with a little hand-to-hand variation from a stream of its own,
    // so the letters drawn are the same as without it (the layout's rng is not touched)
    const gaps = style.mathGaps || null;
    const grng = gaps ? G.mulberry32(((Number(opts.seed) || 1) ^ 0x5bd1e995) >>> 0) : null;
    return { ctx, written, drawn, standIn, symbol, fence, PEN, line, gaps, grng };
  }

  function layoutNodes(E, nodes, sc) {
    const items = [];
    for (const n of nodes) {
      const it = layoutAtom(E, n, sc);
      if (!it) continue;
      if (n.sp) it.sp = true;
      if (n.t === 'run' || n.t === 'text') it.word = n.s;
      items.push(it);
    }
    // brackets stretch to what is inside them
    const stack = [];
    items.forEach((it, idx) => {
      if (it.kind === 'open') stack.push(idx);
      else if (it.kind === 'close' && stack.length) {
        const o = stack.pop();
        let up = 0;
        let down = 0;
        for (let k = o + 1; k < idx; k++) {
          up = Math.max(up, items[k].box.up);
          down = Math.max(down, items[k].box.down);
        }
        if (up > 1.4 * sc || down > 0.5 * sc) {
          const a = E.fence(items[o].c, sc, up, down);
          const b = E.fence(it.c, sc, up, down);
          // a stretched bracket keeps its exponent: (4x^2 - x)^{1/5} lost the 1/5 when the brackets grew around the x^2
          if (a) items[o].box = items[o].box.parts ? attachScripts(E, items[o].n, a, sc, items[o].box.parts) : a;
          if (b) it.box = it.box.parts ? attachScripts(E, it.n, b, sc, it.box.parts) : b;
        }
      }
    });
    return items;
  }

  function gapBetween(a, b, atStart, E) {
    if (!a) return 0;
    const unary = b.c === '-' && (atStart || a.kind === 'open' || a.kind === 'rel' || a.kind === 'bin');
    if (a.kind === 'gap' || b.kind === 'gap') return 0; // a space that was asked for is the whole gap
    const kept = keptSpace(a, b, unary);
    if (kept !== null) return kept;
    const own = E && E.gaps ? ownGap(E, a, b, unary) : null;
    if (own !== null) return own;
    if (a.kind === 'rel' || b.kind === 'rel') return 0.7;
    if (a.kind === 'bin' && !(a.unary)) return 0.45;
    if (b.kind === 'bin' && !unary) return 0.45;
    if (a.kind === 'open' || b.kind === 'close') return 0.05;
    if (a.kind === 'punct') return 0.4;
    if (b.kind === 'punct') return 0.12; // at 0.04 the writer's short comma stood against the foot of a 1 and read as part of it
    if (a.kind === 'big' || b.kind === 'big') return 0.15;
    if (a.kind === 'frac' || b.kind === 'frac' || a.kind === 'sqrt' || b.kind === 'sqrt') return 0.2;
    if (a.kind === 'run' && b.kind === 'run') return 0.3;
    return 0.12;
  }

  /**
   * A space typed between two things that are not operators is kept. TeX drops every plain space, which is right for a typesetter
   * and wrong for a hand: "discont at x = -2" came out "discontatx=-2" and "f(3) = 0, f(7) = 2" as "f(3)=0,f(7)=2" (the comma
   * read as part of the 0). Round = + - and inside brackets the usual spacing stays. A word (two or more letters, not sin or ln)
   * on either side gets a word gap, a comma a clear gap, anything else ("x dx", "sin x") a small one. null: not a kept space.
   */
  const isWord = (s) => typeof s === 'string' && s.trim().split(/\s+/).some((w) => /^[A-Za-z]{2,}$/.test(w) && !WORDS.has(w));
  function keptSpace(a, b, unary) {
    if (!b.sp) return null;
    if (a.kind === 'rel' || a.kind === 'open' || (a.kind === 'bin' && !a.unary)) return null;
    if (b.kind === 'rel' || b.kind === 'close' || b.kind === 'punct' || (b.kind === 'bin' && !unary)) return null;
    if (a.kind === 'punct') return 0.75;
    if (isWord(a.word) || isWord(b.word)) return 0.95;
    return 0.45;
  }

  /**
   * The gap the writer leaves between two items, when their own equations say (style.mathGaps), else null for the fixed numbers.
   * Each gap varies by about +-15% (a hand never spaces twice the same).
   */
  function ownGap(E, a, b, unary) {
    const g = E.gaps;
    let v = null;
    if ((a.kind === 'rel' || b.kind === 'rel') && g.rel !== undefined) v = g.rel;
    else if (((a.kind === 'bin' && !a.unary) || (b.kind === 'bin' && !unary)) && g.bin !== undefined) v = g.bin;
    else if ((a.kind === 'open' || b.kind === 'close') && g.inner !== undefined) v = g.inner;
    else if (b.kind === 'open' && a.kind !== 'bin' && a.kind !== 'rel' && g.outer !== undefined) v = g.outer;
    if (v === null) return null;
    return v * (1 + 0.3 * (E.grng() - 0.5));
  }

  /** Lay items left to right on one baseline. Returns a box. */
  function row(E, nodes, sc) {
    const all = layoutNodes(E, nodes, sc);
    // an & takes no room and is not a neighbour: it only says where this row lines up with the others (alignX: the left edge of
    // what follows it, after its gap)
    const marks = new Set();
    const items = [];
    for (const it of all) {
      if (it.kind === 'align') marks.add(items.length);
      else items.push(it);
    }
    const out = [];
    let x = 0;
    let up = 0;
    let down = 0;
    let alignX;
    items.forEach((it, i) => {
      const prev = items[i - 1];
      if (prev && prev.kind === 'bin' && prev.c === '-' && (i === 1 || (items[i - 2] && ['open', 'rel', 'bin'].includes(items[i - 2].kind)))) prev.unary = true;
      x += gapBetween(prev, it, i === 0, E) * sc;
      if (marks.has(i) && alignX === undefined) alignX = x;
      place(out, it.box, x, it.dy || 0);
      x += it.box.w;
      up = Math.max(up, it.box.up + (it.dy || 0));
      down = Math.max(down, it.box.down - (it.dy || 0));
    });
    if (marks.has(items.length) && alignX === undefined) alignX = x; // an & at the very end
    return alignX === undefined ? { w: x, up, down, strokes: out } : { w: x, up, down, strokes: out, alignX };
  }

  /**
   * A box with its superscript, subscript and primes. `pre` is the `parts` of an earlier call for the same node: the scripts as they
   * were drawn then, placed again on a new base (a bracket that has since been stretched), so nothing is drawn twice.
   */
  function attachScripts(E, n, box, sc, pre) {
    if (!n.sup && !n.sub && !n.primes) return box;
    const out = [];
    place(out, box, 0, 0);
    // measured on the owner's homework: an exponent's digits are about the height of an x (0.55 to 0.6 of a full digit), not 0.7
    const ssc = sc * 0.6;
    const sup = pre ? pre.sup : n.sup ? row(E, n.sup, ssc) : null;
    const sub = pre ? pre.sub : n.sub ? row(E, n.sub, sc * 0.65) : null;
    const primes = pre ? pre.primes : [];
    let x = box.w + 0.05 * sc;
    let w = box.w;
    let up = box.up;
    let down = box.down;
    if (n.primes) {
      // y' and f'': a slanted stroke over the top right of the letter, whatever height the writer's own apostrophe has. Clear of the
      // letter and of each other, and long enough to read as a prime: short ticks close together read as the dot of an i ("f''" as "fi").
      const top = Math.max(box.up, sc); // the top of the letter, and at least the x-height
      const foot = Math.max(0.95 * sc, top - 0.42 * sc);
      x += 0.08 * sc;
      for (let k = 0; k < n.primes; k++) {
        const pr = pre ? primes[k] : E.drawn([[[0.1, 0.62], [0.02, 0.0]]], sc);
        if (!pre) primes.push(pr);
        place(out, pr, x, foot);
        x += pr.w + 0.16 * sc;
        w = Math.max(w, x);
      }
      up = Math.max(up, foot + 0.64 * sc);
      x += 0.02 * sc;
    }
    if (sup) {
      // the foot of an exponent at about the top of a small letter, and a little to its right: at 0.6 the 2 of x^2 and the x of e^x
      // sat against the letter's shoulder and read as "x2" and "ex"
      const base = Math.max(0.85 * sc, box.up - 0.4 * sc);
      if (!n.primes) x += 0.07 * sc;
      place(out, sup, x, base);
      w = Math.max(w, x + sup.w);
      up = Math.max(up, base + sup.up);
    }
    if (sub) {
      const base = -Math.max(0.3 * sc, box.down * 0.6 + 0.15 * sc);
      place(out, sub, x, base);
      w = Math.max(w, x + sub.w);
      down = Math.max(down, -base + sub.down);
    }
    return { w, up, down, strokes: out, parts: { sup, sub, primes } };
  }

  function layoutAtom(E, n, sc) {
    if (n.t === 'run') {
      const under = n.s === 'lim' && n.sub;
      let box = E.written(n.s, sc);
      if (!box) {
        for (const c of Array.from(n.s)) E.ctx.missing.add(c);
        return null;
      }
      if (under) {
        const lo = row(E, n.sub, sc * 0.7);
        const w = Math.max(box.w, lo.w);
        const out = [];
        place(out, box, (w - box.w) / 2, 0);
        place(out, lo, (w - lo.w) / 2, -box.down - 0.25 * sc - lo.up);
        return { kind: 'run', box: { w, up: box.up, down: box.down + 0.25 * sc + lo.up + lo.down, strokes: out } };
      }
      box = attachScripts(E, n, box, sc);
      return { kind: 'run', box };
    }
    if (n.t === 'over') {
      // a mark over what is in the braces
      const inner = row(E, n.a, sc);
      const w = Math.max(inner.w, 0.3 * sc);
      const y = inner.up + 0.2 * sc; // the mark's height, in this box's own scale
      const u = (v) => v / sc; // E.drawn takes polylines in x-heights and scales them
      const mid = w / 2;
      const shapes = {
        bar: [[[0, 0], [u(w), 0]]],
        vec: [[[0, 0], [u(w), 0]], [[u(w) - 0.2, 0.13], [u(w), 0], [u(w) - 0.2, -0.13]]],
        hat: [[[u(mid) - 0.17, -0.1], [u(mid), 0.14], [u(mid) + 0.17, -0.1]]],
        dot: [[[u(mid), 0], [u(mid) + 0.01, 0.02]]],
        ddot: [[[u(mid) - 0.12, 0], [u(mid) - 0.11, 0.02]], [[u(mid) + 0.12, 0], [u(mid) + 0.13, 0.02]]],
        tilde: [Array.from({ length: 12 }, (_, i) => [u(mid) - 0.25 + (0.5 * i) / 11, 0.1 * Math.sin((2 * Math.PI * i) / 11)])],
      };
      const mark = E.drawn(shapes[n.k] || shapes.bar, sc);
      const out = [];
      place(out, inner, (w - inner.w) / 2, 0);
      // E.drawn moves the ink to start at x = 0: put it back where it was drawn
      const left = Math.min(...(shapes[n.k] || shapes.bar).flat().map((p) => p[0])) * sc;
      place(out, mark, left, y);
      return { kind: 'run', box: attachScripts(E, n, { w, up: y + 0.25 * sc, down: inner.down, strokes: out }, sc) };
    }
    if (n.t === 'gap') return { kind: 'gap', box: { w: n.w * sc, up: 0, down: 0, strokes: [] } };
    if (n.t === 'align') return { kind: 'align', box: { w: 0, up: 0, down: 0, strokes: [] } };
    if (n.t === 'text') {
      // plain text inside math: each word written as a word, with word gaps between (and no operator spacing in "-int")
      const out = [];
      let x = /^\s/.test(n.s) ? 0.4 * sc : 0; // spaces at the ends of the braces are real: \text{ so }
      let up = 0;
      let down = 0;
      for (const w of n.s.split(/\s+/).filter(Boolean)) {
        const box = E.written(w, sc);
        if (!box) {
          for (const c of Array.from(w)) E.ctx.missing.add(c);
          continue;
        }
        if (out.length) x += 0.95 * sc; // a word gap: at 0.3 "disc ont at" read as one word
        place(out, box, x, 0);
        x += box.w;
        up = Math.max(up, box.up);
        down = Math.max(down, box.down);
      }
      if (!out.length) return null;
      if (/\s$/.test(n.s)) x += 0.4 * sc;
      return { kind: 'run', box: attachScripts(E, n, { w: x, up, down, strokes: out }, sc) };
    }
    if (n.t === 'sym') {
      const c = n.c;
      const kind = RELATIONS.has(c) ? 'rel' : BINARY.has(c) ? 'bin' : OPEN.has(c) ? 'open' : CLOSE.has(c) ? 'close' : c === ',' || c === ';' || c === ':' ? 'punct' : 'ord';
      let box = E.symbol(c, sc);
      if (!box) return null;
      box = attachScripts(E, n, box, sc);
      return { kind, c, box, n };
    }
    if (n.t === 'group') {
      const box = attachScripts(E, n, row(E, n.a, sc), sc);
      return { kind: 'run', box };
    }
    if (n.t === 'frac') {
      // A small fraction (1/2, 3/x, -4/3, 1/x^2) is written small: in the owner's homework the whole of a 1/2 is about one digit tall,
      // so each part is about 0.6 of the writing round it. A fraction with more in it (3x^2+6x over 2\sqrt{...}) is near full size.
      const small = (side) => side.length === 1 && ['run', 'sym'].includes(side[0].t) && String(side[0].s || side[0].c || '').length <= 2;
      const fs = sc * (small(n.a) && small(n.b) ? 0.62 : 0.85);
      const a = row(E, n.a, fs);
      const b = row(E, n.b, fs);
      const w = Math.max(a.w, b.w) + 0.3 * sc;
      const axis = 0.5 * sc;
      const gap = 0.22 * sc;
      const bar = E.drawn([E.line(0, 0, w / sc, 0.01)], sc);
      const out = [];
      place(out, bar, 0, axis);
      place(out, a, (w - a.w) / 2, axis + gap + a.down);
      place(out, b, (w - b.w) / 2, axis - gap - b.up);
      const box = { w, up: axis + gap + a.down + a.up, down: -(axis - gap - b.up) + b.down, strokes: out };
      return { kind: 'frac', box: attachScripts(E, n, box, sc) };
    }
    if (n.t === 'sqrt') {
      const inner = row(E, n.a, sc);
      const top = Math.max(inner.up, 1.0 * sc) + 0.25 * sc;
      const bottom = -(inner.down + 0.05 * sc);
      const h = top - bottom;
      const index = n.idx && n.idx.length ? row(E, n.idx, sc * 0.55) : null; // the 3 of a cube root, small at the hook
      const lead = index ? Math.max(0, index.w - 0.12 * sc) : 0;
      const rw = 0.55 * sc;
      const poly = [[0, bottom + 0.45 * h], [0.15 * sc, bottom + 0.55 * h], [0.32 * sc, bottom], [rw, top], [rw + inner.w + 0.2 * sc, top]];
      const rad = E.drawn([poly.map(([x, y]) => [x / sc, y / sc])], sc);
      const out = [];
      place(out, rad, lead, 0);
      place(out, inner, lead + rw + 0.08 * sc, 0);
      let boxUp = top;
      if (index) {
        const iy = bottom + 0.5 * h;
        place(out, index, 0, iy);
        boxUp = Math.max(top, iy + index.up);
      }
      const box = { w: lead + rw + inner.w + 0.2 * sc, up: boxUp, down: Math.max(inner.down, -bottom), strokes: out };
      return { kind: 'sqrt', box: attachScripts(E, n, box, sc) };
    }
    if (n.t === 'big') {
      const bsc = sc * (n.c === '∫' ? 1.15 : 1);
      const glyph = E.symbol(n.c, bsc);
      if (!glyph) return null;
      const out = [];
      place(out, glyph, 0, 0);
      let w = glyph.w;
      let up = glyph.up;
      let down = glyph.down;
      const lsc = sc * 0.65;
      const hi = n.sup ? row(E, n.sup, lsc) : null;
      const lo = n.sub ? row(E, n.sub, lsc) : null;
      if (n.c === '∫') {
        if (hi) {
          place(out, hi, glyph.w * 0.7, glyph.up - 0.5 * sc);
          w = Math.max(w, glyph.w * 0.7 + hi.w);
          up = Math.max(up, glyph.up - 0.5 * sc + hi.up);
        }
        if (lo) {
          place(out, lo, glyph.w * 0.15, -glyph.down - lo.up + 0.25 * sc);
          w = Math.max(w, glyph.w * 0.15 + lo.w);
          down = Math.max(down, glyph.down + lo.up + lo.down - 0.25 * sc);
        }
      } else {
        const width = Math.max(glyph.w, hi ? hi.w : 0, lo ? lo.w : 0);
        out.length = 0;
        place(out, glyph, (width - glyph.w) / 2, 0);
        if (hi) {
          place(out, hi, (width - hi.w) / 2, glyph.up + 0.2 * sc + hi.down);
          up = glyph.up + 0.2 * sc + hi.down + hi.up;
        }
        if (lo) {
          place(out, lo, (width - lo.w) / 2, -glyph.down - 0.2 * sc - lo.up);
          down = glyph.down + 0.2 * sc + lo.up + lo.down;
        }
        w = width;
      }
      return { kind: 'big', box: { w, up, down, strokes: out } };
    }
    return null;
  }

  // ---- page -----------------------------------------------------------------------------------

  /**
   * Same result shape as synth.layout: {width, height, strokes, missing, baselines, xh, lineHeightPx}.
   * opts: {xh (px), width (px), lineHeight (x-heights), messiness, variation, seed, margin (px)}
   */
  function layout(style, text, opts) {
    const o = Object.assign({ xh: 34, width: 900, lineHeight: 3.1, messiness: 0.3, variation: 0.4, slantDelta: 0, seed: 1 }, opts || {});
    const rng = G.mulberry32(o.seed);
    if (o.redo && o.redo.length) return Y.redoLayout(style, o.redo, (patch) => layout(style, text, Object.assign({}, o, patch, { redo: null })));
    const E = createEngine(style, rng, Object.assign({}, o, { runSet: o.runs ? o.runs[0] : null }));
    const xh = o.xh;
    const margin = o.margin != null ? o.margin : xh * 1.2;
    const tanS = Math.tan(style.slant + (o.slantDelta * Math.PI) / 180);
    const parsed = parse(text, { stack: o.slash !== 'inline' });
    const lines = parsed.map((nodes) => Object.assign(row(E, nodes, 1), nodes.side ? { side: true } : {}));

    const baselines = [];
    const strokes = [];
    let base = margin;
    let widest = 0;
    // rows with an & line up there (the = of each step under the one before), the others start at the margin
    const aligned = lines.filter((ln) => ln.alignX !== undefined);
    const target = aligned.length > 1 ? Math.max(...aligned.map((ln) => ln.alignX)) : 0;
    // opts.hand: rows placed by hand, not by a ruler. Each row after the first starts (or lines up) a little off, and leans a little.
    // From a stream of its own, so the letters are the same as without it.
    const hrng = o.hand ? G.mulberry32(((Number(o.seed) || 1) ^ 0x2c1b3c6d) >>> 0) : null;
    // A row that is not lined up on an & wanders: on the owner's homework each step of working starts further right than the one
    // before as they solve (x(1/2 + 1/x^2), then -1/2 = 1/x^2 four x-heights on, then -x^2 = 2 two more), now and then back to the left
    // for a new start, and the gaps between rows vary. A walk: most of the last offset, plus about 0.9 x-heights on, give or take 1.6,
    // kept inside the width it has. Rows lined up on & (the = under each other) stay lined up, a little off, as before.
    const room = (ln) => Math.max(0, (o.width - 2 * margin) / xh - ln.w - 0.3);
    let walk = 0;
    let prevEnd = 0; // where the row above ends (x-heights from the margin), for a piece written beside it (\\>)
    let prevStart = 0; // and where it starts, and how wide it is: a step solved under part of the one above (opts.hand)
    let prevW = 0;
    let rowDown = 0; // how far the row above (with any piece beside it) reaches under its baseline
    const usable = (o.width - 2 * margin) / xh;
    lines.forEach((ln0, i) => {
      // with hand, each row is written a little bigger or smaller (about 7%, at most 12%), as the owner's rows are: 8 to 12 pt digits
      // on one page. Scaled about its own baseline and left edge, before it is placed.
      const rs = hrng && i > 0 ? Math.exp(Math.max(-0.12, Math.min(0.12, 0.07 * G.gaussian(hrng)))) : 1;
      const ln = rs === 1 ? ln0 : Object.assign({}, ln0, { w: ln0.w * rs, up: ln0.up * rs, down: ln0.down * rs, alignX: ln0.alignX === undefined ? undefined : ln0.alignX * rs, strokes: ln0.strokes.map((st) => Object.assign({}, st, { pts: st.pts.map((p) => ({ x: p.x * rs, y: p.y * rs, w: p.w })) })) });
      const up = Math.max(ln.up, 1.7);
      // \\> : beside the row above, a clear gap to its right, on about the same baseline, when there is room
      const sideGap = ln.side && i > 0 ? 2.2 + (hrng ? hrng() * 1.5 : 0.5) : 0;
      const beside = ln.side && i > 0 && prevEnd + sideGap + ln.w <= usable;
      if (beside) {
        const dy = hrng ? (hrng() - 0.3) * 0.8 * xh : 0; // a little lower, now and then a little higher
        const drift = (rng() * 2 - 1) * 0.02 * o.messiness * xh;
        const tilt = hrng ? 0.012 + 0.01 * G.gaussian(hrng) : 0;
        const dx = prevEnd + sideGap;
        for (const s of ln.strokes) {
          strokes.push({
            taperStart: s.taperStart,
            taperEnd: s.taperEnd,
            pts: s.pts.map((p) => ({ x: margin + (p.x + dx + p.y * tanS) * xh, y: base + dy - (p.y + tilt * p.x) * xh + drift, w: p.w })),
          });
        }
        prevEnd = dx + ln.w;
        rowDown = Math.max(rowDown, ln.down + dy / xh);
        widest = Math.max(widest, prevEnd + Math.max(0, ln.up) * Math.abs(tanS));
        return;
      }
      const loose = hrng && i > 0 ? hrng() * 0.6 * xh : 0; // more or less room under a row, as a hand leaves (0 to 0.6 x-height: their rows are 1.85 digit heights apart)
      base = i === 0 ? margin + up * xh : base + Math.max(o.lineHeight * xh, (rowDown + up + (hrng ? 0.3 : 0.6)) * xh) + loose; // rows with small fractions sit close on their page; by hand an exponent nearly meets the row above
      baselines.push(base);
      const drift = (rng() * 2 - 1) * 0.02 * o.messiness * xh;
      const lined = aligned.length > 1 && ln.alignX !== undefined;
      let dx = lined ? target - ln.alignX : 0;
      let tilt = 0;
      let bow = 0;
      const bowAt = (x) => (bow && ln.w > 0 ? bow * Math.sin((Math.PI * Math.max(0, Math.min(ln.w, x))) / ln.w) : 0);
      if (hrng) {
        const off = (hrng() * 2 - 1) * (lined ? 0.25 : 0.4);
        if (i > 0 && lined) dx = Math.max(dx === 0 ? 0 : -0.25, dx + off);
        else if (i > 0) {
          // Solving cascades: on the owner's page a step is often written under the part of the step above it that is being worked
          // on (its right-hand half), now and then it starts again at the left, and otherwise it wanders on.
          const r = hrng();
          if (r < 0.45) walk = prevStart + (0.25 + 0.4 * hrng()) * prevW;
          else if (r < 0.62) walk = 0.25 * walk + 0.8 * G.gaussian(hrng);
          else walk = 0.7 * walk + 0.9 + 1.6 * G.gaussian(hrng);
          walk = Math.min(room(ln), Math.max(-0.3, walk));
          dx = walk;
        }
        // rising to the right as the owner's rows do: 1 to 2 degrees on one of their pages, 3 to 8 on their Derivatives #3 (measured
        // on 200 dpi crops), so about 2.3 give or take 1.1; and bowing a little (a line by hand is not straight: up to about a fifth of
        // an x-height in the middle)
        // (about 4.3 degrees give or take 2, as their rows climb a median 4.8; a long row is capped at 1.6 x-heights of climb)
        tilt = Math.max(-0.02, Math.min(1.6 / Math.max(1, ln.w), 0.075 + 0.035 * G.gaussian(hrng)));
        bow = 0.09 * G.gaussian(hrng);
      }
      for (const s of ln.strokes) {
        strokes.push({
          taperStart: s.taperStart,
          taperEnd: s.taperEnd,
          pts: s.pts.map((p) => ({ x: margin + (p.x + dx + p.y * tanS) * xh, y: base - (p.y + tilt * p.x + bowAt(p.x)) * xh + drift, w: p.w })),
        });
      }
      prevEnd = dx + ln.w;
      prevStart = dx;
      prevW = ln.w;
      rowDown = ln.down;
      widest = Math.max(widest, dx + ln.w + Math.max(0, ln.up) * Math.abs(tanS));
    });
    const height = (baselines.length ? baselines[baselines.length - 1] : margin) + (Math.max(rowDown, 0.8) + 0.8) * xh + margin * 0.5;
    return {
      width: Math.max(o.width, widest * xh + 2 * margin),
      height,
      strokes,
      words: [],
      missing: Array.from(E.ctx.missing),
      unknown: parsed.unknown, // TeX commands that are not supported (nothing was written for them)
      standIns: Array.from(new Set([...E.ctx.standIns, ...E.ctx.substituted])), // symbols drawn for the writer because they have not written them
      baselines,
      xh,
      lineHeightPx: o.lineHeight * xh,
      runBoxes: [E.ctx.runs], // the runs written, in order, with the examples each used (redo)
      memory: o.memory ? { usage: E.ctx.usage, wordUse: E.ctx.wordUse } : undefined,
    };
  }

  /**
   * One TeX fragment as an inline box, for mixed.js: engine units (x from 0, y up from the baseline, x-height 1), no slant,
   * no page. Its own random stream is `opts.seed`, so a fragment never disturbs the text around it. `lines` is how many
   * rows the TeX had (a box is one row; the caller decides what to do with more).
   * opts: {seed, messiness, variation, wordReuse}. Returns {strokes, w, up, down, lines, missing, unknown, standIns}.
   */
  function inline(style, tex, opts) {
    const o = Object.assign({ messiness: 0.3, variation: 0.4, seed: 1 }, opts || {});
    const E = createEngine(style, G.mulberry32(o.seed >>> 0), o);
    const parsed = parse(tex, { stack: o.slash !== 'inline' });
    const nodes = parsed.length === 1 ? parsed[0] : [];
    const box = row(E, nodes, 1);
    return {
      strokes: box.strokes,
      w: box.w,
      // a fraction counts as tall in a line of text even when a small one stays inside the usual reach: its denominator is a whole
      // word's width of ink where descenders are, and with no room it touched the ascenders of the line under it
      up: nodes.some((n) => n.t === 'frac') ? Math.max(box.up, 1.95) : box.up,
      down: nodes.some((n) => n.t === 'frac') ? Math.max(box.down, 0.95) : box.down,
      lines: parsed.length,
      missing: Array.from(E.ctx.missing),
      unknown: parsed.unknown,
      standIns: Array.from(new Set([...E.ctx.standIns, ...E.ctx.substituted])),
      ids: E.ctx.ids,
      runs: E.ctx.runs,
    };
  }

  /** The TeX that works, as plain text for an error message or a help page. */
  function supportedCommands() {
    const sym = Object.entries(COMMANDS).map(([k, v]) => `\\${k} ${v}`);
    return [
      'Symbols: ' + sym.join('  '),
      'Words (written as words): ' + Array.from(WORDS).map((w) => '\\' + w).join(' '),
      'Marks over a letter: ' + Object.keys(OVER).map((w) => '\\' + w + '{x}').join(' ') + "   Primes: y' f'' \\prime",
      'Structure: x^2 x_1 x_i^2  \\frac{a}{b} \\dfrac \\sqrt{x} \\sqrt[3]{x} sqrt(x) cubert(x)  \\int \\sum \\prod with _ and ^  \\lim_{x \\to 0}  \\left( \\right)  \\text{words} \\mathrm{} \\operatorname{}  \\, \\; \\: \\quad \\qquad \\  and a line break (\\\\ or a new line), with & where the rows line up (f(x) &= ... \\\\ &= ...)',
    ].join('\n');
  }

  /** Up to three supported commands that look like an unsupported one (same letters in another case, one inside the other, or a typo). */
  function suggestCommands(name) {
    const all = Object.keys(COMMANDS).concat(Array.from(WORDS), Object.keys(OVER), Array.from(FRACTIONS), ['sqrt', 'int', 'sum', 'prod', 'left', 'right', 'text', 'prime', 'quad', 'qquad']);
    const n = name.toLowerCase();
    const dist = (a, b) => {
      const d = Array.from({ length: a.length + 1 }, (_, i) => [i].concat(new Array(b.length).fill(0)));
      for (let j = 0; j <= b.length; j++) d[0][j] = j;
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      return d[a.length][b.length];
    };
    return all
      .map((c) => {
        const l = c.toLowerCase();
        const close = Math.min(l.length, n.length) >= 3 && (l.includes(n) || n.includes(l)); // one inside the other (\\arrow, \\Rightarrow)
        const typo = n.length >= 4 && dist(l, n) <= (n.length >= 7 ? 2 : 1);
        return { c, score: l === n ? 0 : typo ? 1 : close ? 2 : 9 };
      })
      .filter((x) => x.score < 9)
      .sort((a, b) => a.score - b.score || a.c.length - b.c.length)
      .slice(0, 3)
      .map((x) => x.c);
  }

  const api = { layout, inline, parse, tokenize, supportedCommands, suggestCommands, COMMANDS };
  root.HW = root.HW || {};
  root.HW.math = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
