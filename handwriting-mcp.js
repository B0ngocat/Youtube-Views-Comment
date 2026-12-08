#!/usr/bin/env node
// Handwriting MCP server, one file. Built by scripts/build-mcp.js (without PDF tools). Run: node handwriting-mcp.js --samples my-handwriting.json
'use strict';
globalThis.__HW_NO_PDF__ = true;
globalThis.__HW_DEFAULT_SAMPLES_URL__ = "https://b0ngocat.github.io/Youtube-Views-Comment/handwriting.enc.json";
const __defs = {
"mcp/server.js": function (module, exports, __req) {
/*
 * An MCP server (Model Context Protocol, over stdio) so an AI assistant can write in the user's handwriting and fill
 * worksheets for them. It runs the same engine as the web app, here in Node, from the file the Teach tab's Export button
 * saves. The handwriting file is read from disk and never sent anywhere; only the pictures and text the tools return
 * go back to the assistant.
 *
 *   node mcp/server.js --samples /path/to/my-handwriting.json [--out /folder/for/results]
 *   node mcp/server.js --samples ... --http 8787 --token <secret>      (a web address instead of stdin/stdout)
 *
 * --format svg (or HANDWRITING_FORMAT=svg) makes write_text return SVG markup instead of a PNG unless a call asks otherwise.
 * --letter-pt 6.5 and --pen-pt 1.1 (or HANDWRITING_LETTER_PT, HANDWRITING_PEN_PT) are the person's own letter height and pen width
 * in points, used by every call that does not give letter_height_pt / pen_pt (defaults 9.5 and 0.95).
 *
 * Samples can also be the sealed file the site publishes: --samples-url <address> (or --samples with a downloaded copy)
 * and --password <password> (or HANDWRITING_PASSWORD, which keeps it out of the process list).
 *
 * The built handwriting is cached in a .handwriting-cache folder next to the samples file (--cache DIR to move it,
 * --no-cache to turn it off), so starting the server again for each call is fast after the first time.
 *
 * (or HANDWRITING_FILE and HANDWRITING_OUT in the environment). No dependencies: the protocol is a few lines of JSON-RPC.
 */
'use strict';
const { createTools } = __req("mcp/tools.js");

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Returns handle(message) -> response object, or null for a notification. */
function createServer(config) {
  const tools = createTools(config);
  return async function handle(msg) {
    const { id, method, params } = msg;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (id === undefined) return null; // notifications (initialized, cancelled) need no answer
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOLS.includes(params && params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'handwriting', version: '1.0.0' },
          instructions: "Writes in the user's own handwriting. Use inspect_pdf to see where things are on a worksheet, write_text to preview an answer, and fill_pdf to put answers on the PDF. Only write what the user asked you to write.",
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools.list() });
      case 'tools/call':
        try {
          return reply({ content: await tools.call(params && params.name, params && params.arguments) });
        } catch (e) {
          if (/^Unknown tool/.test(e.message)) return fail(-32602, e.message);
          return reply({ isError: true, content: [{ type: 'text', text: e.message }] });
        }
      default:
        return fail(-32601, 'Method not found: ' + method);
    }
  };
}

const fs = require('fs');
const path = require('path');

/** The handwriting file: --samples, then HANDWRITING_FILE, then my-handwriting.json in the current folder or next to this script. */
function findSamples(argv) {
  const given = argValue(argv, '--samples') || process.env.HANDWRITING_FILE;
  if (given) return given;
  return [path.resolve('my-handwriting.json'), path.join(__dirname, 'my-handwriting.json')].find((p) => fs.existsSync(p));
}

function serveStdio(handle) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        continue;
      }
      pending++;
      handle(msg)
        .then(
          (res) => res && process.stdout.write(JSON.stringify(res) + '\n'),
          (e) => msg.id !== undefined && process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } }) + '\n')
        )
        .finally(() => {
          pending--;
          if (ended) finish();
        });
    }
  });
  // A client that sends its requests and then closes stdin (one call per run) still gets every answer, whole: exit only when no call
  // is running and stdout has been flushed. Exiting at once cut a long answer's reply off part way (a 188-character write_text is
  // about 150 KB of SVG), which the client saw as a crash.
  let pending = 0;
  let ended = false;
  const finish = () => {
    if (pending === 0) process.stdout.write('', () => process.exit(0));
  };
  process.stdin.on('end', () => {
    ended = true;
    finish();
  });
}

/**
 * MCP over HTTP (the "streamable HTTP" transport, JSON replies only): POST /mcp with a JSON-RPC message. Needs a bearer
 * token, because anyone who can reach the port could otherwise write in the user's hand. Listens on this computer only
 * unless --host says otherwise; to use it from elsewhere, put a tunnel or a reverse proxy with HTTPS in front.
 */
function serveHttp(handle, port, host, token) {
  const http = require('http');
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    if (req.url.split('?')[0] !== '/mcp') return send(404, { error: 'not found' });
    if (req.headers.authorization !== 'Bearer ' + token) return send(401, { error: 'missing or wrong token' });
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 20e6) req.destroy();
    });
    req.on('end', async () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const batch = Array.isArray(msg);
      const replies = (await Promise.all((batch ? msg : [msg]).map((m) => handle(m).catch((e) => ({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: e.message } }))))).filter(Boolean);
      if (!replies.length) return send(202);
      send(200, batch ? replies : replies[0]);
    });
  });
  server.listen(port, host, () => console.error(`Handwriting MCP server on http://${host}:${server.address().port}/mcp (send the header "Authorization: Bearer <token>")`));
  return server;
}

function main() {
  // stdout carries the protocol; anything a library prints must go to stderr
  console.log = console.info = console.warn = (...a) => console.error(...a);
  const argv = process.argv.slice(2);
  const handle = createServer({
    samples: findSamples(argv),
    // the sealed file on the site: given, or the address this copy of the server was published with (see build-site-extras.js)
    samplesUrl: argValue(argv, '--samples-url') || process.env.HANDWRITING_URL || globalThis.__HW_DEFAULT_SAMPLES_URL__,
    format: argValue(argv, '--format') || process.env.HANDWRITING_FORMAT, // png (default), svg, both or note: what write_text returns unless asked
    letterPt: argValue(argv, '--letter-pt') || process.env.HANDWRITING_LETTER_PT, // this person's lowercase letter height in points (default 9.5)
    penPt: argValue(argv, '--pen-pt') || process.env.HANDWRITING_PEN_PT, // their pen's width in points (default 0.95)
    password: argValue(argv, '--password') || process.env.HANDWRITING_PASSWORD,
    out: argValue(argv, '--out') || process.env.HANDWRITING_OUT,
    cache: argv.includes('--no-cache') ? false : argValue(argv, '--cache') || process.env.HANDWRITING_CACHE,
  });
  const port = argValue(argv, '--http');
  if (port === undefined) return serveStdio(handle);
  const token = argValue(argv, '--token') || process.env.HANDWRITING_TOKEN;
  if (!token || token.length < 16) {
    console.error('--http needs a secret of at least 16 characters: --token <secret> (or HANDWRITING_TOKEN). For example: ' + require('crypto').randomBytes(18).toString('base64url'));
    process.exit(2);
  }
  serveHttp(handle, Number(port), argValue(argv, '--host') || '127.0.0.1', token);
}

if (__req.main === module) main();
module.exports = { createServer, PROTOCOLS, serveHttp };

},
"mcp/tools.js": function (module, exports, __req) {
'use strict';
/*
 * The tools the MCP server offers. Each one takes the arguments object from the model and returns MCP content:
 * a list of {type: 'text', text} and {type: 'image', data, mimeType}. A thrown Error becomes a tool error the model
 * can read and act on, so messages say what to do next.
 */
const fs = require('fs');
const path = require('path');
const v8 = require('v8');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
// Plain relative requires, so scripts/build-mcp.js can fold everything into one file. The PDF parts are required only
// when a PDF tool is used, and a build without PDF support (globalThis.__HW_NO_PDF__) leaves them out altogether.
const S = __req("src/style.js");
const R = __req("src/render.js");
const Sheet = __req("src/sheet.js");
const Y = __req("src/synth.js");
const Math2 = __req("src/math.js");
const Mixed = __req("src/mixed.js");
const { renderPng } = __req("mcp/raster.js");
const { isSealed, unseal } = __req("mcp/sealed.js");
const Notability = __req("src/notability.js");
const Marks = __req("src/marks.js");
const G = __req("src/geometry.js");
const Anchors = __req("mcp/anchors.js");
const Placing = __req("mcp/placing.js");
const Questions = __req("mcp/questions.js");
const PDF = !globalThis.__HW_NO_PDF__;
const pdfLib = () => __req("vendor/pdf-lib.min.js");
const inspectPdf = (bytes, o) => __req("mcp/pdfinfo.js").inspect(bytes, o);

const PEN_DEFAULT = 0.95; // points (see PEN0)
const LOOK = { messiness: 0.3, variation: 0.4, neatness: 0.5, wordReuse: 0.25, bounce: 1.5, slantDelta: 0, wordSpacing: 1, scrawl: 0.35 }; // the Write tab's defaults, and scrawl (the Write tab has none)
const DEFAULT_INK = '#1749b3';

function createTools(config) {
  const source = config.samples || config.samplesUrl; // a path, or an address (the sealed file the site publishes)
  const isUrl = /^https?:\/\//i.test(source || '');
  const REFRESH_MS = 10 * 60 * 1000; // a server that stays up looks for newer samples this often
  const outDir = path.resolve(config.out || 'handwriting-out');
  let cache = null; // {mtime, style, words}

  // Building the style (cutting every recorded word into letters) takes several seconds for a full set of samples, and a
  // client that starts this program for every call would pay that every time. So the built style is kept on disk, next to the
  // samples, keyed by a hash of the samples and of the engine code. It holds the same strokes as the samples file, so it gets
  // the same care: a private folder, and .gitignore skips it.
  const stamp = (() => {
    const own = ['../src/align.js', '../src/style.js', '../src/geometry.js'].map((f) => path.join(__dirname, f));
    const files = own.every((f) => fs.existsSync(f)) ? own : [__filename]; // in the one-file build, the file itself is the engine
    return crypto.createHash('sha256').update(files.map((f) => fs.readFileSync(f)).join('\n')).digest('hex');
  })();
  const cacheDir = config.cache === false ? null : path.resolve(config.cache || (isUrl || !source ? path.resolve('.handwriting-cache') : path.join(path.dirname(path.resolve(source)), '.handwriting-cache')));

  function readCache(key) {
    if (!cacheDir) return null;
    try {
      return v8.deserialize(fs.readFileSync(path.join(cacheDir, 'style-' + key.slice(0, 32) + '.v8')));
    } catch {
      return null; // none, or an unreadable one: build again
    }
  }
  function writeCache(key, value) {
    if (!cacheDir) return;
    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const file = path.join(cacheDir, 'style-' + key.slice(0, 32) + '.v8');
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, v8.serialize(value), { mode: 0o600 });
      fs.renameSync(tmp, file); // whole or not at all, so another call starting now never reads half a file
      for (const f of fs.readdirSync(cacheDir)) if (/^style-.*\.v8$/.test(f) && f !== path.basename(file)) fs.unlinkSync(path.join(cacheDir, f));
    } catch {
      /* a read-only folder: it just stays slow */
    }
  }

  /** GET an address (http or https), following redirects. */
  function fetchBytes(url, hops) {
    return new Promise((resolve, reject) => {
      const req = (/^https:/i.test(url) ? https : http).get(url, { timeout: 30000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (hops || 0) < 5) {
          res.resume();
          return resolve(fetchBytes(new URL(res.headers.location, url).href, (hops || 0) + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Could not download the handwriting from ${url} (HTTP ${res.statusCode}).`));
        }
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => resolve(Buffer.concat(parts)));
      });
      req.on('timeout', () => req.destroy(new Error('Timed out downloading ' + url)));
      req.on('error', (e) => reject(new Error(`Could not download the handwriting from ${url}: ${e.message}. If this computer needs a proxy, download the file with curl and give its path with --samples instead.`)));
    });
  }

  async function load() {
    if (!source) throw new Error('No handwriting is set. Start the server with --samples /path/to/my-handwriting.json (the file the Export button in the Teach tab saves), or --samples-url <address of the sealed file> with --password, or set HANDWRITING_FILE.');
    let stamp2 = null;
    if (!isUrl) {
      try {
        stamp2 = fs.statSync(source).mtimeMs;
      } catch {
        throw new Error('Cannot read the handwriting file at ' + source + '. Check the path.');
      }
    }
    if (cache && (isUrl ? Date.now() - cache.at < REFRESH_MS : cache.mtime === stamp2)) return cache;
    let bytes = isUrl ? await fetchBytes(source) : fs.readFileSync(source);
    if (isSealed(bytes)) bytes = unseal(bytes, config.password); // the plain samples are only ever in memory
    const key = crypto.createHash('sha256').update(stamp).update(bytes).digest('hex');
    let built = readCache(key);
    if (!built) {
      const words = S.fromJSON(bytes.toString('utf8'));
      built = { style: S.buildStyle(words), words: words.length };
      writeCache(key, built);
    }
    cache = { mtime: stamp2, at: Date.now(), style: built.style, words: built.words, key };
    return cache;
  }

  /**
   * The letter height an answer is written at: a little off the one asked for, from its own seed (about 9%, at most 15%; it was 6% and 10%, and in a blind test the owner's answer was clearly bigger than ours). Every answer
   * on an AI's page was exactly 7.5 pt; on the owner's own pages one row of working has 8 pt digits and the next 12.
   */
  function sizeVary(xhPt, seed) {
    const g = G.gaussian(G.mulberry32(((Number(seed) || 0) ^ 0x3c6ef372) >>> 0));
    return Math.round(xhPt * Math.max(0.85, Math.min(1.15, 1 + 0.09 * g)) * 100) / 100;
  }

  // ---- what earlier answers of the same document used (synth.remember), kept between calls --------------------------------
  // A document filled in several calls (page 1, then page 2 on the filled file) pasted the same recorded "the" again in each call,
  // because each call started afresh. fill_pdf saves the page's memory next to the PDF it writes (<out>.hw-memory.json: example ids
  // and how often each was used, no strokes) and reads it back when that PDF is the input of the next call. It is only used with the
  // same handwriting (the samples' hash is in it).
  const MEMORY_EXT = '.hw-memory.json';
  function readMemory(pdfPath, loaded) {
    const fresh = { usage: new Map(), wordUse: new Map() };
    try {
      const m = JSON.parse(fs.readFileSync(pdfPath + MEMORY_EXT, 'utf8'));
      if (m.samples !== loaded.key) return { memory: fresh, note: null };
      const byId = new Map();
      for (const list of loaded.style.wholeWords ? loaded.style.wholeWords.values() : []) for (const w of list) if (w.units && w.units[0]) byId.set(String(w.units[0].id).split(':')[0], w);
      for (const [k, v] of m.usage || []) fresh.usage.set(k, v);
      for (const [k, v] of m.wordUse || []) if (byId.has(k)) fresh.wordUse.set(byId.get(k), v);
      return { memory: fresh, note: `Carried on from ${path.basename(pdfPath + MEMORY_EXT)}: what earlier calls wrote on this document is not pasted again.` };
    } catch {
      return { memory: fresh, note: null };
    }
  }
  function writeMemory(pdfPath, memory, loaded) {
    const wordUse = [];
    for (const [w, v] of memory.wordUse) if (w && w.units && w.units[0]) wordUse.push([String(w.units[0].id).split(':')[0], v]);
    try {
      fs.writeFileSync(pdfPath + MEMORY_EXT, JSON.stringify({ kind: 'handwriting-page-memory', samples: loaded.key, usage: Array.from(memory.usage), wordUse }));
    } catch {
      // only a nicety: the PDF is what matters
    }
  }

  const clampNum = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Math.max(lo, Math.min(hi, Number(v))) : d);
  /** The seed of a call: a whole number from 0 up, or 1 when none is given (another number gives another take of the same text). */
  function seedOf(v, where) {
    if (v === undefined || v === null || v === '') return { seed: 1, given: false };
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (!Number.isInteger(n) || n < 0 || n > 2147483647) throw new Error(`${where ? where + ': ' : ''}seed must be a whole number from 0 to 2147483647, not ${JSON.stringify(v)}.`);
    return { seed: n, given: true };
  }
  // ---- redo: draw one word again (write_text, write_batch items, fill_pdf answers) -----------------------------------
  const REDO_SCHEMA = {
    type: 'array',
    maxItems: 20,
    description: 'Draw one word again and keep every other word exactly as it was (same examples of every letter; positions may shift a little because the redone word has another width). For when ONE word or number came out badly and a new seed would redraw, and perhaps spoil, the rest. Each entry: {word, nth, take}. word: a word of the text as typed (split on spaces); the whole token is matched first, then ignoring punctuation round it, so "9.81" finds "9.81," and "(9.81)". nth: which match, from 1 in reading order (default 1; with more matches and no nth the first is used and the report says "first of N"). take: whole number from 1 (default 1): take 1 is another drawing than the plain one, take 2 yet another; the same call always gives the same picture. A word that is not in the text stops that answer before anything is drawn and lists the words. In kind mixed a piece of math is one word: word is its TeX (the text between the dollar signs) or give math: 2 for the second piece; with math: 2 AND word: "9.81" it redoes that written run inside the second piece. In kind math word is a written run as it appears in the TeX (digits with their decimal point, or a run of letters: "9.81" in F = 9.81 \\times 4.5); nth counts matching runs in order; every other run keeps its examples.',
    items: { type: 'object', properties: { word: { type: 'string' }, nth: { type: 'integer' }, take: { type: 'integer' }, math: { type: 'integer', description: 'kind mixed only: the piece of math to redo, counted from 1, instead of word.' } } },
  };
  /** Checks a redo argument and returns the list the engine takes (see synth.redoLayout). Throws before anything is drawn. */
  function redoOf(v, where, kind) {
    if (v === undefined || v === null) return undefined;
    const at = where ? where + ': ' : '';
    if (!Array.isArray(v)) throw new Error(`${at}redo must be a list like [{"word": "9.81", "take": 2}].`);
    if (!v.length) return undefined;
    if (v.length > 20) throw new Error(`${at}at most 20 redo entries.`);
    const whole = (x, name, i, min) => {
      const n = typeof x === 'string' && /^\d+$/.test(x.trim()) ? Number(x) : x;
      if (!Number.isInteger(n) || n < min || n > 1000) throw new Error(`${at}redo ${i + 1}: ${name} must be a whole number from ${min}, not ${JSON.stringify(x)}.`);
      return n;
    };
    return v.map((r, i) => {
      if (!r || typeof r !== 'object') throw new Error(`${at}redo ${i + 1} must be an object like {"word": "9.81", "take": 2}.`);
      const out = {};
      const hasMath = r.math !== undefined && r.math !== null && r.math !== '';
      if (hasMath) {
        if (kind !== 'mixed') throw new Error(`${at}redo ${i + 1}: math is only for kind mixed (pieces of math inside words).`);
        out.math = whole(r.math, 'math', i, 1);
        if (typeof r.word === 'string' && r.word.trim()) out.word = r.word.trim(); // with math: a written run inside that piece
      } else if (typeof r.word !== 'string' || !r.word.trim()) throw new Error(`${at}redo ${i + 1}: word is required (${kind === 'math' ? 'a written run as it appears in the TeX, such as "9.81"' : 'a word of the text as typed'})${kind === 'mixed' ? ', or math: 2 for the second piece of math' : ''}.`);
      else out.word = r.word.trim();
      if (r.nth !== undefined && r.nth !== null && r.nth !== '') out.nth = whole(r.nth, 'nth', i, 1);
      out.take = r.take === undefined || r.take === null || r.take === '' ? 1 : whole(r.take, 'take', i, 1);
      return out;
    });
  }
  /** One report line per redo entry the layout carried out. */
  function redoLines(placed) {
    return (placed.redo || []).map((r) => {
      const name = r.type === 'math' ? `math "${r.text}"` : `"${r.word}"`;
      const bits = [`take ${r.take}`];
      if (r.type === 'run' && r.math) bits.unshift(`in math piece ${r.math}`);
      if (r.nth) bits.unshift(`nth ${r.nth}`);
      else if (r.matches > 1) bits.push(`first of ${r.matches}`);
      if (!r.ok) return `redo ${name} (${bits.join(', ')}): could not change "${r.text}": ${r.reason}; it is drawn as it is without redo.`;
      const short = r.usedTake < r.take ? `only ${r.usedTake} different drawing${r.usedTake === 1 ? '' : 's'} exist${r.usedTake === 1 ? 's' : ''}, so this is take ${r.usedTake}: ` : '';
      return `redo ${name} (${bits.join(', ')}): ${short}${r.changed} of ${r.total} characters changed.`;
    });
  }
  /** Sheet.layoutBox, with a word that is not in the text reported by answer (nothing has been drawn at that point). */
  function layoutWithRedo(where, style, box, look) {
    try {
      return Sheet.layoutBox(style, box, look);
    } catch (e) {
      if (e.redo) throw new Error(`${where}: ${e.message}`);
      throw e;
    }
  }
  const lookFrom = (a) => ({
    messiness: clampNum(a.messiness, 0, 1, LOOK.messiness),
    variation: clampNum(a.variation, 0, 1, LOOK.variation),
    neatness: clampNum(a.neatness, 0, 1, LOOK.neatness),
    bounce: clampNum(a.bounce, 0, 3, LOOK.bounce),
    // scrawl: letters a little bigger or smaller and leaning their own way inside a line, and each line its own slant (synth
    // scrawlUnit). 0 is the engine's even writing; the tools default to 0.35, because one size and one slant read as a font.
    scrawl: clampNum(a.scrawl, 0, 1, LOOK.scrawl),
    wordReuse: clampNum(a.word_reuse, 0, 1, LOOK.wordReuse),
    slantDelta: LOOK.slantDelta,
    wordSpacing: LOOK.wordSpacing,
    hand: a.hand !== false, // rows of math placed by hand: each starts (or lines up at its &) a little off and leans a little
  });
  // The person's own letter height and pen width, when the server was told them (--letter-pt / --pen-pt, HANDWRITING_LETTER_PT /
  // HANDWRITING_PEN_PT): every call then uses them unless it says otherwise. The pen is in points and does not shrink with the
  // letters: a person who writes small does not use a thinner pen, and neither does an answer squeezed into its box.
  const XH0 = clampNum(config.letterPt, 4, 40, Sheet.DEFAULT_XH_PT);
  // 0.95 pt by default: the owner's iPad pen measures 0.93 (their Derivatives #3, same method as ours: 1.02 measured on their ink
  // against 1.25 on ours at 1.14) and a friend's pages 0.8. At 1.14 our ink read as bolder than theirs in a blind test.
  const PEN0 = clampNum(config.penPt, 0.2, 5, PEN_DEFAULT);
  const penLook = (a) => ({ penPt: clampNum(a.pen_pt, 0.2, 5, PEN0) });
  // An em dash in a piece of writing is refused: it is the first thing that makes a fill read as machine text, and some assignments ban it outright.
  const EM_DASH = /\u2014/;
  function banEmDash(txt, where) {
    if (EM_DASH.test(txt)) throw new Error(`${where ? where + ': ' : ''}the text has an em dash (\u2014). Em dashes are not written: use a comma, a full stop or a new sentence instead.`);
  }
  /** A number from where an answer sits and what it says: the seed it gets when none was given, so no two answers open alike. */
  function placeSeed(page, x, y, txt) {
    let h = 2166136261;
    for (const c of `${page}:${Math.round(x)}:${Math.round(y)}:${String(txt).slice(0, 24)}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    return h % 2147483647;
  }
  /** What to tell about digits whose examples are few: another seed may give the same one back. */
  function digitNotes(style, txt) {
    const out = [];
    for (const d of new Set(String(txt).match(/[0-9]/g) || [])) {
      const clean = (style.byChar.get(d) || []).filter((u) => u.iso).length;
      if (clean <= 2) out.push(`digit ${d}: only ${clean} clean example${clean === 1 ? '' : 's'} of it, so another seed can give the same one again; the person can write more in the Teach tab`);
    }
    return out;
  }
  const inkOf = (a) => (/^#[0-9a-f]{6}$/i.test(a.ink || '') ? a.ink : DEFAULT_INK);
  const text = (t) => ({ type: 'text', text: t });
  const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'out';
  function outPath(name) {
    fs.mkdirSync(outDir, { recursive: true });
    return path.join(outDir, name);
  }

  let counter = 0;
  const FORMATS = ['png', 'svg', 'both', 'note'];
  const formatOf = (a) => (FORMATS.includes(a.format) ? a.format : FORMATS.includes(config.format) ? config.format : 'png');

  // ---- characters the handwriting has no sample of -------------------------------------------------
  // Everything is checked BEFORE anything is drawn. A character with no sample is never skipped or guessed: the call stops and
  // says which characters, and which words of the text they are in, or (on_missing: "fallback") a clean drawing stands in for
  // the ones that have one and the reply says so.
  const fallbackOn = (a) => a.on_missing === 'fallback';
  const shown = (ch) => (/[\p{L}\p{N}\p{P}\p{S}]/u.test(ch) ? ch : '');
  const wordsWith = (txt, ch) => Array.from(new Set(String(txt).split(/[\s{}]+/).filter((w) => w.includes(ch)))).slice(0, 6);

  /** problems: [{where, missing: [{ch, code, words, standIn}]}] -> the error that says what to do. */
  function missingMessage(problems) {
    const lines = ['Nothing was written: the loaded handwriting has no sample for some of the characters in the text. Characters are never skipped or guessed.'];
    const drawable = new Set();
    const hopeless = new Set();
    for (const p of problems) {
      for (const m of p.missing) {
        (m.standIn ? drawable : hopeless).add(m.ch);
        const w = m.words.map((x) => `"${x}"`).join(', ');
        lines.push(`  ${p.where ? p.where + ': ' : ''}${shown(m.ch) || '(unprintable)'} (${m.code}) is in ${w || 'the text'}${m.standIn ? '  [a clean drawn stand-in exists]' : ''}${m.speck ? '  [they wrote one, but too small to read, so it was left out]' : ''}`);
      }
    }
    const dl = [...drawable].filter((c) => !hopeless.has(c));
    const hl = [...hopeless];
    const fixes = [];
    if (dl.length) fixes.push(`call again with on_missing: "fallback" to draw clean stand-ins for ${dl.join(' ')} (they will not be the person's own handwriting, and the reply will list them)`);
    if (hl.length) fixes.push(`${hl.join(' ')} cannot be drawn (letters and digits cannot be faked): the person has to write them in the Teach tab, or the text has to change`);
    fixes.push('or ask the person to teach the missing ones in the Teach tab');
    lines.push('What to do: ' + fixes.join('; ') + '.');
    return lines.join('\n');
  }

  /** problems: [{where, text, unknown: ['Rightarrow']}] -> the error for TeX commands that are not supported (short: the list is one call away). */
  function texMessage(problems) {
    const lines = ['Nothing was written: the math has TeX commands that are not supported (they are never written out as words).'];
    const names = new Set();
    for (const p of problems) {
      for (const c of p.unknown) names.add(c);
      lines.push(`  ${p.where ? p.where + ': ' : ''}${p.unknown.map((c) => '\\' + c).join(' ')} in "${String(p.text).slice(0, 60)}"`);
    }
    const hints = [...names].map((c) => ({ c, s: Math2.suggestCommands(c) })).filter((h) => h.s.length);
    if (hints.length) lines.push('Did you mean: ' + hints.map((h) => `\\${h.c} -> ${h.s.map((x) => '\\' + x).join(' or ')}`).join('; ') + '?');
    lines.push('The full list of what works: call handwriting_status with math_help: true (or see mcp.txt). Or use plain symbols.');
    return lines.join('\n');
  }

  /** The characters of a plain text with no sample (see Y.checkText), or [] for math (found by laying it out). */
  const checkPlain = (style, a, kind) => (kind === 'math' ? { missing: [], substituted: [], composed: [] } : Y.checkText(style, kind === 'mixed' ? Mixed.plainText(a.text) : a.text, { fallback: fallbackOn(a) })); // mixed: the words only; the math is found by laying it out

  const kindOf = (a) => (a.kind === 'math' ? 'math' : a.kind === 'mixed' ? 'mixed' : 'text');

  /** The missing characters of a math layout, with the words they are in. */
  const mathMissing = (txt, placed) => placed.missing.map((ch) => ({ ch, code: 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'), words: wordsWith(txt, ch), standIn: false }));

  /** Lines for the reply about characters that were drawn rather than written, and ones composed from the writer's letters. */
  function drawnNotes(chk, placed) {
    const out = [];
    const drawn = new Map();
    for (const m of chk.substituted) drawn.set(m.ch, m);
    for (const ch of placed.substituted || []) if (!drawn.has(ch)) drawn.set(ch, { ch, code: 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') });
    if (drawn.size) out.push('Drawn as clean stand-ins, not the person\'s own handwriting (they have no sample of them): ' + [...drawn.values()].map((m) => `${shown(m.ch) || m.code} (${m.code})`).join(' ') + '.');
    if (chk.composed.length) out.push('Composed from the person\'s own letter with an accent or mark drawn over it: ' + chk.composed.join(' ') + '.');
    return out;
  }

  /** Check and lay out one piece of writing. Writes nothing. Returns what renderOne needs, and the characters that block it. */
  async function prepare(a, memory) {
    if (typeof a.text !== 'string' || !a.text.trim()) throw new Error('text is required.');
    banEmDash(a.text, '');
    const { style } = await load();
    const format = formatOf(a);
    const kind = kindOf(a);
    // a Notability page is 537.6 units wide (a 612 pt page) with 512 drawable: the text has to fit in about 460 of those units
    const box = { page: 0, x: 0, y: 0, w: clampNum(a.width_pt, 40, 1200, format === 'note' ? 520 : 400), h: 1e4, text: a.text, kind, xhPt: clampNum(a.letter_height_pt, 4, 40, XH0), seed: seedOf(a.seed).seed, auto: false };
    if (a.redo !== undefined) box.redo = redoOf(a.redo, '', kind);
    if (a.angle_deg !== undefined) box.angle = clampNum(a.angle_deg, -45, 45, 0);
    const chk = checkPlain(style, a, kind);
    if (chk.missing.length) return { a, format, chk, missing: chk.missing };
    const placed = Sheet.layoutBox(style, box, Object.assign(lookFrom(a), { fallbackGlyphs: fallbackOn(a), memory }));
    const missing = kind !== 'text' ? mathMissing(a.text, placed) : placed.missing.map((ch) => ({ ch, code: 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'), words: wordsWith(a.text, ch), standIn: false }));
    return { a, format, chk, placed, missing, unknown: kind !== 'text' ? placed.unknown : [] };
  }

  async function renderOne(a, prepared) {
    const p = prepared || (await prepare(a));
    if (p.unknown && p.unknown.length) throw new Error(texMessage([{ where: '', text: a.text, unknown: p.unknown }]));
    if (p.missing.length) throw new Error(missingMessage([{ where: '', missing: p.missing }]));
    const { placed, format, chk } = p;
    const ink = inkOf(a);
    const base = safeName(a.text.slice(0, 24)) + '-' + Date.now().toString(36) + (counter++).toString(36);
    const pt = (v) => Math.round(v * placed.K * 100) / 100;
    // the SVG is sized in points, so it comes out at the letter height that was asked for when it is placed at its own size
    const svg = R.toSVG(placed.layout, { ink, pen: Sheet.penFor(placed, penLook(a)), constant: true, paper: 'none' }).replace(/ width="[^"]*" height="[^"]*"/, ` width="${pt(placed.layout.width)}pt" height="${pt(Math.ceil(placed.layout.height))}pt"`);
    const svgPath = outPath(base + '.svg');
    fs.writeFileSync(svgPath, svg);
    let png = null;
    let pngPath = null;
    let note = null;
    let notePath = null;
    if (format === 'note') {
      const unit = Notability.PAGE_W / 612; // note units per point of a letter-size page
      note = Notability.noteFromLayout(placed.layout, { name: a.text.slice(0, 30), ink, xhDoc: placed.xhPt * unit, pen: clampNum(a.pen_width, 0.2, 10, 1.05), left: clampNum(a.left, 0, 480, 20), top: clampNum(a.top, 0, 690, 40) });
      notePath = outPath(base + '.note');
      fs.writeFileSync(notePath, note);
    }
    if (format === 'png' || format === 'both') {
      const d = R.layoutToPath(placed.layout, Sheet.penFor(placed, penLook(a)), true);
      const rgb = Sheet.hexToRgb(ink).map((v) => Math.round(v * 255));
      png = renderPng(d, placed.layout.width, Math.ceil(placed.layout.height), placed.K * 4, rgb).png; // 4 pixels per point
      pngPath = outPath(base + '.png');
      fs.writeFileSync(pngPath, png);
    }
    const drawn = /width="([\d.]+)pt" height="([\d.]+)pt"/.exec(svg); // the size stated is the size of the SVG that is saved
    const notes = [`Written at letter height ${placed.xhPt} pt, ${drawn ? Math.round(drawn[1]) : Math.round(placed.layout.width * placed.K)} x ${drawn ? Math.round(drawn[2]) : Math.round(placed.layout.height * placed.K)} pt. SVG: ${svgPath}${pngPath ? '  PNG: ' + pngPath : ''}${notePath ? '  Notability note: ' + notePath : ''}`];
    if (seedOf(a.seed).given) notes[0] += `  Seed ${seedOf(a.seed).seed}.`;
    notes.push(...drawnNotes(chk, placed));
    notes.push(...redoLines(placed));
    notes.push(...digitNotes((await load()).style, a.text));
    return { svg, format, b64: png && png.toString('base64'), note: note && { path: notePath, b64: Buffer.from(note).toString('base64') }, notes: notes.join('\n') };
  }

  /** What goes back for one rendered item: the PNG as an image, the SVG as text (MCP has no SVG image type), or both. */
  function blocks(r, label, a, images) {
    const out = [];
    const tag = label ? label + '. ' : '';
    if (r.b64 && images !== false) out.push({ type: 'image', data: r.b64, mimeType: 'image/png' });
    if (r.svg && (r.format === 'svg' || r.format === 'both') && images !== false) out.push(text(r.svg));
    if (r.note && images !== false) out.push({ type: 'resource', resource: { uri: 'file://' + r.note.path, mimeType: 'application/octet-stream', blob: r.note.b64 } });
    out.push(text(tag + r.notes));
    if (r.b64 && a.include_base64) out.push(text(tag + 'image/png base64:\n' + r.b64));
    return out;
  }

  /**
   * A small picture of one answer's ink, cropped to the ink, on white: enough to check a digit without rendering the page. The
   * layout itself is not touched (the ink is placed on the page from it). About 3 pixels per point, less for a very long answer
   * so the picture is never wider than 640 pixels.
   */
  function previewOf(placed, ink) {
    const pad = 3;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const st of placed.layout.strokes) for (const p of st.pts) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    if (!isFinite(minX)) return null;
    const crop = {
      ...placed.layout,
      strokes: placed.layout.strokes.map((st) => ({ ...st, pts: st.pts.map((p) => ({ ...p, x: p.x - minX + pad, y: p.y - minY + pad })) })),
      width: maxX - minX + 2 * pad,
      height: maxY - minY + 2 * pad,
    };
    const pxPerPt = Math.min(3, 640 / (crop.width * placed.K));
    const rgb = Sheet.hexToRgb(ink).map((v) => Math.round(v * 255));
    const r = renderPng(R.layoutToPath(crop, 1, true), crop.width, Math.ceil(crop.height), pxPerPt * placed.K, rgb);
    return { b64: r.png.toString('base64'), width: r.width, height: r.height, pxPerPt };
  }

  /** One line per answer: how it was fitted (as is, wrapped, box grown, letters shrunk) and anything drawn rather than written. */
  function fitReport(label, box, placed, extra, seed) {
    const r1 = (v) => (Math.round(v * 10) / 10).toString();
    const bits = [`${label}: written at ${placed.xhPt.toFixed(1)} pt${seed === null || seed === undefined ? '' : typeof seed === 'string' ? ' (' + seed + ')' : ' (seed ' + seed + ')'}`];
    if (placed.wrapped) bits.push(`WRAPPED onto ${placed.lines} lines`);
    const stop = box.blocker && box.growTo > box.h - 0.01 ? (box.blocker.rule ? ` (it may not grow past the printed line at y = ${r1(box.blocker.y)})` : ` (it may not grow into the printed text "${box.blocker.text.slice(0, 40)}" at y = ${r1(box.blocker.y)})`) : '';
    if (placed.grown) bits.push(`box GROWN downward from ${r1(placed.grown.from)} to ${r1(placed.grown.to)} pt (it now ends at y = ${r1(box.y + placed.grown.to)})${placed.grown.to >= box.growTo - 1 ? stop : ''}`);
    if (placed.shrunk && placed.pitch && Math.abs(placed.shrunk.to - placed.pitch.to) < 0.05) bits.push(`SHRUNK from ${r1(placed.shrunk.from)} to ${r1(placed.shrunk.to)} pt (${Math.round((100 * placed.shrunk.to) / placed.shrunk.from)}% of the size asked for) because the printed lines are only ${r1(placed.pitch.step)} pt apart`);
    else if (placed.shrunk) bits.push(`SHRUNK from ${r1(placed.shrunk.from)} to ${r1(placed.shrunk.to)} pt (${Math.round((100 * placed.shrunk.to) / placed.shrunk.from)}% of the size asked for) because wrapping${box.growTo > box.h ? ' and growing' : ''} was not enough${stop}`);
    if (placed.overflow) {
      const need = Math.ceil(placed.bottom - placed.h);
      bits.push(placed.tooWide ? 'DOES NOT FIT: a word is wider than the box. Make the box wider, shorten the text, or lower min_size_ratio' : `DOES NOT FIT: it needs about ${need} pt more height than the box may have${stop}. Make the box taller (height, max_height), shorten the text, or lower min_size_ratio`);
    } else if (!placed.wrapped && !placed.grown && !placed.shrunk) bits.push('fits as it is');
    return [bits.join('; '), ...extra.map((x) => '    ' + x)].join('\n');
  }

  // ---- sign charts (a fill_pdf mark of type sign_chart) -------------------------------------------
  /**
   * Turns each sign_chart mark into the marks it is drawn with (two arrows and a tick per point) and the answers written on it (the
   * numbers under the ticks, the signs over the pieces, the label), in place, before anything is checked or drawn, so the writing
   * goes through the same character check and the same pen as every other answer. Returns one report line per chart.
   */
  function expandSignCharts(a, sizes) {
    if (!Array.isArray(a.marks) || !a.marks.some((m) => m && m.type === 'sign_chart')) return [];
    const marks = [];
    const lines = [];
    a.marks.forEach((mk, i) => {
      if (!mk || mk.type !== 'sign_chart') return marks.push(mk);
      const where = `mark ${i + 1} (sign_chart)`;
      const page = Math.round(Number(mk.page)) - 1;
      if (!(page >= 0 && page < sizes.length)) throw new Error(`${where}: page ${mk.page} does not exist (the PDF has ${sizes.length}).`);
      const xh = mk.letter_height_pt ? clampNum(mk.letter_height_pt, 4, 40, XH0) : XH0;
      let chart;
      try {
        chart = Marks.signChart(mk, xh);
      } catch (e) {
        throw new Error(`${where}: ${e.message}.`);
      }
      const seed = mk.seed === undefined ? placeSeed(page, Number(mk.x), Number(mk.y), String(mk.points)) : seedOf(mk.seed, where).seed;
      chart.marks.forEach((m, k) => marks.push(Object.assign({ page: mk.page, letter_height_pt: xh, seed: seed + k }, m)));
      // kind mixed with the whole text as math: a math answer hangs from the top of its box, a mixed one sits on line_y
      chart.writing.forEach((t, k) => a.answers.push({ page: mk.page, x: Math.max(0, t.x), line_y: t.line_y, height: 3 * xh, width: t.width, text: '$' + t.text + '$', kind: 'mixed', letter_height_pt: xh, seed: seed + 31 + k, grow: false }));
      lines.push(`${where}: on page ${page + 1} at y = ${Math.round(Number(mk.y))}, ${chart.marks.length} pen lines and ${chart.writing.length} pieces of writing (listed with the answers at the end).`);
    });
    a.marks = marks;
    return lines;
  }

  // ---- whole questions (fill_pdf `questions`): the AI says what, the owner's habits say where (mcp/questions.js) ----------------
  /**
   * Turns each question into an answer (its working), a circle round the chosen letter and, if asked, a sign chart, placed as the
   * owner places them. Returns {lines: report lines, links: [{answer, label, seed}] for connectQuestions}.
   */
  function expandQuestions(a, printed, sizes) {
    const list = Array.isArray(a.questions) ? a.questions : [];
    const out = { lines: [], links: [] };
    if (!list.length) return out;
    if (!printed) throw new Error('questions: cannot read the printed text of this PDF to find the questions; place the answers with x and y instead.');
    if (!Array.isArray(a.marks)) a.marks = [];
    list.forEach((qa, i) => {
      const where = `question ${i + 1}`;
      const q0 = qa || {};
      const page = Math.round(Number(q0.page)) - 1;
      if (!(page >= 0 && page < sizes.length)) throw new Error(`${where}: page ${q0.page} does not exist (the PDF has ${sizes.length}).`);
      const number = Math.round(Number(q0.number));
      if (!(number >= 0)) throw new Error(`${where}: number is the question's printed number (4 for "4."), and it is missing.`);
      const pg = printed[page];
      const q = Questions.findQuestion(pg, number, sizes[page]);
      if (!q) {
        const nums = Questions.questionNumbers(pg, sizes[page]);
        throw new Error(`${where}: there is no question ${number}. on page ${page + 1}. ${nums.length ? 'The numbers printed at the left of that page are ' + nums.join(', ') + '.' : 'No numbered questions were found on that page: place the answer with x and y.'}`);
      }
      const name = `${where} (${number}., page ${page + 1})`;
      const said = [];
      const seed = q0.seed === undefined || q0.seed === null || q0.seed === '' ? placeSeed(page, q.x, q.y, 'question ' + number) : seedOf(q0.seed, where).seed;
      const xh = q0.letter_height_pt ? clampNum(q0.letter_height_pt, 4, 40, XH0) : XH0;
      let label = null;
      if (q0.choice !== undefined && q0.choice !== null && q0.choice !== '') {
        const letter = String(q0.choice).replace(/[()\s]/g, '').toUpperCase();
        const c = q.choices.find((k) => k.letter === letter);
        if (!c) throw new Error(`${where}: question ${number} has no choice (${letter}) printed on page ${page + 1}${q.choices.length ? '; its choices are ' + q.choices.map((k) => '(' + k.letter + ')').join(' ') : ''}.`);
        label = c.rect;
        a.marks.push({ page: page + 1, type: 'circle', x: label.x, y: label.y, width: label.w, height: label.h, letter_height_pt: xh, seed: seed + 7 });
        said.push(`circled (${letter})`);
      }
      const work = typeof q0.work === 'string' ? q0.work.trim() : '';
      const chart = q0.sign_chart && typeof q0.sign_chart === 'object' ? q0.sign_chart : null;
      if (!work && !label) throw new Error(`${where}: give the working (work), the chosen letter (choice), or both.`);
      if (work || chart) {
        const kind = q0.kind === 'text' || q0.kind === 'mixed' ? q0.kind : 'math';
        const est = Questions.estimate(work || ' ', xh, kind);
        const chartW = chart ? clampNum(chart.width, 6 * xh, 300, 11 * xh) : 0;
        const side = kind === 'math' && /\\\\(?!>)/.test(work) ? Questions.estimate(work, xh, kind, true) : null;
        const at = Questions.placeWork(q, est, sizes[page], { xh, seed, chart: chartW, place: q0.place, side });
        if (!at) throw new Error(`${where}: there is no free space next to or under question ${number} for the working; place it with answers (x, y) instead.`);
        if (chart) {
          a.marks.push(Object.assign({ page: page + 1, type: 'sign_chart', x: at.chartAt ? at.chartAt.x : at.x, y: at.chartAt ? at.chartAt.y : at.y + 3 * xh, width: chartW, letter_height_pt: xh, seed: seed + 11 }, { points: chart.points, signs: chart.signs, label: chart.label }));
          said.push('a sign chart');
        }
        if (work) {
          const idx = a.answers.length;
          a.answers.push({ page: page + 1, x: Math.round(at.x * 10) / 10, y: Math.round(at.y * 10) / 10, width: Math.round(at.w * 10) / 10, height: Math.round(at.h * 10) / 10, text: at.side ? work.replace(/\\\\(?!>)/g, '\\\\>') : work, kind, letter_height_pt: q0.letter_height_pt, seed: seed + 3 });
          said.unshift(`working ${at.where === 'beside' ? 'beside the question' : 'under the choices'} (answer ${idx + 1})`);
          if (label && q0.line !== false) out.links.push({ answer: idx, page, label, seed, force: q0.line === true, name });
        }
      }
      out.lines.push(`${name}: ${said.join(', ')}.`);
    });
    return out;
  }

  /** The line from a question's working to its circled letter, when the letter is off to the right (Questions.connector). */
  function connectQuestions(a, asked, inks) {
    const lines = [];
    for (const link of asked.links) {
      const ink = inks.find((k) => k.answer === link.answer);
      if (!ink || !ink.boxes.length) continue;
      const x0 = Math.min(...ink.boxes.map((b) => b.x0));
      const y0 = Math.min(...ink.boxes.map((b) => b.y0));
      const box = { x: x0, y: y0, w: Math.max(...ink.boxes.map((b) => b.x1)) - x0, h: Math.max(...ink.boxes.map((b) => b.y1)) - y0 };
      const ln = Questions.connector(box, link.label, link.seed);
      if (!ln) continue;
      a.marks.push(Object.assign({ page: link.page + 1, type: 'line', seed: link.seed + 13 }, ln));
      lines.push(`${link.name}: a line from the end of the working towards the circled letter (line: false leaves it out).`);
    }
    return lines;
  }

  // ---- pen marks (fill_pdf `marks`) ---------------------------------------------------------------
  const MARK_WORD = { circle: 'round', box: 'round', underline: 'under', strike: 'through', tick: 'on', cross: 'on', scribble: 'over' };
  const r1m = (v) => (Math.round(v * 10) / 10).toFixed(1);

  /** Checks each mark, finds its target, draws it, pushes {box, placed} onto items and returns one report line per mark. Throws before anything is drawn if one is wrong. */
  async function marksFor(a, bytes, sizes, items, known) {
    const list = Array.isArray(a.marks) ? a.marks : [];
    if (!list.length) return [];
    let inspected = known || null; // fill_pdf has already read the page text once: reuse it
    const made = [];
    for (let i = 0; i < list.length; i++) {
      const mk = list[i] || {};
      const where = `mark ${i + 1}`;
      if (!Marks.TYPES.includes(mk.type)) throw new Error(`${where}: type ${JSON.stringify(mk.type)} is not one of ${Marks.TYPES.join(', ')}.`);
      const page = Math.round(Number(mk.page)) - 1;
      if (!(page >= 0 && page < sizes.length)) throw new Error(`${where}: page ${mk.page} does not exist (the PDF has ${sizes.length}).`);
      const sz = sizes[page];
      const num = (k) => Number.isFinite(Number(mk[k])) && mk[k] !== null && mk[k] !== undefined && mk[k] !== '';
      const xh = mk.letter_height_pt ? clampNum(mk.letter_height_pt, 4, 40, XH0) : XH0;
      const inPage = (x, y, w, h) => x >= -1 && y >= -1 && x + w <= sz.w + 1 && y + h <= sz.h + 1;
      let geo;
      let target;
      let seedAt;
      if (mk.type === 'arrow' || mk.type === 'line') {
        for (const k of ['x1', 'y1', 'x2', 'y2']) if (!num(k)) throw new Error(`${where}: the ${mk.type} needs x1, y1, x2 and y2 (points from the top-left of the page); ${k} is missing.`);
        const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((k) => Number(mk[k]));
        if (!inPage(x1, y1, 0, 0) || !inPage(x2, y2, 0, 0)) throw new Error(`${where}: the ${mk.type} from (${x1}, ${y1}) to (${x2}, ${y2}) is outside page ${page + 1}, which is ${sz.w} x ${sz.h} pt.`);
        if (Math.hypot(x2 - x1, y2 - y1) < 1) throw new Error(`${where}: the ${mk.type} starts and ends at the same point.`);
        geo = { type: mk.type, x1, y1, x2, y2 };
        if (num('curve')) geo.curve = Number(mk.curve); // (it was in the schema but never reached the drawing)
        if (mk.both === true && mk.type === 'arrow') geo.both = true;
        target = `${mk.type} from (${r1m(x1)}, ${r1m(y1)}) to (${r1m(x2)}, ${r1m(y2)})`;
        seedAt = [x1 + x2, y1 + y2];
      } else {
        let rect;
        let how = '';
        let mid;
        if (typeof mk.text === 'string' && mk.text.trim()) {
          if (!inspected) {
            try {
              inspected = await inspectPdf(bytes, { minRule: 36 });
            } catch {
              throw new Error(`${where}: cannot read the printed text of this PDF to find ${JSON.stringify(mk.text)}; aim the mark with x, y, width and height instead.`);
            }
          }
          const hit = Anchors.findText(inspected, { page: page + 1, text: mk.text, nth: mk.nth });
          if (!hit) {
            const near = Anchors.closestLines(inspected, page + 1, mk.text, 5);
            throw new Error(`${where}: the text ${JSON.stringify(mk.text)} is not printed on page ${page + 1}. ${near.length ? 'The closest printed lines on that page are:\n' + near.map((l) => `  "${l.slice(0, 90)}"`).join('\n') : 'There is no printed text on that page.'}\nCheck the spelling against inspect_pdf, or aim the mark with x, y, width and height.`);
          }
          if (!hit.rect) throw new Error(`${where}: nth is ${hit.nth} but ${JSON.stringify(mk.text)} is printed only ${hit.matches} time${hit.matches === 1 ? '' : 's'} on page ${page + 1}.`);
          rect = Object.assign({}, hit.rect);
          if (mk.type === 'strike') mid = 0.64; // printed text sits on its baseline: the middle of its letters is lower than the middle of the font's box
          if (hit.matches > 1) how = mk.nth === undefined || mk.nth === null ? ` (first of ${hit.matches} matches)` : ` (match ${hit.nth} of ${hit.matches})`;
          target = `${mk.type} ${MARK_WORD[mk.type]} ${JSON.stringify(mk.text)}`;
        } else {
          for (const k of ['x', 'y']) if (!num(k)) throw new Error(`${where}: aim a ${mk.type} with text (printed text on the page) or with a rectangle: x, y, width, height. ${k} is missing.`);
          const small = mk.type === 'tick' || mk.type === 'cross';
          if (!(num('width') && num('height')) && !small) throw new Error(`${where}: the ${mk.type} needs width and height (the rectangle it goes ${MARK_WORD[mk.type]}), or text to find on the page.`);
          const side = Marks.defaultSquare(xh);
          rect = { page: page + 1, x: Number(mk.x), y: Number(mk.y), w: num('width') ? Number(mk.width) : side, h: num('height') ? Number(mk.height) : side };
          if (!(rect.w > 0 && rect.h > 0)) throw new Error(`${where}: width and height must be above 0.`);
          target = `${mk.type} ${MARK_WORD[mk.type]} the rectangle`;
        }
        if (!inPage(rect.x, rect.y, rect.w, rect.h)) throw new Error(`${where}: the rectangle (x ${r1m(rect.x)}, y ${r1m(rect.y)}, ${r1m(rect.w)} x ${r1m(rect.h)}) is outside page ${page + 1}, which is ${sz.w} x ${sz.h} pt.`);
        geo = { type: mk.type, x: rect.x, y: rect.y, w: rect.w, h: rect.h, mid };
        seedAt = [rect.x + rect.w / 2, rect.y + rect.h / 2];
        target += ` at x ${r1m(rect.x)}, y ${r1m(rect.y)}, ${r1m(rect.w)} x ${r1m(rect.h)} pt${how}`;
      }
      const given = mk.seed !== undefined && mk.seed !== null && mk.seed !== '';
      const seed = given ? seedOf(mk.seed, where).seed : placeSeed(page, seedAt[0], seedAt[1], 'mark ' + mk.type);
      made.push({ page, xh, geo, seed, line: `${where} (page ${page + 1}): ${target}${given ? ` (seed ${seed})` : ''}` });
    }
    // every mark is valid: now draw them
    return made.map((m) => {
      items.push(Marks.toPlaced(Marks.draw(m.geo, { xh: m.xh, seed: m.seed }), { xh: m.xh, page: m.page }));
      return m.line;
    });
  }

  // ---- placing answers (fill_pdf after_text, ruled lines, warnings) -----------------------------------
  const given = (v) => v !== undefined && v !== null && v !== '';

  /**
   * Where one answer goes: its box position and size, from x / y / line_y / width / height as given, or from the printed text
   * `after_text` (anything given explicitly wins over what was found), and the ruled lines it follows. Throws before anything is drawn.
   * printed: the inspect data (or null), size: {w, h} of the page, page: from 0.
   */
  function placeFor(ans, where, printed, size, page) {
    const num = (v) => given(v) && Number.isFinite(Number(v));
    const xhPt = ans.letter_height_pt ? clampNum(ans.letter_height_pt, 4, 40, XH0) : XH0;
    const pg = printed && printed.find((p) => p.page === page + 1);
    const anchored = given(ans.after_text);
    let r = null;
    if (anchored) {
      if (typeof ans.after_text !== 'string' || !ans.after_text.trim()) throw new Error(`${where}: after_text must be some of the printed text on the page.`);
      if (!pg) throw new Error(`${where}: cannot read the printed text of this PDF to find ${JSON.stringify(ans.after_text)}; give x, line_y (or y) and width instead.`);
      r = Placing.resolve(printed, { where, page: page + 1, text: ans.after_text, nth: ans.nth, place: ans.place, xh: xhPt, size, width: num(ans.width) ? Number(ans.width) : undefined });
      r.nthGiven = given(ans.nth);
    } else {
      for (const k of ['x', 'width']) if (!Number.isFinite(Number(ans[k]))) throw new Error(`${where}: ${k} must be a number.`);
      if (!Number.isFinite(Number(ans.y)) && !Number.isFinite(Number(ans.line_y))) throw new Error(`${where}: give y (top of the box) or line_y (the printed line it sits on), or after_text (printed text to place it by).`);
    }
    const x = num(ans.x) ? Number(ans.x) : r.x;
    const width = num(ans.width) ? Number(ans.width) : r.width;
    const yGiven = num(ans.y);
    let lineY = num(ans.line_y) ? Number(ans.line_y) : yGiven ? undefined : r && r.lineY;
    if (anchored && !(width > 0)) throw new Error(`${where}: the space found for the answer is not wide enough; give width yourself.`);
    const below = r && r.mode === 'below' && lineY === undefined;
    const h = clampNum(ans.height, 8, 800, lineY !== undefined ? 28 : below ? Math.max(8, Math.min(r.avail, 40)) : 40);
    const y = lineY !== undefined ? lineY - h : yGiven ? Number(ans.y) : r.top;
    const out = { x, width, y, h, step: 0, count: 0, explicitStep: false, notes: [], anchored };
    if (r) {
      const own = ['x', 'width', 'y', 'line_y', 'height'].filter((k) => num(ans[k]));
      out.notes.push(Placing.describe(r, { x, width, lineY: lineY === undefined ? y + h : lineY, y, h }) + (own.length ? ` [you set ${own.join(', ')}, which wins]` : ''));
    }
    // the ruled lines under the answer: written on each in turn when the answer wraps
    if (given(ans.line_spacing_pt)) {
      const st = Number(ans.line_spacing_pt);
      if (!(st >= Placing.MIN_PITCH && st <= Placing.MAX_PITCH)) throw new Error(`${where}: line_spacing_pt must be the distance between ruled lines in points, from ${Placing.MIN_PITCH} to ${Placing.MAX_PITCH}.`);
      if (below) throw new Error(`${where}: line_spacing_pt needs the answer to sit on a line (line_y, or after_text with place "line" or "right"); place "below" hangs from the top of the box.`);
      out.step = st;
      out.explicitStep = true;
    } else if (ans.follow_lines !== false && pg && lineY !== undefined) {
      const rule = Placing.ruleAt(pg, x, width, lineY);
      const f = rule && Placing.followFrom(pg, rule);
      if (f) {
        out.step = f.pitch;
        out.count = f.count;
      }
    }
    if (!out.step && r && r.mode === 'line' && lineY !== undefined && ans.follow_lines !== false) {
      // a lone printed rule found by after_text: the first line sits on it, later lines follow below at the writing's usual spacing
      out.step = 2.5 * xhPt;
      out.natural = true;
    }
    return out;
  }

  /** The report lines for the ruled lines an answer follows (nothing for a one-line answer on an automatically found rule, as before). */
  function ruledNotes(pl, placed) {
    if (!placed.ruled) return [];
    const notes = [];
    const loud = !pl.natural && (pl.anchored || pl.explicitStep || placed.lines > 1);
    if (loud) notes.push(pl.explicitStep ? `follows ruled lines ${r1m(pl.step)} pt apart (line_spacing_pt)` : `follows ${pl.count} printed lines, ${r1m(pl.step)} pt apart`);
    for (const k of placed.ruled.skips || []) notes.push(`line ${k.line} skips ${k.rules === 1 ? 'a ruled line' : k.rules + ' ruled lines'}: the tall math on the line above (or on this one) needs the room`);
    if (placed.ruled.off.length) notes.push(`line${placed.ruled.off.length > 1 ? 's' : ''} ${placed.ruled.off.join(', ')} ${placed.ruled.off.length > 1 ? 'are' : 'is'} NOT on the ruled lines; split the answer into one answer per ruled line to keep each on its line`);
    if (placed.pitch && placed.pitch.tight) notes.push(`the letters are taller than lines ${r1m(pl.step)} pt apart allow and min_size_ratio stops them shrinking: lines may touch`);
    return notes;
  }

  const defs = [
    {
      name: 'handwriting_status',
      description: "Says whether the user's handwriting is loaded and which characters it has no sample for yet. write_text, write_batch and fill_pdf refuse to write a character with no sample (they never skip or guess it), so check this first for anything with unusual symbols, digits or accents. Give `check` the exact text you mean to write.",
      inputSchema: { type: 'object', properties: { check: { type: 'string', description: 'Optional text to check: lists the characters in it that have no sample, and which of them could be drawn as a clean stand-in (on_missing: "fallback").' }, math_help: { type: 'boolean', description: 'true: return the list of TeX commands that math mode supports (symbols, words, marks over letters, structure). Anything else is refused, never written out as a word.' } } },
      async run(a) {
        if (a.math_help === true) return [text('TeX commands that work in kind: "math" (anything else is refused, not written out as a word):\n' + Math2.supportedCommands() + '\nGreek letters and similar have no drawing: they are the person\'s own handwriting or reported as missing.')];
        const { style, words } = await load();
        const chk = Y.checkText(style, a.check || 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,;:!?()+-=/\'"', { fallback: false });
        const letters = [...style.byChar.values()].reduce((n, a) => n + a.length, 0); // style.count is the number of words that aligned, not letters
        const lines = [`Handwriting loaded: ${words} recorded words, ${letters} letters and symbols cut out of them (${style.byChar.size} different characters).`];
        lines.push(`Defaults: letter height ${XH0} pt, pen ${Math.round(PEN0 * 100) / 100} pt${config.letterPt || config.penPt ? ' (set when the server was started)' : ' (the built-in ones: compare with a page the person wrote by hand and pass letter_height_pt and pen_pt if theirs differ)'}.`);
        if (chk.missing.length) {
          lines.push('No sample for: ' + chk.missing.map((m) => m.ch + (m.speck ? ' (written too small to read)' : '')).join(' '));
          const drawable = chk.missing.filter((m) => m.standIn);
          if (drawable.length) lines.push(`Of those, ${drawable.map((m) => m.ch).join(' ')} can be drawn as a clean stand-in (not the person's own handwriting) with on_missing: "fallback". The rest must be taught in the Teach tab.`);
        } else lines.push('Every character checked has a sample.');
        if (chk.composed.length) lines.push(`Drawn from the person's own letter with an accent or mark: ${chk.composed.join(' ')}.`);
        return [text(lines.join(' '))];
      },
    },
    {
      name: 'write_text',
      description: "Writes text, TeX-style math, or both together (kind mixed: words with $math$ inside), in the user's own handwriting and returns a picture of it (blue ink on white). It also saves a transparent SVG (and the PNG) and gives their paths; ask for format \"svg\" to get the SVG markup itself back instead of a picture. Use it to check how an answer looks before putting it on a worksheet, or to produce a handwritten snippet. If one word or number came out badly, give redo ([{word, take}]) to draw just that word again with every other word unchanged, instead of another seed.",
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'What to write. For math, TeX-style: x^2, \\frac{a}{b}, \\sqrt{x}, \\int_0^1 f(x)\\,dx. Worked steps: one row per step (\\\\) with & before each = so they line up: f(x) &= 3x^2 \\\\ f\'(x) &= 6x.' },
          kind: { type: 'string', enum: ['text', 'math', 'mixed'], description: 'Default text. math: TeX only. mixed: words with math inside $...$ (or \\(...\\)) in one answer that flows and wraps like text, e.g. "The slope is $\\frac{3}{4}$, so $y = 3x + 1$." \\$ is a dollar sign. In text, a $ is just a character.' },
          width_pt: { type: 'number', description: 'Line width in points before it wraps. Default 400.' },
          letter_height_pt: { type: 'number', description: 'Height of a lowercase letter in points. Default 9.5 (or what the server was started with, --letter-pt), which looks like handwriting on a letter-size page. To match the person, compare an x on a page they wrote with an x you wrote and scale this number by the ratio (an x on paper is a little smaller than this number).' },
          pen_pt: { type: 'number', description: 'The pen width in points, 0.2 to 5. It stays the same whatever the letter height (a real pen does not get thinner when someone writes smaller). Default 0.95, or what the server was started with (--pen-pt). Match the person: measure the width of their strokes on a page they wrote.' },
          hand: { type: 'boolean', description: 'Math rows placed by hand (default true): each row after the first starts a little off (or lines up at its & a little off) and leans a little, as a person writes steps under each other. false: ruler straight, as before.' },
          ink: { type: 'string', description: 'Pen colour as #rrggbb. Default #1749b3 (blue).' },
          seed: { type: 'integer', description: 'A whole number from 0 up (default 1). Another number gives another take of the same text: other examples of each letter and digit are chosen, so use it to re-roll a digit that came out badly. The same number always gives the same writing.' },
          neatness: { type: 'number', description: '0 to 1, higher is easier to read. Default 0.5.' },
          bounce: { type: 'number', description: 'Up and down: 0 to 3, default 1.5. A slight slide of each letter and word above or below the line, and a slow wave along it, so the line does not sit on a perfectly straight baseline. 0 is straight across.' },
          scrawl: { type: 'number', description: 'How fast and uneven the hand is: 0 to 1, default 0.35. Each letter a little bigger or smaller and leaning its own way inside a line (now and then one letter much bigger), and each line its own slant, as quick notes are. 0 is even writing; 1 is hurried class notes.' },
          angle_deg: { type: 'number', description: 'Write it at a slant across the page, in degrees (-45 to 45, positive rises to the right), as notes run diagonally into a margin. Default 0.' },
          messiness: { type: 'number', description: '0 to 1. Default 0.3.' },
          format: { type: 'string', enum: ['png', 'svg', 'both', 'note'], description: 'png (default) comes back as an image. svg comes back as text: the SVG markup itself, transparent, sized in points, ready to save as a .svg file or place on a page. both gives both. note makes a Notability note (.note) whose writing is real pen strokes that can be edited in Notability: it is saved to a file and also returned as an embedded file. width_pt then defaults to 520. Optional for note: pen_width, left, top (in note units; top is measured down from the top of the page). The SVG file is saved either way.' },
          pen_width: { type: 'number', description: 'format note only: the pen width in note units. Default 1.05 (about a Notability pen at thickness 3).' },
          left: { type: 'number', description: 'format note only: where the text starts, in note units from the left edge of the drawable area (512 wide). Default 20.' },
          top: { type: 'number', description: 'format note only: where the text starts, in note units down from the top of the page (about 705 tall). Default 40.' },
          redo: REDO_SCHEMA,
          include_base64: { type: 'boolean', description: 'Also put the PNG, base64 encoded, in the text of the reply (for a client that cannot show images). It is long, so leave it off otherwise.' },
          on_missing: { type: 'string', enum: ['error', 'fallback'], description: 'What to do about a character the handwriting has no sample of (a degree sign, a macron, a symbol they never wrote). error (default): write nothing and say which characters, and which words they are in. fallback: draw a clean vector stand-in for the ones that have one (symbols and punctuation, never letters or digits) and list them in the reply; it still stops if a letter or digit is missing.' },
        },
      },
      async run(a) {
        return blocks(await renderOne(a), '', a);
      },
    },
    {
      name: 'write_batch',
      description: "Writes several pieces of text or math in the user's handwriting in one call, so the handwriting is loaded once. Takes a list of items, each like write_text's arguments (text, kind, seed, ...); options given at the top level are the default for every item. Returns each in order (as a PNG image, SVG text, or both, see format) and saves each as a PNG and SVG. Every item is checked first: if any character in any item has no sample, nothing is written and the reply lists the characters and the words they are in, item by item (see on_missing). An item that fails for another reason is reported by its number and the others still come back. Use this instead of calling write_text many times.",
      inputSchema: {
        type: 'object',
        required: ['items'],
        properties: {
          items: { type: 'array', maxItems: 100, items: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, kind: { type: 'string', enum: ['text', 'math', 'mixed'] }, seed: { type: 'integer' }, width_pt: { type: 'number' }, letter_height_pt: { type: 'number' }, ink: { type: 'string' }, redo: REDO_SCHEMA } } },
          width_pt: { type: 'number' },
          letter_height_pt: { type: 'number' },
          ink: { type: 'string' },
          neatness: { type: 'number' },
          bounce: { type: 'number' },
          scrawl: { type: 'number' },
          pen_pt: { type: 'number', description: 'The pen width in points; see write_text.' },
          hand: { type: 'boolean' },
          messiness: { type: 'number' },
          format: { type: 'string', enum: ['png', 'svg', 'both', 'note'], description: 'As in write_text. Default png.' },
          on_missing: { type: 'string', enum: ['error', 'fallback'], description: 'As in write_text. With the default (error), if ANY character of ANY item has no sample the whole call stops before writing anything and lists them item by item.' },
          return_images: { type: 'boolean', description: 'Default true. False returns only the saved file paths, which is much smaller.' },
          include_base64: { type: 'boolean', description: 'Also give each PNG as base64 text.' },
        },
      },
      async run(a) {
        if (!Array.isArray(a.items) || !a.items.length) throw new Error('items must be a list with at least one item.');
        if (a.items.length > 100) throw new Error('At most 100 items per call.');
        const { items, return_images: images, ...shared } = a;
        // every item is checked and laid out before any is written, so a missing character stops the whole call with nothing half done
        const prepared = [];
        const problems = [];
        const texProblems = [];
        const memory = { usage: new Map(), wordUse: new Map() }; // the items are one page: a word pasted in one is not pasted again in the next
        for (const [i, item] of a.items.entries()) {
          const merged = Object.assign({}, shared, item);
          try {
            const p = await prepare(merged, memory);
            prepared.push({ merged, p });
            if (p.missing.length) problems.push({ where: `item ${i + 1}`, missing: p.missing });
            if (p.unknown && p.unknown.length) texProblems.push({ where: `item ${i + 1}`, text: merged.text, unknown: p.unknown });
          } catch (e) {
            prepared.push({ merged, error: e });
          }
        }
        if (problems.length || texProblems.length) throw new Error([texProblems.length ? texMessage(texProblems) : '', problems.length ? missingMessage(problems) : ''].filter(Boolean).join('\n\n'));
        const out = [];
        for (const [i, { merged, p, error }] of prepared.entries()) {
          try {
            if (error) throw error;
            out.push(...blocks(await renderOne(merged, p), String(i + 1), a, images));
          } catch (e) {
            out.push(text(`${i + 1}. FAILED: ${e.message}`));
          }
        }
        return out;
      },
    },
    {
      name: 'inspect_pdf',
      description: 'Reads a PDF and tells you where things are, so you can choose where answers go. For each page: its size in points, the printed text as lines with their position, and the ruled lines (answer lines and box edges), and small squares that look like checkboxes (`box`, both sides 6 to 30 pt; aim a tick or cross at one with fill_pdf marks). All positions are in points from the top-left corner of the page, the same as fill_pdf. A `line` also says the printed text it follows on its row (after "Name:") and, for a run of evenly spaced lines, its place in it (line 2 of 4, 18 pt apart); fill_pdf can then place an answer with after_text instead of x and y. Look at the PDF itself too if you can, since this lists only text and lines, not pictures.',
      inputSchema: { type: 'object', required: ['pdf'], properties: { pdf: { type: 'string', description: 'Path to the PDF.' }, min_rule_pt: { type: 'number', description: 'Shortest line to report, in points. Default 36.' } } },
      async run(a) {
        const bytes = readPdf(a.pdf);
        const pages = await inspectPdf(bytes, { minRule: clampNum(a.min_rule_pt, 5, 600, 36) });
        const lines = [];
        for (const p of pages) {
          lines.push(`Page ${p.page}: ${p.width} x ${p.height} pt${p.rotated ? ' (rotated: fill_pdf cannot write on it)' : ''}`);
          if (!p.text.length) lines.push('  NO TEXT on this page: it is a picture (a scan, or exported from a design app), so nothing here says where the questions and answer boxes are. Render the page and look at it to place answers, and fill_pdf cannot stop a box from growing into printed text on it.');
          for (const t of p.text) lines.push(`  text  x=${t.x} y=${t.y} w=${t.w} h=${t.h}  "${t.text}"`);
          const labels = Placing.ruleLabels(p); // what each line follows on its row, and its place in a run of evenly spaced lines
          p.rules.forEach((r, i) => lines.push(`  line  x=${r.x} y=${r.y} w=${r.w}${labels[i] ? '  ' + labels[i] : ''}`));
          for (const b of p.boxes || []) lines.push(`  box  x=${b.x} y=${b.y} w=${b.w} h=${b.h}`);
        }
        return [text(lines.join('\n'))];
      },
    },
    {
      name: 'fill_pdf',
      description: "Writes answers in the user's handwriting onto a PDF and saves a new PDF (the original is not changed). Each answer goes in a box: x and y are the box's top-left corner in points from the page's top-left, width is how wide it may be. Give height (the box's height), or line_y instead of y to have the writing sit on a printed line at that y (use the y of a 'line' from inspect_pdf). When an answer does not fit its box at the letter size asked for, it is dealt with in this order: it wraps onto more lines inside the box's width; the box grows downward (up to max_height; by default it stops just above the nearest printed text under it, or at the bottom margin of the page; grow: false turns this off); and only as a last resort is the writing made smaller, never below min_size_ratio (default 0.8) of the size asked for. The report says for each answer whether it was wrapped, grown or shrunk, and says DOES NOT FIT if it still does not. Every character is checked before anything is written: one with no sample stops the call and is listed with the words it is in (see on_missing). You can skip the arithmetic: give after_text (printed text such as 3. or Name:, with place line, right, below or auto) instead of x, y and width, and the answer is put on the printed line after that text or in the blank space next to it; and when an answer sits on a ruled line with more evenly spaced rules under it, a wrapped answer is written on each rule in turn (follow_lines, line_spacing_pt). The report says what was resolved, and WARNING lines say when the writing covers printed text, covers another answer or leaves the page (the file is still saved: look at the page). Pages are numbered from 1. Do not invent answers for the user; write only what you were asked to write. It can also draw pen marks with `marks`: circle (round an option), tick or cross (in a checkbox), underline, strike (cross out), box (round a final answer), arrow and line, aimed at a rectangle or at printed text (`text`), in the same pen as the writing; answers may be left out when there are marks. An answer can take redo ([{word, nth, take}]) to draw one word of it again and keep the others as they were.",
      inputSchema: {
        type: 'object',
        required: ['pdf'],
        properties: {
          pdf: { type: 'string', description: 'Path to the PDF.' },
          out: { type: 'string', description: 'Where to save. Default: <name>-filled.pdf in the output folder.' },
          ink: { type: 'string', description: 'Pen colour as #rrggbb. Default #1749b3.' },
          neatness: { type: 'number' },
          bounce: { type: 'number' },
          scrawl: { type: 'number' },
          pen_pt: { type: 'number', description: 'The pen width in points (0.2 to 5), the same for every answer and mark whatever its letter height, also when an answer is shrunk to fit. Default 0.95, or what the server was started with (--pen-pt).' },
          hand: { type: 'boolean', description: 'Math rows placed by hand (default true): see write_text.' },
          notability: { type: 'boolean', description: 'Also save a Notability note (<name>-filled.note) with the PDF as its pages and the answers on top as pen strokes that can be edited in Notability. Default false.' },
          pen_width: { type: 'number', description: 'With notability: the pen width in note units. Default 1.05.' },
          preview: { type: 'string', enum: ['none', 'all', 'digits'], description: 'Return a small picture of each answer\'s ink (cropped to the ink, on white, about 3 pixels per point, at most 640 px wide) with the report, so you can check digits without rendering and cropping whole pages. all: every answer. digits: only the answers that contain a digit. none (default). They show the writing only, not the page behind it, and at most 20 are returned.' },
          on_missing: { type: 'string', enum: ['error', 'fallback'], description: 'What to do about a character the handwriting has no sample of. error (default): write nothing, and list the characters and the words (and answers) they are in. fallback: draw a clean vector stand-in for symbols and punctuation that have one (a degree sign, a macron, brackets, ...) and list them in the report; letters and digits can never be faked, so one of those missing still stops the call.' },
          marks: {
            type: 'array',
            description: 'Pen marks drawn like a hand does: wobbly, in the same pen and ink as the writing, the same every time for the same seed. Aim each at a rectangle (x, y, width, height in points from the top-left of the page) or at printed text (text, optional nth). arrow and line use x1, y1, x2, y2 instead (the arrow head is at x2, y2). tick and cross with only x, y get a square of about 1.4 x the letter height whose top-left corner is x, y. If the text is not printed on that page the call stops before anything is drawn and lists the closest printed lines.',
            items: {
              type: 'object',
              required: ['page', 'type'],
              properties: {
                page: { type: 'integer', description: 'From 1.' },
                type: { type: 'string', enum: Marks.TYPES.concat(['sign_chart']), description: 'circle: a loop round the target. tick: a check mark inside it. cross: an X inside it. underline: a line under it. strike: a line through it. box: a rectangle round it. scribble: scribbled out (tight loops back and forth over it, as the person crosses out a mistake; aim it at a rectangle round a few words of your own writing). arrow, line: from x1,y1 to x2,y2. sign_chart: a number line for a derivative test, drawn the way the person does on every such problem (arrow heads at both ends, a tick per critical number with the number under it, + or - over each piece): give x, y (the line), width, points and signs.' },
                points: { type: 'array', items: { type: 'string' }, description: 'sign_chart: the critical numbers in order, as math ("-1", "0", "\\frac{\\pi}{6}"). Evenly spaced along the line.' },
                signs: { type: 'array', items: { type: 'string' }, description: 'sign_chart: the sign of the derivative on each piece, one more than points ("+", "-", "+"). Leave a piece empty with "".' },
                label: { type: 'string', description: "sign_chart: optional name at the left end, as math (f' or f'')." },
                both: { type: 'boolean', description: 'arrow: a head at each end (a number line), drawn as one stroke.' },
                curve: { type: 'number', description: 'arrow and line: how far it bows to one side, -1 to 1 (a quarter of its length at 1; the sign picks the side). Without it an arrow longer than about 15 letter heights sweeps in a gentle curve by itself, as a hand draws one across a page, and a shorter one is nearly straight.' },
                text: { type: 'string', description: 'Aim at this printed text (found on that page; exact first, then ignoring case and extra spaces), instead of a rectangle. For example "B)".' },
                nth: { type: 'integer', description: 'With text: which match on the page, from 1 (reading order). Default 1; the report says when there were more matches.' },
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
                x1: { type: 'number' },
                y1: { type: 'number' },
                x2: { type: 'number' },
                y2: { type: 'number' },
                letter_height_pt: { type: 'number', description: 'The pen is the one answers use at this letter height (default 9.5), and the loop padding, arrow head and default tick size follow it. Give the same value as the writing on the page.' },
                seed: { type: 'integer', description: 'A whole number from 0 up. Without one, the mark gets its own seed from where it sits, so two circles are never identical.' },
              },
            },
          },
          questions: {
            type: 'array',
            description: "The easiest way to answer printed questions: say WHAT to write and the tool decides WHERE, the way the person places it on their own homework (measured on their pages). For each question: its printed number, the letter chosen (circled, as they always do), and the working. Short working (one or two rows) usually goes beside the question in the white space right of the print; longer working goes in the blank space under the choices, starting under one of the first choices (not at the margin); when the circled letter ends up off to the right of the working, a long line sweeps from the end of the working towards it, as they draw one. Use answers and marks only for what this does not cover (an FRQ part, a note somewhere else, marking up a graph).",
            items: {
              type: 'object',
              required: ['page', 'number'],
              properties: {
                page: { type: 'integer', description: 'Page number, from 1.' },
                number: { type: 'integer', description: 'The question number as printed at the left ("4." is 4).' },
                choice: { type: 'string', description: 'The letter chosen: "B". Circled round its printed label "(B)".' },
                work: { type: 'string', description: 'The working, as the person would write it: math by default (rows split with \\\\), the steps they would really jot, not a full solution. kind changes it.' },
                kind: { type: 'string', enum: ['math', 'mixed', 'text'], description: 'What work is (default math).' },
                sign_chart: { type: 'object', description: 'A sign chart before the working, as for a "moving left" or increasing/decreasing question: {points: ["1","3"], signs: ["+","-","+"], label?}.', properties: { points: { type: 'array', items: { type: 'string' } }, signs: { type: 'array', items: { type: 'string' } }, label: { type: 'string' }, width: { type: 'number' } } },
                place: { type: 'string', enum: ['auto', 'beside', 'below'], description: 'auto (default) picks as the person does; beside or below forces it.' },
                line: { type: 'boolean', description: 'false: no line from the working to the circled letter, even where they would draw one.' },
                letter_height_pt: { type: 'number' },
                seed: { type: 'integer' },
              },
            },
          },
          answers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['page', 'text'],
              properties: {
                page: { type: 'integer', description: 'From 1.' },
                x: { type: 'number', description: 'Left edge of the box. Needed unless after_text is given (then it overrides the position found).' },
                y: { type: 'number', description: 'Top of the box.' },
                line_y: { type: 'number', description: 'Instead of y: the y of the printed line the writing sits on.' },
                width: { type: 'number', description: 'How wide the writing may be. Needed unless after_text is given (then it overrides the width found).' },
                height: { type: 'number', description: 'Default 28 (one line) when line_y is used, otherwise 40.' },
                after_text: { type: 'string', description: 'Place the answer by printed text instead of x and y/line_y: for example "3." or "Name:". It is found on that page (exact first, then ignoring case and extra spaces); if it is not printed there the call stops before anything is drawn and lists the closest printed lines. Where the answer goes is set by place. Anything you also give (x, width, y, line_y, height) wins over what was found. The report says what was resolved.' },
                nth: { type: 'integer', description: 'With after_text: which match on the page, from 1 (reading order). Default 1; the report says "first of N matches" when there were more.' },
                place: { type: 'string', enum: Placing.PLACES, description: 'With after_text. line: on the printed ruled line that belongs to the text (a rule on its row to the right of it, else the first rule under it before other printed text); x, line_y and width are the rule\'s. right: in the blank space right of the text on its row, sitting on its baseline, up to the next printed text or the margin. below: in the blank space under the text from its left edge, down to the next printed text. auto (default): line if there is one, else right if at least 60 pt are free, else below. line with no line found stops the call.' },
                line_spacing_pt: { type: 'number', description: 'The distance in points between ruled lines the answer is written on, 10 to 60: a wrapped answer puts line 1 on line_y (or the box\'s bottom edge), line 2 one step lower, and so on, and may grow only as far as other printed text allows. Needed only for lined paper the PDF does not expose as rules; rules drawn in the PDF are followed automatically.' },
                follow_lines: { type: 'boolean', description: 'Default true: when the answer sits on a printed rule (line_y or after_text) with more evenly spaced rules under it (same x, 10 to 60 pt apart), its wrapped lines land on those rules, and the box may grow only to the last one; the letters are made smaller (within min_size_ratio) if they are too tall for the spacing. false turns this off.' },
                text: { type: 'string' },
                kind: { type: 'string', enum: ['text', 'math', 'mixed'] },
                letter_height_pt: { type: 'number' },
                seed: { type: 'integer', description: 'A whole number from 0 up. Without one, each answer gets its own seed from where it sits on the page, so no two answers open alike (the report says which). Another number is another take of this answer (other examples of each letter and digit): use it to re-roll a digit that came out badly. If a digit has only one or two clean examples the report says so: another seed can give the same one again.' },
                redo: REDO_SCHEMA,
                angle_deg: { type: 'number', description: 'Write this answer at a slant, in degrees (-45 to 45, positive rises to the right): a note squeezed diagonally into a margin or beside a graph. The box holds the turned writing. Default 0.' },
                scrawl: { type: 'number', description: 'This answer\'s own scrawl (0 to 1), instead of the call\'s: a quick side note can be scrawlier than the main working.' },
                same_size: { type: 'boolean', description: 'true: write this answer at exactly letter_height_pt. By default each answer is written a little bigger or smaller (about 9%, at most 15%, from its seed), as a hand does from one answer to the next; the report gives the size used.' },
                stagger: { type: 'boolean', description: 'true: start this answer a little in from the left (differently on every answer, the right edge stays), so answers do not all start on one vertical line.' },
                shrink_to_fit: { type: 'boolean', description: 'Last resort when wrapping and growing are not enough: make the letters smaller, down to min_size_ratio. Default true. false: never shrink (it wraps and grows, and reports DOES NOT FIT if that is not enough).' },
                min_size_ratio: { type: 'number', description: 'The smallest the letters may be made, as a fraction of letter_height_pt (or the default 9.5 pt). Default 0.8, 0.3 at the lowest. Anything smaller than the size asked for is reported.' },
                grow: { type: 'boolean', description: 'May the box grow downward when the text wraps onto more lines than fit? Default true. Set false when something is printed right under the box.' },
                max_height: { type: 'number', description: 'The tallest the box may grow, in points from its top. Default: down to just above the nearest printed text under the box, or to 36 pt above the bottom edge of the page if there is none.' },
              },
            },
          },
        },
      },
      async run(a) {
        const loaded = await load();
        const { style } = loaded;
        const bytes = readPdf(a.pdf);
        if (a.answers === undefined || a.answers === null) a.answers = [];
        if (!Array.isArray(a.answers)) throw new Error('answers must be a list of answers.');
        if (a.marks !== undefined && a.marks !== null && !Array.isArray(a.marks)) throw new Error('marks must be a list of marks.');
        if (a.questions !== undefined && a.questions !== null && !Array.isArray(a.questions)) throw new Error('questions must be a list of questions.');
        if (!a.answers.length && !(a.marks && a.marks.length) && !(a.questions && a.questions.length)) throw new Error('Give at least one answer (answers), one mark (marks) or one question (questions).');
        const PDFLib = pdfLib();
        const probe = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const sizes = probe.getPages().map((p) => {
          const v = p.getCropBox ? p.getCropBox() : p.getMediaBox();
          return { w: v.width, h: v.height };
        });
        // where the printed text is: for questions, after_text, the ruled lines, how far a box may grow and the warnings
        let printed = null;
        if (a.answers.length || (a.questions && a.questions.length)) {
          try {
            printed = await inspectPdf(bytes, { minRule: 36 });
          } catch {
            printed = null; // cannot read it: growth is limited by the bottom margin of the page only
          }
        }
        const asked = expandQuestions(a, printed, sizes); // into answers and marks, placed as the person places them
        const charts = expandSignCharts(a, sizes);
        // memory: the answers are one page, so a recorded word or example used in one answer is avoided in the next (synth.remember),
        // and earlier calls on the same document count too (readMemory)
        const carried = readMemory(path.resolve(a.pdf), loaded);
        const look = Object.assign(lookFrom(a), { fallbackGlyphs: fallbackOn(a), memory: carried.memory });
        const items = [];
        const report = [...asked.lines, ...charts];
        const problems = [];
        const texProblems = [];
        const previewJobs = [];
        const inks = []; // each answer's ink in page points, for the warnings
        a.answers.forEach((ans, i) => {
          const where = `answer ${i + 1}`;
          const page = Math.round(Number(ans.page)) - 1;
          if (!(page >= 0 && page < sizes.length)) throw new Error(`${where}: page ${ans.page} does not exist (the PDF has ${sizes.length}).`);
          if (typeof ans.text !== 'string' || !ans.text.trim()) throw new Error(`${where}: text is empty.`);
          banEmDash(ans.text, where);
          const pl = placeFor(ans, where, printed, sizes[page], page); // x, y, width, height, from the numbers given or from after_text
          const { h, y } = pl;
          const kind = kindOf(ans);
          const box = { page, x: pl.x, y, w: pl.width, h, lineStep: pl.step || undefined, text: ans.text, kind, xhPt: ans.letter_height_pt ? clampNum(ans.letter_height_pt, 4, 40, XH0) : XH0, seed: ans.seed === undefined || ans.seed === null || ans.seed === '' ? placeSeed(page, pl.x, y, ans.text) : seedOf(ans.seed, where).seed, auto: ans.shrink_to_fit !== false, minRatio: clampNum(ans.min_size_ratio, 0.3, 1, 0.8) };
          if (ans.same_size !== true) box.xhPt = sizeVary(box.xhPt, box.seed);
          if (ans.angle_deg !== undefined) box.angle = clampNum(ans.angle_deg, -45, 45, 0);
          if (ans.redo !== undefined) box.redo = redoOf(ans.redo, where, kind);
          if (ans.stagger === true || a.stagger === true) {
            // start a little in from the left, differently on every answer, and keep the right edge where it was
            const sh = Math.min(box.w * 0.25, (((Math.imul(box.seed + 1, 2654435761) >>> 8) % 1000) / 1000) * 1.4 * (box.xhPt || Sheet.DEFAULT_XH_PT) * 2);
            box.x += sh;
            box.w -= sh;
          }
          if (box.x < 0 || box.y < -1 || box.x + box.w > sizes[page].w + 1 || box.y + box.h > sizes[page].h + 1) throw new Error(`${where}: the box (x ${box.x}, y ${box.y}, ${box.w} x ${box.h}) is outside page ${page + 1}, which is ${sizes[page].w} x ${sizes[page].h} pt.`);
          // how far down the box may grow: as far as asked, or down to the bottom margin of the page
          let room = sizes[page].h - 36 - box.y;
          let blocker = null;
          if (printed && ans.grow !== false && !(ans.max_height > 0)) {
            // printed text under the box (and overlapping it sideways) is as far as the box may grow, less a small gap
            for (const t of (printed[page] && printed[page].text) || []) {
              if (t.x < box.x + box.w && t.x + t.w > box.x && t.y >= box.y + box.h - 2 && t.y - 4 - box.y < room) {
                room = t.y - 4 - box.y;
                blocker = t;
              }
            }
            // and a printed line under the whole width of the box (the bottom edge of a table cell, the next answer's line): writing
            // never runs through it. An answer on ruled lines writes on them instead (lineStep), and follow_lines: false says to write
            // across them, so then they do not stop it.
            if (!pl.step && ans.follow_lines !== false) {
              for (const r of (printed[page] && printed[page].rules) || []) {
                if (r.x <= box.x + 2 && r.x + r.w >= box.x + box.w - 2 && r.y > box.y + box.h + 0.5 && r.y - 2 - box.y < room) {
                  room = r.y - 2 - box.y;
                  blocker = { rule: true, y: r.y };
                }
              }
            }
          }
          box.growTo = ans.grow === false ? box.h : Math.max(box.h, Math.min(ans.max_height > 0 ? Number(ans.max_height) : room, sizes[page].h - box.y));
          if (pl.count) box.growTo = Math.max(box.h, Math.min(box.growTo, box.h + (pl.count - 1) * pl.step + 0.5)); // not past the last rule of the run
          box.blocker = blocker;
          const label = `${where} (page ${page + 1})`;
          let chk;
          try {
            chk = checkPlain(style, { text: ans.text, on_missing: a.on_missing }, kind);
          } catch (e) {
            throw new Error(`${where}: ${e.message}`); // an unclosed $ in mixed text
          }
          if (chk.missing.length) {
            problems.push({ where: label, missing: chk.missing });
            return;
          }
          // an answer's own scrawl wins over the call's (the memory object is shared, so the page still remembers across answers)
          const placed = layoutWithRedo(where, style, box, ans.scrawl === undefined ? look : Object.assign({}, look, { scrawl: clampNum(ans.scrawl, 0, 1, look.scrawl) }));
          if (kind !== 'text' && placed.unknown.length) texProblems.push({ where: label, text: ans.text, unknown: placed.unknown });
          const gone = kind !== 'text' ? mathMissing(ans.text, placed) : placed.missing.map((ch) => ({ ch, code: 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'), words: wordsWith(ans.text, ch), standIn: false }));
          if (gone.length) {
            problems.push({ where: label, missing: gone });
            return;
          }
          items.push({ box, placed });
          inks.push({ label, page, boxes: Placing.inkBoxes(box, placed), answer: i });
          report.push(fitReport(label, box, placed, pl.notes.concat(ruledNotes(pl, placed), drawnNotes(chk, placed), digitNotes(style, ans.text), redoLines(placed)), seedOf(ans.seed).given ? seedOf(ans.seed).seed : `own seed ${box.seed}`));
          const wantPreview = a.preview === true || a.preview === 'all' || (a.preview === 'digits' && /[0-9]/.test(ans.text));
          if (wantPreview) previewJobs.push({ label, placed });
        });
        if (problems.length || texProblems.length) throw new Error([texProblems.length ? texMessage(texProblems) : '', problems.length ? missingMessage(problems) : ''].filter(Boolean).join('\n\n')); // before a single stroke is drawn
        report.push(...connectQuestions(a, asked, inks)); // the line from a question's working to its circled letter, now the working's ink is known
        // pen marks: every one is checked (page, rectangle, text found) before anything is drawn
        report.push(...(await marksFor(a, bytes, sizes, items, printed)));
        report.push(...Placing.warnings(inks, printed, sizes)); // quiet unless the writing covers printed text, another answer, or leaves the page
        // and a mark (a circle, a line) drawn through an answer's writing: its strokes in page points, as writeInk puts them
        const markInk = items.filter((it) => it.box.kind === 'mark').map((it, k) => ({ label: `mark ${k + 1}`, page: it.box.page, pts: it.placed.layout.strokes.flatMap((st) => st.pts.map((p) => ({ x: it.box.x + p.x * it.placed.K, y: it.box.y + p.y * it.placed.K }))) }));
        report.push(...Placing.markWarnings(markInk, inks));
        const out = await Sheet.writeInk(PDFLib, bytes, items, Object.assign({ ink: inkOf(a), constant: true }, penLook(a)));
        const dest = a.out ? path.resolve(a.out) : outPath(safeName(path.basename(a.pdf).replace(/\.pdf$/i, '')) + '-filled.pdf');
        if (path.resolve(a.pdf) === dest) throw new Error('out is the same file as pdf. Choose another name; the original is never overwritten.');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, out);
        writeMemory(dest, look.memory, loaded);
        if (carried.note) report.push(carried.note);
        let noteLine = '';
        if (a.notability) {
          const noteDest = dest.replace(/\.pdf$/i, '') + '.note';
          fs.writeFileSync(noteDest, Notability.noteFromBoxes(bytes, sizes, items, { name: path.basename(noteDest, '.note').slice(0, 30), ink: inkOf(a), pen: clampNum(a.pen_width, 0.2, 10, 1.05) }));
          noteLine = `\nNotability note: ${noteDest}`;
        }
        // pages the person should know about: much bigger than a sheet of paper (the default letter height looks small there), and pictures with no text
        const pageNotes = [];
        const used = [...new Set(items.map((it) => it.box.page))];
        for (const pg of used) {
          const w = sizes[pg].w;
          if (w > 1.5 * 612 && a.answers.some((x) => Math.round(Number(x.page)) - 1 === pg && !x.letter_height_pt)) {
            pageNotes.push(`Page ${pg + 1} is ${Math.round(w)} pt wide, ${(w / 612).toFixed(1)} times a letter page: answers without letter_height_pt are written at ${XH0} pt and will look small next to its print. Scale letter_height_pt with the page (around ${Math.round(XH0 * 0.4 * (w / 612))} pt for a page this size), then compare an x you wrote with the printed text and adjust.`);
          }
          if (printed && printed[pg] && !printed[pg].text.length) pageNotes.push(`Page ${pg + 1} has no text layer (it is a picture): the boxes could not be checked against the printed questions, so look at the page to make sure no answer sits on top of one.`);
        }
        const reply = [text(`Saved ${dest}${noteLine}\n` + report.join('\n') + (pageNotes.length ? '\n' + pageNotes.join('\n') : ''))];
        for (const job of previewJobs.slice(0, 20)) {
          const pv = previewOf(job.placed, inkOf(a));
          if (!pv) continue;
          reply.push(text(`${job.label} preview (the writing only, ${pv.width} x ${pv.height} px, ${pv.pxPerPt.toFixed(1)} px per pt):`));
          reply.push({ type: 'image', data: pv.b64, mimeType: 'image/png' });
        }
        if (previewJobs.length > 20) reply.push(text(`${previewJobs.length - 20} more answers were not previewed (at most 20 per call).`));
        return reply;
      },
    },
  ];

  const available = PDF ? defs : defs.filter((d) => d.name !== 'inspect_pdf' && d.name !== 'fill_pdf');

  function readPdf(p) {
    if (typeof p !== 'string' || !p) throw new Error('pdf (a path) is required.');
    let b;
    try {
      b = fs.readFileSync(p);
    } catch {
      throw new Error('Cannot read ' + p);
    }
    if (b.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(p + ' is not a PDF.');
    return new Uint8Array(b);
  }

  return {
    list: () => available.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    async call(name, args) {
      const t = available.find((d) => d.name === name);
      if (!t) throw new Error('Unknown tool ' + name);
      return t.run(args || {});
    },
  };
}

module.exports = { createTools };

},
"src/style.js": function (module, exports, __req) {
/*
 * What the app knows about one person's handwriting: the aligned letters, coverage, slant.
 * It is rebuilt from the raw captured words, so only those need to be saved.
 */
(function (root) {
  'use strict';
  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;
  const A = typeof require !== 'undefined' ? __req("src/align.js") : root.HW.align;

  /** Pressure / speed statistics over every captured point. */
  function computeStats(rawWords) {
    const ps = [];
    const speeds = [];
    for (const w of rawWords) {
      for (const s of w.strokes) {
        for (let i = 0; i < s.length; i++) {
          if (s[i][3] != null) ps.push(s[i][3]);
          if (i > 0) {
            const dt = s[i][2] - s[i - 1][2];
            if (dt > 0) {
              const d = Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]) / w.xh;
              speeds.push((d / dt) * 1000);
            }
          }
        }
      }
    }
    let hasPressure = false;
    let pMean = 0.5;
    if (ps.length > 20) {
      const m = ps.reduce((a, b) => a + b, 0) / ps.length;
      const v = ps.reduce((a, b) => a + (b - m) * (b - m), 0) / ps.length;
      const distinct = new Set(ps.map((p) => Math.round(p * 50))).size;
      hasPressure = v > 0.003 && distinct > 5;
      pMean = m || 0.5;
    }
    const vMed = speeds.length ? A.median(speeds) : 1;
    return { hasPressure, pMean, vMed };
  }

  // Per-word work is cached (keyed by the raw word object) so adding one word to a large set
  // only costs one alignment. The cache is invalidated when the pressure / speed statistics
  // or the writer's overall slant move noticeably.
  const cache = new WeakMap();

  function statsKey(stats) {
    return [stats.hasPressure ? 1 : 0, Math.round((stats.pMean || 0.5) * 20), Math.round(Math.log(stats.vMed || 1) * 5)].join('|');
  }

  // Words that use none of the writer's ascender / descender proportions (only a, c, e, m, n, o,
  // r, s, u, v, w, x, z) are sized from their own x-height alone, so a new profile can't change them.
  const needsProfile = (text) => /[^acemnorsuvwxz\s.,]/.test(text);
  const symbolOnly = (text) => !/[A-Za-z0-9]/.test(text);

  function alignAll(rawWords, stats) {
    const sk = statsKey(stats);
    const entries = rawWords.map((raw) => {
      let e = cache.get(raw);
      if (!e) {
        e = {};
        cache.set(raw, e);
      }
      if (e.sk !== sk) {
        e.sk = sk;
        e.fit1 = null;
        e.pk = null;
        e.aligned = null;
      }
      return e;
    });

    // Pass 1: size each word from its own letters, then learn this writer's proportions
    // (how tall their b/d/h/k/l are, how deep their descenders go).
    entries.forEach((e, i) => {
      if (!e.fit1) e.fit1 = A.fitView(rawWords[i], stats);
    });
    const profile = A.learnProfile(entries.map((e) => e.fit1.res));
    // coarse key, so adding one word doesn't re-size every word that was already done
    const pk = [profile.asc, profile.tee, profile.tall, profile.desc].map((v) => v.toFixed(1)).join('|') + '|' + (profile.s === undefined ? 'x' : profile.s.toFixed(2) + '|' + profile.dy.toFixed(1));

    // Pass 2: re-size words that depend on those proportions.
    entries.forEach((e, i) => {
      if (e.pk !== pk) {
        const text = rawWords[i].text;
        if (profile.s !== undefined && symbolOnly(text)) e.fit2 = A.fitFixed(rawWords[i], stats, { s: profile.s, dy: profile.dy });
        else e.fit2 = needsProfile(text) ? A.fitView(rawWords[i], stats, profile) : e.fit1;
        e.pk = pk;
        e.aligned = null;
      }
    });

    const slants = entries.filter((e) => e.fit2.prep.slant !== null).map((e) => e.fit2.prep.slant);
    const slantHint = slants.length >= 3 ? A.median(slants) : undefined;
    const hk = slantHint === undefined ? 'none' : Math.round(slantHint / 0.02);
    const aligned = rawWords.map((raw, i) => {
      const e = entries[i];
      if (!e.aligned || e.hk !== hk) {
        const own = e.fit2.prep.slant;
        const sameAsFit = e.fit2.res && e.fit2.res.ok && own !== null && (slantHint === undefined || Math.abs(own - slantHint) <= 0.1);
        let res = e.fit2.res;
        if (!sameAsFit) {
          try {
            res = A.alignWord(raw, { stats, slantHint, prepared: e.fit2.prep });
          } catch (err) {
            res = { ok: false, reason: String(err && err.message ? err.message : err) };
          }
        }
        e.aligned = Object.assign({ text: raw.text, ownSlant: own }, res);
        e.hk = hk;
      }
      return e.aligned;
    });
    return { aligned, profile };
  }

  /** ~20 points spread along all of a unit's ink, left edge at x = 0 (baseline stays at y = 0). */
  function shapeSample(u) {
    if (u._shape) return u._shape;
    const strokes = u.strokes.map((s) => s.pts).concat(u.marks.map((m) => m.pts));
    const lens = strokes.map((pts) => G.pathLength(pts));
    const total = lens.reduce((a, b) => a + b, 0) || 1;
    const out = [];
    strokes.forEach((pts, i) => {
      const n = Math.max(2, Math.round((20 * lens[i]) / total));
      for (const p of G.resample(pts, Math.max(lens[i] / n, 1e-3))) out.push([p.x - u.box.minX, p.y]);
    });
    u._shape = out;
    return out;
  }

  /** Mean nearest-point distance both ways between two point sets. */
  function shapeDistance(a, b) {
    const oneWay = (p, q) => {
      let sum = 0;
      for (const [x, y] of p) {
        let best = Infinity;
        for (const [u, v] of q) {
          const d = (x - u) * (x - u) + (y - v) * (y - v);
          if (d < best) best = d;
        }
        sum += Math.sqrt(best);
      }
      return sum / p.length;
    };
    return 0.5 * (oneWay(a, b) + oneWay(b, a));
  }

  /** The shape of a unit alone: its ink stretched to fill a 1 x 1 box, so size doesn't matter. */
  function shapeOnly(u) {
    if (u._shapeOnly) return u._shapeOnly;
    const pts = shapeSample(u);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const w = Math.max(maxX - minX, 0.15);
    const h = Math.max(maxY - minY, 0.15);
    u._shapeOnly = pts.map(([x, y]) => [(x - minX) / w, (y - minY) / h]);
    return u._shapeOnly;
  }

  /** How different two units look: shape first, then how far apart their sizes are. */
  function lookDistance(a, b) {
    const ha = Math.max(a.box.maxY - a.box.minY, 0.15);
    const hb = Math.max(b.box.maxY - b.box.minY, 0.15);
    const wa = Math.max(a.box.maxX - a.box.minX, 0.15);
    const wb = Math.max(b.box.maxX - b.box.minX, 0.15);
    return shapeDistance(shapeOnly(a), shapeOnly(b)) + 0.1 * Math.abs(Math.log(ha / hb)) + 0.06 * Math.abs(Math.log(wa / wb));
  }

  /**
   * Letters written on their own are always cut correctly, so they are a clean reference for what
   * each letter looks like. A cut-out letter (from a word) that looks clearly more like a
   * *different* letter's reference than its own was probably cut in the wrong place, and gets
   * u.wrong = 1. Only letters with at least two references can be judged.
   */
  // Letters that have the same shape once size is removed (a stem is a stem at any height), so a
  // letter that looks like one of these is not a sign it was cut wrongly.
  const LOOKALIKES = ['il1|!jI', 'oO0', ".,'`"];
  // Plain strokes and punctuation: their shape alone says too little (and two isolated examples
  // can't show how they look when written in a word), so they are never called wrong.
  const NO_SHAPE_CHECK = "il1|!jI.,'`:;";
  function lookAlike(a, b) {
    if (a.toLowerCase() === b.toLowerCase()) return true;
    return LOOKALIKES.some((g) => g.includes(a) && g.includes(b));
  }

  function markWrongOnes(byChar) {
    const refs = [];
    for (const [ch, list] of byChar) {
      const iso = list.filter((u) => u.iso);
      if (iso.length >= 2 && /[A-Za-z0-9]/.test(ch)) refs.push({ ch, units: iso });
    }
    // recompute only when a new letter gets references, or every few more references, not for each one added
    const sig = refs.map((r) => r.ch).join('') + ':' + Math.floor(refs.reduce((n, r) => n + r.units.length, 0) / 6);
    if (refs.length < 6) {
      for (const list of byChar.values()) for (const u of list) u.wrong = 0;
      return;
    }
    for (const [ch, list] of byChar) {
      const own = refs.find((r) => r.ch === ch);
      for (const u of list) {
        if (u.iso || !own || NO_SHAPE_CHECK.includes(ch)) {
          u.wrong = 0;
          continue;
        }
        if (u._wrongSig === sig) continue;
        u._wrongSig = sig;
        const dist = (units) => (units.length ? Math.min(...units.map((v) => lookDistance(u, v))) : Infinity);
        const dOwn = dist(own.units);
        let dOther = Infinity;
        for (const r of refs) if (!lookAlike(ch, r.ch)) dOther = Math.min(dOther, dist(r.units));
        u._dOwn = dOwn;
        u.wrong = dOther < 0.6 * dOwn && dOwn - dOther > 0.03 ? 1 : 0;
      }
    }
    // Safety valve: if this would call more than one letter in ten wrong, the references and the
    // words probably look too different (neat single letters against quick writing) for the
    // comparison to mean anything for this writer, so don't act on it.
    const cut = [];
    for (const list of byChar.values()) for (const u of list) if (!u.iso) cut.push(u);
    if (cut.length >= 30 && cut.filter((u) => u.wrong).length > 0.1 * cut.length) for (const u of cut) u.wrong = 0;
  }

  const oddCache = new Map(); // char -> the units it was last computed for

  /**
   * Flag examples of a letter that look unlike the writer's other examples of it. A letter that
   * was cut in the wrong place (half of a neighbour, a stray loop) differs from its siblings, so
   * u.odd gets large and the synthesizer avoids it. Needs a few examples of the letter. Groups
   * that haven't changed since the last build are skipped.
   */
  /**
   * A × written as a speck (a fraction of the size of the writer's own +) is a dot to the reader, and in "9.81 × 4.5" a
   * second decimal point. Left out of the pools it counts as not written yet, so plain text and math draw a clean one and
   * the writer is told it is missing. The examples stay in allByChar, marked `speck`.
   */
  function dropSpecks(byChar) {
    const list = byChar.get('×');
    if (!list || !list.length) return [];
    const size = (u) => Math.max(u.box.maxX - u.box.minX, u.box.maxY - u.box.minY);
    const plus = byChar.get('+');
    const ref = plus && plus.length ? A.median(plus.map(size)) : 1;
    if (A.median(list.map(size)) >= 0.4 * ref) return [];
    for (const u of list) u.speck = true;
    byChar.delete('×');
    return ['×'];
  }

  /**
   * Commas and full stops cut out of words are often not one: in the user's data 55 commas held floating specks (0.09 x-heights
   * tall, 0.6 above the line: "x = -1, 1" lost its comma) and strokes longer than a letter, and full stops 1.2 tall. Only the
   * ones with the shape of the mark stay in byChar (all of them stay in allByChar), and only when at least two are left.
   */
  const PUNCT_SHAPE = {
    '.': (b) => b.maxX - b.minX <= 0.35 && b.maxY - b.minY <= 0.35 && b.maxY <= 0.55 && b.minY >= -0.35,
    ',': (b) => b.maxY - b.minY >= 0.12 && b.maxY - b.minY <= 0.8 && b.maxX - b.minX <= 0.45 && b.maxY <= 0.6 && b.minY >= -0.75 && b.minY <= 0.15,
  };
  function tidyPunctuation(byChar) {
    const dropped = {};
    for (const ch of Object.keys(PUNCT_SHAPE)) {
      const list = byChar.get(ch);
      if (!list || !list.length) continue;
      const good = list.filter((u) => u.iso || PUNCT_SHAPE[ch](u.box));
      if (good.length < 2 || good.length === list.length) continue;
      byChar.set(ch, good);
      dropped[ch] = list.length - good.length;
    }
    return dropped;
  }

  function markOddOnes(byChar) {
    for (const [ch, list] of byChar) {
      const prev = oddCache.get(ch);
      if (prev && prev.length === list.length && prev.every((u, i) => u === list[i])) continue;
      oddCache.set(ch, list.slice());
      for (const u of list) u.odd = 0;
      if (list.length < 4) continue;
      const shapes = list.map(shapeSample);
      // compare each example with at most 14 others, evenly spread
      const step = Math.max(1, Math.floor(list.length / 14));
      const score = list.map((_, i) => {
        const d = [];
        for (let j = 0; j < list.length; j += step) if (j !== i) d.push(shapeDistance(shapes[i], shapes[j]));
        return A.median(d);
      });
      const med = A.median(score);
      const mad = A.median(score.map((v) => Math.abs(v - med)));
      list.forEach((u, i) => {
        u.odd = Math.min(4, Math.max(0, (score[i] - med) / (mad * 1.5 + 0.03)));
      });
    }
  }

  // ---- rhythm: how this writer's lines behave -------------------------------------------

  /** Robust standard deviation (median absolute deviation), 0 for fewer than 3 values. */
  function robustSd(v) {
    if (v.length < 3) return 0;
    const m = A.median(v);
    return 1.4826 * A.median(v.map((x) => Math.abs(x - m)));
  }

  /** Lag-1 correlation within lines, pooled; series is a list of arrays. */
  function pooledRho(series) {
    let num = 0;
    let den = 0;
    for (const s of series) {
      for (let i = 0; i < s.length; i++) den += s[i] * s[i];
      for (let i = 1; i < s.length; i++) num += s[i] * s[i - 1];
    }
    return den > 1e-12 ? Math.max(0, Math.min(0.9, num / den)) : 0;
  }

  /**
   * Measure how the writer's full lines behave, from words written as part of a line:
   * gaps between words, how the baseline wanders and slopes, how size and slant drift.
   * Distances are in the writer's own x-heights. Returns {learned: false} until there are
   * enough lines, in which case the synthesizer uses generic values.
   */
  function computeRhythm(rawWords, aligned) {
    const lines = new Map();
    rawWords.forEach((raw, i) => {
      const a = aligned[i];
      if (!raw.line || !a || !a.ok || !a.view) return;
      let left = Infinity;
      let right = -Infinity;
      for (const st of raw.strokes) for (const p of st) {
        if (p[0] < left) left = p[0];
        if (p[0] > right) right = p[0];
      }
      if (!lines.has(raw.line)) lines.set(raw.line, []);
      lines.get(raw.line).push({
        pos: raw.pos || 0,
        left,
        right,
        xh: raw.xh * a.view.s,
        base: raw.baseline + a.view.dy * raw.xh,
        slant: a.ownSlant,
      });
    });
    const gaps = [];
    const baseSeries = [];
    const sizeSeries = [];
    const slopes = [];
    const slantDev = [];
    let nLines = 0;
    for (const words of lines.values()) {
      if (words.length < 3) continue;
      words.sort((p, q) => p.pos - q.pos);
      nLines++;
      const xhLine = A.median(words.map((w) => w.xh));
      for (let k = 1; k < words.length; k++) gaps.push((words[k].left - words[k - 1].right) / xhLine);
      // baseline: straight-line fit across the line, then what is left over
      const cx = words.map((w) => (w.left + w.right) / 2);
      const n = words.length;
      const mx = cx.reduce((a, b) => a + b, 0) / n;
      const my = words.reduce((a, w) => a + w.base, 0) / n;
      let sxx = 0;
      let sxy = 0;
      cx.forEach((x, i) => {
        sxx += (x - mx) * (x - mx);
        sxy += (x - mx) * (words[i].base - my);
      });
      const slope = sxx > 1e-9 ? sxy / sxx : 0;
      slopes.push(Math.atan(slope));
      baseSeries.push(words.map((w, i) => (w.base - (my + slope * (cx[i] - mx))) / xhLine));
      const logs = words.map((w) => Math.log(w.xh / xhLine));
      const lm = logs.reduce((a, b) => a + b, 0) / n;
      sizeSeries.push(logs.map((v) => v - lm));
      const sl = words.filter((w) => w.slant !== null && w.slant !== undefined).map((w) => w.slant);
      if (sl.length >= 3) {
        const med = A.median(sl);
        sl.forEach((v) => slantDev.push(v - med));
      }
    }
    if (nLines < 3 || gaps.length < 10) return { learned: false, lines: nLines };
    // Each word's size / baseline / slant is itself an estimate, and a noisy one for short words
    // or ambiguous letters, so measured drift is partly measurement noise (on real handwriting it
    // comes out several times larger than people actually vary). Keep it within human ranges,
    // and assume drift is smooth along a line, since noise also hides the correlation.
    const gapMean = Math.max(0.2, A.median(gaps));
    return {
      learned: true,
      lines: nLines,
      gapMean,
      gapSd: Math.min(robustSd(gaps), 0.35 * gapMean),
      baseSd: Math.min(robustSd(baseSeries.flat()), 0.1),
      baseRho: Math.max(0.4, pooledRho(baseSeries)),
      sizeSd: Math.min(robustSd(sizeSeries.flat()), 0.1),
      sizeRho: Math.max(0.4, pooledRho(sizeSeries)),
      slopeSd: Math.min(robustSd(slopes), 0.03),
      slantSd: Math.min(robustSd(slantDev), 0.07),
    };
  }

  /**
   * 0..1 for how far a cut-out letter is from this writer's own single-letter version of it,
   * relative to the other cut-outs of that letter (0 = typical, 1 = among the furthest).
   */
  function markFarOnes(byChar) {
    for (const list of byChar.values()) {
      const cut = list.filter((u) => !u.iso && typeof u._dOwn === 'number' && isFinite(u._dOwn));
      if (cut.length < 6) {
        for (const u of list) u.far = 0;
        continue;
      }
      const d = cut.map((u) => u._dOwn).sort((a, b) => a - b);
      const q50 = d[d.length >> 1];
      const q90 = d[Math.floor(d.length * 0.9)];
      const span = Math.max(q90 - q50, 1e-6);
      for (const u of list) u.far = u.iso || typeof u._dOwn !== 'number' ? 0 : Math.min(1, Math.max(0, (u._dOwn - q50) / span));
    }
  }

  // ---- closed bowls -------------------------------------------------------------------------
  function segCross(a, b, c, d) {
    const o = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    return o(a, b, c) > 0 !== o(a, b, d) > 0 && o(c, d, a) > 0 !== o(c, d, b) > 0;
  }

  /** Does a pen stroke of this letter close on itself (cross itself, or come back to where it was)? */
  function hasBowl(u) {
    if (u._bowl !== undefined) return u._bowl;
    let found = false;
    for (const s of u.strokes) {
      const p = s.pts;
      const n = p.length;
      if (n < 8 || found) continue;
      const len = [0];
      for (let i = 1; i < n; i++) len.push(len[i - 1] + Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y));
      for (let i = 0; i < n - 1 && !found; i++) {
        for (let j = i + 6; j < n - 1; j++) {
          if (segCross(p[i], p[i + 1], p[j], p[j + 1])) {
            found = true;
            break;
          }
        }
      }
      for (let i = 0; i < n && !found; i++) {
        for (let j = i + 1; j < n; j++) {
          if (len[j] - len[i] > 0.9 && Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y) < 0.1) {
            found = true;
            break;
          }
        }
      }
    }
    u._bowl = found;
    return found;
  }

  /**
   * For letters this writer's single-letter version closes (a, e, o, d, ...) and which they close
   * in most of their words too, a cut-out copy that stays open is probably cut wrongly (an "a" that
   * reads as a "u"). Flag those.
   */
  function markOpenOnes(byChar) {
    for (const list of byChar.values()) {
      const iso = list.filter((u) => u.iso);
      const cut = list.filter((u) => !u.iso);
      const refsClosed = iso.length >= 2 && iso.every(hasBowl);
      const closedShare = cut.length ? cut.filter(hasBowl).length / cut.length : 0;
      const applies = refsClosed && cut.length >= 6 && closedShare >= 0.6;
      for (const u of list) u.open = applies && !u.iso && !hasBowl(u) ? 1 : 0;
    }
  }

  // ---- stray scraps ---------------------------------------------------------------------------
  function pieceLength(piece) {
    let n = 0;
    for (let i = 1; i < piece.pts.length; i++) n += Math.hypot(piece.pts[i].x - piece.pts[i - 1].x, piece.pts[i].y - piece.pts[i - 1].y);
    return n;
  }

  /**
   * A cut-out letter that has more pen pieces than this writer's single-letter version, where the extra
   * ones are tiny, has picked up a scrap of its neighbour (the dot of an i, the end of a comma): the
   * "or" that turns into "ori". Flag those.
   */
  function markStrayOnes(byChar) {
    for (const list of byChar.values()) {
      const iso = list.filter((u) => u.iso).map((u) => u.strokes.length + u.marks.length);
      const k = iso.length >= 2 && iso.every((n) => n === iso[0]) ? iso[0] : 0;
      for (const u of list) {
        u.stray = 0;
        if (!k || u.iso) continue;
        const pieces = u.strokes.concat(u.marks);
        if (pieces.length <= k) continue;
        const lens = pieces.map(pieceLength).sort((a, b) => a - b);
        const extra = lens.slice(0, pieces.length - k).reduce((a, b) => a + b, 0);
        if (extra < 0.6) u.stray = 1;
      }
    }
  }

  function inkExtent(u) {
    let a = Infinity;
    let b = -Infinity;
    let c = Infinity;
    let d = -Infinity;
    for (const s of u.strokes) {
      for (const p of s.pts) {
        if (p.x < a) a = p.x;
        if (p.x > b) b = p.x;
        if (p.y < c) c = p.y;
        if (p.y > d) d = p.y;
      }
    }
    return { w: b - a, h: d - c };
  }

  /**
   * Letters written on their own come out wider and taller than the same letters inside a word.
   * Replace each single letter by a copy shrunk by how this writer's in-word versions compare
   * (never enlarged). The originals are left alone, so this can run on every rebuild.
   */
  /** A copy of a unit scaled by f.fx across and f.fy up, from its left edge and the baseline. The original is untouched. */
  function scaleUnit(u, f) {
    const x0 = f.x0 === undefined ? u.box.minX : f.x0; // a letter of a recorded word is scaled about the word's left edge, so it keeps its place in the word
    const up = f.dy || 0; // moved up (or down, if negative) by this much after scaling
    const mapPt = (p) => ({ ...p, x: x0 + (p.x - x0) * f.fx, y: p.y * f.fy + up });
    const dir = (e) => {
      const dx = e.dx * f.fx;
      const dy = e.dy * f.fy;
      const l = Math.hypot(dx, dy) || 1;
      return { ...e, x: x0 + (e.x - x0) * f.fx, y: e.y * f.fy + up, dx: dx / l, dy: dy / l };
    };
    return {
      ...u,
      strokes: u.strokes.map((st) => ({ ...st, pts: st.pts.map(mapPt) })),
      marks: u.marks.map((m) => ({ ...m, pts: m.pts.map(mapPt) })),
      entry: dir(u.entry),
      exit: dir(u.exit),
      box: { minX: x0 + (u.box.minX - x0) * f.fx, maxX: x0 + (u.box.maxX - x0) * f.fx, minY: u.box.minY * f.fy + up, maxY: u.box.maxY * f.fy + up },
    };
  }

  /**
   * A slash written on the pad is often far taller than anything else the writer makes (three x-heights against
   * letters that top out around two), which looks wrong in "9/5". Scale it down, evenly, to the writer's own
   * ascender height. Copies replace the originals, so this can run on every rebuild.
   */
  function tidyTallSymbols(byChar, allByChar, profile) {
    const top = (profile && profile.asc ? profile.asc : 1.85) + 0.25;
    for (const ch of ['/']) {
      const list = allByChar.get(ch);
      if (!list) continue;
      const pool = byChar.get(ch);
      list.forEach((u, i) => {
        const h = u.box.maxY - Math.min(0, u.box.minY);
        if (h <= top) return;
        const c = scaleUnit(u, { fx: top / h, fy: top / h });
        list[i] = c;
        if (pool) pool.forEach((p, k) => p === u && (pool[k] = c));
      });
    }
  }

  /**
   * An apostrophe or a quote written on its own has nothing on the pad to size it against, so it lands wherever the writer
   * put it: 3.3 x-heights above the baseline in one writer's data, a line and a half over the tops of their letters, so
   * "Withey's" came out with the mark floating above the line above. Marks like these hang from the tops of the ascenders.
   * A mark that is too high is replaced by a copy moved down; the originals are left alone, so this can run on every rebuild.
   */
  function lowerHighMarks(byChar, allByChar, profile) {
    const top = profile && profile.asc ? profile.asc : 1.85;
    for (const ch of ["'", '"', '`']) {
      const list = allByChar.get(ch);
      if (!list) continue;
      const pool = byChar.get(ch);
      list.forEach((u, i) => {
        if (u.box.maxY <= top + 0.25) return;
        const c = scaleUnit(u, { fx: 1, fy: 1, dy: top - u.box.maxY });
        list[i] = c;
        if (pool) pool.forEach((p, k) => p === u && (pool[k] = c));
      });
    }
  }

  /**
   * A letter written on its own often starts with a short, nearly flat run-in stroke before it turns down into the
   * letter (the little tail on an "m"), which the writer does not make inside a word. Cut that run-in off: a copy
   * of the unit without it. Anything else is returned as it is.
   */
  function trimRunIn(u) {
    const st0 = u.strokes[0];
    if (!st0 || st0.pts.length < 8) return u;
    const pts = st0.pts;
    const ang = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
    // the opening direction, from the first few points
    const a0 = ang(pts[0], pts[Math.min(3, pts.length - 1)]);
    if (Math.abs(Math.sin(a0)) > 0.55 || Math.cos(a0) < 0) return u; // not an opening that runs to the right, flat-ish
    let len = 0;
    let k = -1;
    for (let i = 1; i < pts.length - 2; i++) {
      len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      if (len > 0.45) break;
      const next = ang(pts[i], pts[Math.min(i + 3, pts.length - 1)]);
      if (next < -1.0 && next > -2.4 && len > 0.04) {
        // now heading steeply down (y is up, so a negative angle is down): the run-in ends here
        k = i;
        break;
      }
    }
    if (k < 0) return u;
    const rest = pts.slice(k);
    const strokes = [{ ...st0, pts: rest }].concat(u.strokes.slice(1));
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const piece of strokes.concat(u.marks)) {
      for (const p of piece.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    const d = Math.hypot(rest[2].x - rest[0].x, rest[2].y - rest[0].y) || 1;
    const entry = { ...u.entry, x: rest[0].x, y: rest[0].y, dx: (rest[2].x - rest[0].x) / d, dy: (rest[2].y - rest[0].y) / d };
    return { ...u, strokes, entry, box: { minX, maxX, minY, maxY }, trimmed: true };
  }

  function shrinkSingleLetters(byChar, allByChar) {
    const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
    // an accented letter is sized like its plain letter
    const kind = (c) => {
      const ch = c.normalize('NFD')[0];
      return /[a-z]/.test(ch) ? 'l' : /[A-Z]/.test(ch) ? 'u' : /[0-9]/.test(ch) ? 'd' : null;
    };
    const per = new Map();
    const pooled = { l: { x: [], y: [] }, u: { x: [], y: [] }, d: { x: [], y: [] } };
    for (const [ch, list] of allByChar) {
      const k = kind(ch);
      if (!k) continue;
      const iso = list.filter((u) => u.iso && !u.skipped).map(inkExtent);
      const cut = list.filter((u) => !u.iso && !u.skipped).map(inkExtent);
      if (!iso.length || cut.length < 3) continue;
      const fx = med(cut.map((e) => e.w)) / med(iso.map((e) => e.w));
      const fy = med(cut.map((e) => e.h)) / med(iso.map((e) => e.h));
      if (!isFinite(fx) || !isFinite(fy)) continue;
      per.set(ch, { fx, fy, n: cut.length });
      pooled[k].x.push(fx);
      pooled[k].y.push(fy);
    }
    const clamp = (v) => Math.min(1, Math.max(0.6, v));
    const factorFor = (ch) => {
      const k = kind(ch);
      if (!k || pooled[k].x.length < 3) return null;
      const px = med(pooled[k].x);
      const py = med(pooled[k].y);
      const own = per.get(ch);
      if (!own) return { fx: clamp(px), fy: clamp(py) };
      const wgt = own.n / (own.n + 1); // a few examples are enough to go on; none at all falls back to the pooled ratio
      return { fx: clamp(wgt * own.fx + (1 - wgt) * px), fy: clamp(wgt * own.fy + (1 - wgt) * py) };
    };
    for (const [ch, list] of allByChar) {
      const f = factorFor(ch);
      const swap = new Map();
      if (!f || (f.fx > 0.98 && f.fy > 0.98)) {
        // no shrinking needed, but a run-in stroke is still trimmed
        list.forEach((u, i) => {
          if (!u.iso) return;
          const c = trimRunIn(u);
          if (c === u) return;
          swap.set(u, c);
          list[i] = c;
        });
        const pool = byChar.get(ch);
        if (pool) pool.forEach((u, i) => swap.has(u) && (pool[i] = swap.get(u)));
        continue;
      }
      list.forEach((u, i) => {
        if (!u.iso) return;
        const c = scaleUnit(trimRunIn(u), f);
        swap.set(u, c);
        list[i] = c;
      });
      const inPool = byChar.get(ch);
      if (inPool) inPool.forEach((u, i) => swap.has(u) && (inPool[i] = swap.get(u)));
    }
  }

  /**
   * People do not write every word at the same size, and the aligner fits each word on its own, so a word that is mostly
   * small letters with one tall one (like "brown") comes out with an x-height well under that of the rest, and next to
   * the other words it looks like it is written half size. Each word is brought to the writer's usual x-height, in steps
   * of 5% so a new sample does not change every word (copies are kept per word, so the units stay the same objects from
   * one build to the next, which the other caches rely on).
   */
  const XHEIGHT_LETTERS = 'acemnorsuvwxz';
  const sizedCache = new WeakMap(); // aligned word -> Map(factor -> copy of it)
  function sizeNormalize(aligned) {
    const xh = (w) => w.units.filter((u) => XHEIGHT_LETTERS.includes(u.ch) && u.strokes.length).map((u) => { const e = inkExtent(u); return e.h; });
    const per = aligned.map((w) => (w.ok && w.units.length ? xh(w) : []));
    const pooled = [].concat(...per.map((h, i) => (aligned[i].units.some((u) => u.iso) ? [] : h)));
    if (pooled.length < 30) return aligned;
    const target = Math.round(A.median(pooled) * 40) / 40;
    return aligned.map((w, i) => {
      const hs = per[i];
      if (!w.ok || hs.length < 2 || w.units.some((u) => u.iso)) return w;
      const raw = target / A.median(hs);
      const f = Math.round(Math.min(1.3, Math.max(0.75, raw)) * 20) / 20;
      if (f === 1) return w;
      let byF = sizedCache.get(w);
      if (!byF) sizedCache.set(w, (byF = new Map()));
      if (!byF.has(f)) {
        const x0 = Math.min(...w.units.map((u) => u.box.minX));
        // view.s converts the word's own units back to the guide's, and the units are now f times bigger
        byF.set(f, { ...w, units: w.units.map((u) => scaleUnit(u, { fx: f, fy: f, x0 })), view: w.view ? { ...w.view, s: w.view.s / f } : w.view });
      }
      return byF.get(f);
    });
  }

  const digitSized = new WeakMap();
  /**
   * Digits cut out of recorded words come out inconsistent. Inside one number the same writer's digits differ by a third of a
   * digit in height and by up to half a digit in where they sit (in "1234" the 1 is tall and low and the 4 sits high), where
   * digits written on their own differ by 2%. With no letters to go by, the aligner cannot tell the writer's size and baseline
   * from its own error, and in dense math that is what looks wobbly. So each digit cut out of a word is brought to the size
   * and baseline that this writer's digits of that kind usually have (the height their median over all the cut ones, which also
   * keeps the in-word size a little smaller than their single digits as it should be; the baseline from their single digits,
   * since digits sit on it), and a decimal point is put on the baseline. Needs a dozen digits to know what usual is; mis-cut ones that are far off (under 0.9 or over 2.6 letter heights)
   * are left alone, as they are neither measured nor mended. Copies replace the originals; `words` are the raw words, same order.
   */
  function digitNormalize(aligned, words) {
    const per = new Map();
    const all = { h: [], b: [] };
    const isDigit = (u) => /[0-9]/.test(u.ch) && u.strokes.length > 0;
    const plausible = (u) => {
      const h = u.box.maxY - u.box.minY;
      return h >= 0.9 && h <= 2.6;
    };
    const isoB = new Map(); // where the writer's own single digits sit: the baseline is a fact, so that is where every digit goes
    const isoAll = [];
    aligned.forEach((w, wi) => {
      if (!w.ok || !words[wi] || !words[wi].iso) return;
      for (const u of w.units) {
        if (!isDigit(u) || !plausible(u)) continue;
        if (!isoB.has(u.ch)) isoB.set(u.ch, []);
        isoB.get(u.ch).push(u.box.minY);
        isoAll.push(u.box.minY);
      }
    });
    aligned.forEach((w, wi) => {
      if (!w.ok || (words[wi] && words[wi].iso)) return;
      for (const u of w.units) {
        if (!isDigit(u) || !plausible(u)) continue;
        if (!per.has(u.ch)) per.set(u.ch, { h: [], b: [] });
        per.get(u.ch).h.push(u.box.maxY - u.box.minY);
        per.get(u.ch).b.push(u.box.minY);
        all.h.push(u.box.maxY - u.box.minY);
        all.b.push(u.box.minY);
      }
    });
    if (all.h.length < 12) return aligned;
    const poolH = A.median(all.h);
    const poolB = A.median(all.b);
    const ref = (ch) => {
      const r = per.get(ch);
      const n = r ? r.h.length : 0;
      const own = n / (n + 3); // a few examples are enough to go on, none at all falls back to digits in general
      const h = own * (n ? A.median(r.h) : 0) + (1 - own) * poolH;
      const mine = isoB.get(ch);
      const b = mine ? A.median(mine) : isoAll.length >= 3 ? A.median(isoAll) : own * (n ? A.median(r.b) : 0) + (1 - own) * poolB;
      return { h, b };
    };
    const q = (v) => Math.round(v * 20) / 20;
    return aligned.map((w, wi) => {
      if (!w.ok || (words[wi] && words[wi].iso)) return w;
      const hasDigit = w.units.some(isDigit);
      if (!hasDigit) return w;
      const fixes = w.units.map((u) => {
        if (isDigit(u) && plausible(u)) {
          const r = ref(u.ch);
          const fy = q(Math.min(1.3, Math.max(0.75, r.h / (u.box.maxY - u.box.minY))));
          const dy = q(Math.min(0.45, Math.max(-0.45, r.b - u.box.minY * fy)));
          return fy === 1 && dy === 0 ? null : { fy, dy };
        }
        if (u.ch === '.' && u.strokes.length) {
          const dy = q(Math.min(0.4, Math.max(-0.4, 0.05 - u.box.minY))); // a decimal point sits on the baseline
          return dy === 0 ? null : { fy: 1, dy };
        }
        return null;
      });
      if (fixes.every((f) => !f)) return w;
      const sig = fixes.map((f) => (f ? f.fy + ',' + f.dy : '-')).join(' ');
      const hit = digitSized.get(w);
      if (hit && hit.sig === sig) return hit.word;
      const units = w.units.map((u, i) => {
        const f = fixes[i];
        if (!f) return u;
        const x0 = (u.box.minX + u.box.maxX) / 2; // grows or shrinks about its middle, so it does not run into its neighbour
        return scaleUnit(u, { fx: f.fy, fy: f.fy, x0, dy: f.dy });
      });
      const word = { ...w, units };
      digitSized.set(w, { sig, word });
      return word;
    });
  }

  /**
   * The white space either side of the point in the writer's own decimal numbers ("2.36"), in x-heights: {median, sd} or null
   * with fewer than 5 such words. Read off the raw strokes: the point is the word's smallest stroke, the gap on each side is
   * from the nearest ink of the digits beside it, measured in the word's tallest stroke (a digit's height) and turned into
   * x-heights by the writer's usual single-digit height.
   */
  function rawDotGap(words, byChar) {
    const heights = [];
    for (const d of '0123456789') for (const u of byChar.get(d) || []) if (u.iso && u.strokes.length) heights.push(u.box.maxY - u.box.minY);
    if (heights.length < 5) return null;
    const digitH = A.median(heights);
    const gaps = [];
    for (const w of words) {
      if (!/^[0-9]+\.[0-9]+$/.test(w.text) || w.strokes.length < 3) continue;
      const bb = w.strokes.map((st) => {
        const xs = st.map((p) => p[0]);
        const ys = st.map((p) => p[1]);
        return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
      });
      const H = Math.max(...bb.map((b) => b.y1 - b.y0));
      const size = (b) => Math.max(b.x1 - b.x0, b.y1 - b.y0);
      let di = 0;
      for (let i = 1; i < bb.length; i++) if (size(bb[i]) < size(bb[di])) di = i;
      const dot = bb[di];
      if (!(H > 0) || size(dot) > 0.3 * H) continue; // no stroke small enough to be the point
      const cx = (dot.x0 + dot.x1) / 2;
      const left = bb.filter((b, i) => i !== di && (b.x0 + b.x1) / 2 < cx);
      const right = bb.filter((b, i) => i !== di && (b.x0 + b.x1) / 2 > cx);
      if (!left.length || !right.length) continue;
      gaps.push(((dot.x0 - Math.max(...left.map((b) => b.x1))) / H) * digitH);
      gaps.push(((Math.min(...right.map((b) => b.x0)) - dot.x1) / H) * digitH);
    }
    if (gaps.length < 10) return null;
    return { median: Math.max(0, Math.min(0.6, A.median(gaps))), sd: Math.min(0.25, robustSd(gaps)) };
  }

  function buildStyle(rawWords) {
    const words = rawWords.filter((w) => w && w.strokes && w.strokes.length && w.text);
    const stats = computeStats(words);
    const alignedAll = alignAll(words, stats);
    const profile = alignedAll.profile;
    const aligned = digitNormalize(sizeNormalize(alignedAll.aligned), words);

    const byChar = new Map();
    const allByChar = new Map();
    const slants = [];
    const gaps = [];
    let joinsMid = 0;
    let joins = 0;
    const failed = [];
    const suspect = [];

    aligned.forEach((w, wi) => {
      if (!w.ok) {
        failed.push({ index: wi, text: w.text, reason: w.reason });
        return;
      }
      slants.push(w.slant);
      w.units.forEach((u, idx) => {
        u.wid = wi;
        u.idx = idx;
        u.id = wi + ':' + idx;
        u.word = w;
        u.iso = !!(words[wi] && words[wi].iso); // written on its own, so never mis-cut
        u.dev = A.deviation(u, profile);
        // letters the writer has crossed out in the letter check stay out of the pool
        const crossed = words[wi] && words[wi].skip;
        u.skipped = !!(crossed && crossed.some((c) => c.i === idx && c.ch === u.ch));
        if (!allByChar.has(u.ch)) allByChar.set(u.ch, []);
        allByChar.get(u.ch).push(u);
        if (!u.skipped) {
          if (!byChar.has(u.ch)) byChar.set(u.ch, []);
          byChar.get(u.ch).push(u);
        }
        if (idx > 0) {
          const p = w.units[idx - 1];
          joins++;
          if (p.exit.mid && u.entry.mid) joinsMid++;
          else if (!p.exit.mid && !u.entry.mid) gaps.push(u.box.minX - p.box.maxX);
        }
      });
    });

    // Words worth a second look: alignment cost that is an outlier against this writer's own
    // words, or a letter whose shape contradicts its character (e.g. a descender on an "s").
    const qs = aligned.filter((w) => w.ok && w.units.length > 1).map((w) => w.quality);
    const qMed = A.median(qs);
    const qMad = A.median(qs.map((q) => Math.abs(q - qMed)));
    const qLimit = Math.max(qMed + 4 * qMad, qMed * 2, 0.8);
    aligned.forEach((w, wi) => {
      if (!w.ok) return;
      const badShape = w.units.some((u) => u.hc > 0.8);
      if ((w.units.length > 1 && qs.length >= 5 && w.quality > qLimit) || badShape) {
        suspect.push({ index: wi, text: w.text, quality: w.quality });
        w.suspect = true;
      }
    });

    const specks = dropSpecks(byChar);
    const misshapen = tidyPunctuation(byChar);
    markOddOnes(byChar);
    markWrongOnes(byChar);
    markFarOnes(byChar);
    markOpenOnes(byChar);
    markStrayOnes(byChar);
    shrinkSingleLetters(byChar, allByChar);
    tidyTallSymbols(byChar, allByChar, profile);
    lowerHighMarks(byChar, allByChar, profile);

    // how close this writer lets neighbouring (unjoined) letters get, by nearest ink
    const clears = [];
    for (const w of aligned) {
      if (!w.ok) continue;
      for (let i = 1; i < w.units.length; i++) {
        const p = w.units[i - 1];
        const u = w.units[i];
        if (p.exit.mid || u.entry.mid || /[^a-zA-Z]/.test(p.ch + u.ch)) continue;
        const c = A.inkBase(p, u);
        if (c !== null) clears.push(c);
      }
    }
    const clearance = clears.length >= 20 ? { median: A.median(clears), sd: robustSd(clears) } : null;

    // Digits and decimal points keep their own distances. Numbers are written airier than words (0.53 against 0.30
    // x-heights between neighbours in one writer's data), and spacing digits like letters made them touch.
    const isDigit = (c) => /[0-9]/.test(c);
    const pairClearance = (test, cap) => {
      const c = [];
      for (const w of aligned) {
        if (!w.ok) continue;
        for (let i = 1; i < w.units.length; i++) {
          const p = w.units[i - 1];
          const u = w.units[i];
          if (p.exit.mid || u.entry.mid || !test(p.ch, u.ch)) continue;
          const b = A.inkBase(p, u);
          if (b !== null) c.push(b);
        }
      }
      return c.length >= 8 ? { median: Math.min(cap, A.median(c)), sd: Math.min(0.25, robustSd(c)) } : null;
    };
    const digitClearance = pairClearance((a, b) => isDigit(a) && isDigit(b), 1);
    // never past 0.6: a point further from its digits than that reads as two numbers. Measured on the raw strokes of the
    // writer's decimal numbers when there are enough (rawDotGap): the aligner's cut-out points are too small to cut reliably,
    // and their boxes gave the cap (0.6 a side) for a writer whose own gaps are about 0.25, so every generated decimal was
    // a quarter wider than theirs (held-out test, Dec 8).
    const dotClearance = rawDotGap(words, byChar) || pairClearance((a, b) => (a === '.' && isDigit(b)) || (b === '.' && isDigit(a)), 0.6);

    const mathGaps = measureMathGaps(aligned);
    const liftGap = gaps.length ? Math.min(0.5, Math.max(-0.05, A.median(gaps))) : 0.1;
    const unitById = new Map();
    for (const list of allByChar.values()) for (const u of list) unitById.set(u.id, u);
    // Words the writer actually wrote, by their letters, so a typed word they have written can be written back
    // from their own strokes. Single letters, words the aligner was unsure of, and words with a crossed-out or
    // implausible letter are left out.
    const wholeWords = new Map();
    for (const w of aligned) {
      if (!w.ok || w.suspect || !w.units.length || w.units.some((u) => u.iso || u.skipped || (u.hc || 0) > 0.8)) continue;
      const core = w.units.map((u) => u.ch).join('').replace(/[.,!?;:]+$/, '');
      if (core.length < 2) continue;
      if (!wholeWords.has(core)) wholeWords.set(core, []);
      wholeWords.get(core).push(w);
    }
    return {
      words: aligned,
      byChar,
      allByChar,
      unitById,
      wholeWords,
      profile,
      clearance,
      digitClearance,
      dotClearance,
      mathGaps, // how far apart this writer puts =, + and brackets from their neighbours (math.js spaces equations with it)
      specks, // characters the writer wrote too small to read (left out of the pools)
      misshapen, // {",": n, ".": n}: commas and full stops cut out of words that did not have the shape of one (left out of the pools)
      rhythm: computeRhythm(words, aligned),
      slant: slants.length ? A.median(slants) : 0,
      liftGap,
      connectivity: joins ? joinsMid / joins : 0,
      hasPressure: stats.hasPressure,
      stats,
      failed,
      suspect,
      count: aligned.filter((w) => w.ok).length,
    };
  }

  /**
   * How much room this writer leaves round the symbols of an equation, from the equations they wrote in the math rounds
   * (x=2, y=mx+b, 2x+3=11, (x+1), f(x)): the gap between the ink boxes of neighbouring symbols, in x-heights, median of each kind.
   * rel: next to = < > ...; bin: next to a + or - between two things (not a leading minus); inner: inside a bracket, between it and
   * what it holds; outer: before an opening bracket ("f(", "3("). A kind with fewer than 6 pairs is left out (math.js keeps its
   * own number for it). Clamped, so one odd word cannot spread an equation across the page or glue it shut.
   * Measured on one real page of worked chain-rule steps: about 1.15 x-heights round =, 0.45 inside brackets; math.js used 0.7 and 0.05.
   */
  function measureMathGaps(aligned) {
    const REL = '=<>≤≥≠≈';
    const BIN = '+-×±÷';
    const OPEN = '([';
    const CLOSE = ')]';
    const pairs = { rel: [], bin: [], inner: [], outer: [] };
    for (const w of aligned) {
      if (!w.ok || !w.units || w.units.length < 2) continue;
      const us = w.units;
      for (let i = 1; i < us.length; i++) {
        const p = us[i - 1];
        const u = us[i];
        if (!p.box || !u.box) continue;
        const g = u.box.minX - p.box.maxX;
        if (REL.includes(p.ch) || REL.includes(u.ch)) pairs.rel.push(g);
        else if ((BIN.includes(p.ch) && i - 1 > 0) || (BIN.includes(u.ch) && i < us.length - 1 && !OPEN.includes(p.ch))) pairs.bin.push(g);
        else if (OPEN.includes(p.ch) || CLOSE.includes(u.ch)) pairs.inner.push(g);
        else if (OPEN.includes(u.ch)) pairs.outer.push(g);
      }
    }
    const LIM = { rel: [0.35, 1.6], bin: [0.2, 1.2], inner: [0.02, 0.6], outer: [0.05, 0.9] };
    const out = {};
    for (const k of Object.keys(pairs)) if (pairs[k].length >= 6) out[k] = Math.min(LIM[k][1], Math.max(LIM[k][0], A.median(pairs[k])));
    return Object.keys(out).length ? out : null;
  }

  /** Characters (from `text`) we have no sample for. */
  function missingChars(style, text) {
    const miss = new Set();
    for (const ch of Array.from(text.normalize('NFC'))) {
      if (/\s/.test(ch)) continue;
      if (!style.byChar.has(normalizeChar(ch)) && !fallbackFor(style, normalizeChar(ch))) miss.add(ch);
    }
    return Array.from(miss);
  }

  const CHAR_MAP = {
    '‘': "'", '’': "'", '‚': ',', '‛': "'", '“': '"', '”': '"',
    '„': '"', '–': '-', '—': '-', '−': '-', '…': '...', ' ': ' ',
  };

  function normalizeChar(ch) {
    return CHAR_MAP[ch] || ch;
  }

  // The marks that can be drawn over a letter the writer has not written with that mark (see synth.assemble)
  const ACCENTS = { '\u0301': 'acute', '\u0300': 'grave', '\u0303': 'tilde', '\u0308': 'diaer', '\u0302': 'circ' };
  // Spanish question and exclamation marks are the ordinary ones turned upside down
  const FLIPPED = { '\u00bf': '?', '\u00a1': '!' };

  /**
   * {ch, scale, accent?, flip?} to use when there is no sample for `ch`, or null. An accented letter the writer has not written
   * is their plain letter with an accent drawn over it (accent: 'acute' | 'grave' | 'tilde' | 'diaer' | 'circ'), an inverted
   * ? or ! is their own ? or ! turned half way round (flip), and a capital they have not written is the small letter, larger.
   */
  function fallbackFor(style, ch) {
    if (style.byChar.has(ch)) return { ch, scale: 1 };
    if (FLIPPED[ch] && style.byChar.has(FLIPPED[ch])) return { ch: FLIPPED[ch], scale: 1, flip: true };
    if (ch >= 'A' && ch <= 'Z' && style.byChar.has(ch.toLowerCase())) return { ch: ch.toLowerCase(), scale: 1.55 };
    const parts = ch.normalize('NFD');
    if (parts.length === 2 && ACCENTS[parts[1]]) {
      const f = fallbackFor(style, parts[0]);
      return f && Object.assign({}, f, { accent: ACCENTS[parts[1]] });
    }
    const base = parts.replace(/[\u0300-\u036f]/g, '');
    if (base !== ch && base.length === 1) return fallbackFor(style, base);
    return null;
  }

  function coverage(style) {
    const out = {};
    for (const [ch, list] of style.byChar) out[ch] = list.length;
    return out;
  }

  function toJSON(rawWords) {
    return JSON.stringify({ version: 1, words: rawWords });
  }

  function fromJSON(str) {
    const o = JSON.parse(str);
    if (!o || !Array.isArray(o.words)) throw new Error('Not a handwriting style file');
    return o.words;
  }

  const api = { ACCENTS, sizeNormalize, digitNormalize, lowerHighMarks, tidyPunctuation, rawDotGap, buildStyle, computeRhythm, missingChars, coverage, normalizeChar, fallbackFor, toJSON, fromJSON, computeStats, lookDistance, hasBowl, trimRunIn };
  root.HW = root.HW || {};
  root.HW.style = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/geometry.js": function (module, exports, __req) {
/*
 * Small geometry helpers: resampling, smoothing, bridges between points, seeded noise.
 * Points are {x, y} plus optional t, p, w channels that are interpolated along with them.
 */
(function (root) {
  'use strict';

  const CHANNELS = ['t', 'p', 'w'];

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function pathLength(pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
    return s;
  }

  function lerpPt(a, b, u) {
    const o = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    for (const c of CHANNELS) {
      if (a[c] !== undefined && b[c] !== undefined) o[c] = a[c] + (b[c] - a[c]) * u;
      else if (a[c] !== undefined) o[c] = a[c];
    }
    return o;
  }

  function copyPt(p) {
    return Object.assign({}, p);
  }

  /** Re-sample a polyline at (almost) equal arc-length spacing. Keeps both end points. */
  function resample(pts, step) {
    if (pts.length === 0) return [];
    if (pts.length === 1) return [copyPt(pts[0]), copyPt(pts[0])];
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const total = cum[cum.length - 1];
    if (total < 1e-9) return [copyPt(pts[0]), copyPt(pts[pts.length - 1])];
    const n = Math.max(1, Math.round(total / step));
    const out = [];
    let seg = 1;
    for (let k = 0; k <= n; k++) {
      const s = (total * k) / n;
      while (seg < cum.length - 1 && cum[seg] < s) seg++;
      const span = cum[seg] - cum[seg - 1];
      const u = span > 1e-12 ? (s - cum[seg - 1]) / span : 0;
      out.push(lerpPt(pts[seg - 1], pts[seg], Math.min(1, Math.max(0, u))));
    }
    return out;
  }

  function gaussKernel(sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = [];
    let sum = 0;
    for (let i = -r; i <= r; i++) {
      const v = Math.exp(-(i * i) / (2 * sigma * sigma));
      k.push(v);
      sum += v;
    }
    return { k: k.map((v) => v / sum), r };
  }

  /**
   * Gaussian smoothing of evenly spaced points. Uses odd reflection at the ends so the
   * end points stay exactly where they are (strokes never shrink).
   * `fields` lists the channels to smooth in addition to x / y ('x','y' are always done).
   */
  function smooth(pts, sigma, fields) {
    const n = pts.length;
    if (n < 3 || sigma <= 0) return pts.map(copyPt);
    const { k, r } = gaussKernel(sigma);
    const chans = ['x', 'y'].concat(fields || []);
    const out = pts.map(copyPt);
    for (const c of chans) {
      if (pts[0][c] === undefined) continue;
      const odd = c === 'x' || c === 'y';
      const get = (i) => {
        if (i < 0) {
          const j = Math.min(n - 1, -i);
          return odd ? 2 * pts[0][c] - pts[j][c] : pts[j][c];
        }
        if (i > n - 1) {
          const j = Math.max(0, 2 * (n - 1) - i);
          return odd ? 2 * pts[n - 1][c] - pts[j][c] : pts[j][c];
        }
        return pts[i][c];
      };
      for (let i = 0; i < n; i++) {
        let acc = 0;
        for (let d = -r; d <= r; d++) acc += k[d + r] * get(i + d);
        out[i][c] = acc;
      }
    }
    return out;
  }

  /** Unit direction of travel around index i using +-m samples. */
  function dirAt(pts, i, m) {
    const a = pts[Math.max(0, i - m)];
    const b = pts[Math.min(pts.length - 1, i + m)];
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-9) return { dx: 1, dy: 0 };
    return { dx: dx / l, dy: dy / l };
  }

  /** Cubic Hermite from (p0, t0) to (p1, t1); returns the interior points only. */
  function hermite(p0, t0, p1, t1, spacing) {
    const d = dist(p0, p1);
    const n = Math.max(1, Math.round(d / spacing));
    const m = d; // tangent magnitude == chord length gives an unhurried S-curve
    const out = [];
    for (let i = 1; i < n; i++) {
      const u = i / n;
      const u2 = u * u;
      const u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1;
      const h10 = u3 - 2 * u2 + u;
      const h01 = -2 * u3 + 3 * u2;
      const h11 = u3 - u2;
      const pt = {
        x: h00 * p0.x + h10 * m * t0.dx + h01 * p1.x + h11 * m * t1.dx,
        y: h00 * p0.y + h10 * m * t0.dy + h01 * p1.y + h11 * m * t1.dy,
      };
      for (const c of CHANNELS) {
        if (p0[c] !== undefined && p1[c] !== undefined) pt[c] = p0[c] + (p1[c] - p0[c]) * u;
      }
      out.push(pt);
    }
    return out;
  }

  /** Catmull-Rom subdivision (k points per span); keeps original points. */
  function catmull(pts, k) {
    if (k <= 1 || pts.length < 3) return pts;
    const out = [];
    const n = pts.length;
    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(n - 1, i + 2)];
      for (let j = 0; j < k; j++) {
        const u = j / k;
        const u2 = u * u;
        const u3 = u2 * u;
        const f = (a, b, c, d) =>
          0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
        const pt = { x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) };
        for (const c of CHANNELS) {
          if (p1[c] !== undefined && p2[c] !== undefined) pt[c] = p1[c] + (p2[c] - p1[c]) * u;
        }
        out.push(pt);
      }
    }
    out.push(copyPt(pts[n - 1]));
    return out;
  }

  /** Largest change of direction (degrees) between consecutive segments. */
  function maxTurnDeg(pts) {
    let worst = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const ax = pts[i].x - pts[i - 1].x;
      const ay = pts[i].y - pts[i - 1].y;
      const bx = pts[i + 1].x - pts[i].x;
      const by = pts[i + 1].y - pts[i].y;
      if (Math.hypot(ax, ay) < 1e-9 || Math.hypot(bx, by) < 1e-9) continue;
      let d = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
      d = Math.abs(d) * (180 / Math.PI);
      if (d > worst) worst = d;
    }
    return worst;
  }

  // ---- randomness -------------------------------------------------------------------------

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gaussian(rng) {
    let u = 0;
    let v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** Smooth 1-D value noise in [-1, 1]; lattice spacing 1. */
  function makeNoise(rng) {
    const lattice = [];
    for (let i = 0; i < 64; i++) lattice.push(rng() * 2 - 1);
    return function (x) {
      const i = Math.floor(x);
      const f = x - i;
      const a = lattice[((i % 64) + 64) % 64];
      const b = lattice[(((i + 1) % 64) + 64) % 64];
      const u = f * f * (3 - 2 * f);
      return a + (b - a) * u;
    };
  }

  const api = {
    dist,
    pathLength,
    lerpPt,
    copyPt,
    resample,
    smooth,
    dirAt,
    hermite,
    catmull,
    maxTurnDeg,
    mulberry32,
    gaussian,
    makeNoise,
  };

  root.HW = root.HW || {};
  root.HW.geometry = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/align.js": function (module, exports, __req) {
/*
 * Cuts one captured word into letters.
 * Coordinates: y up, baseline at 0, x-height = 1, slant removed.
 * The cuts follow the pen path instead of a vertical line, so loops and joins stay with the
 * right letter. It is a small DP over candidate cut points, using how cheap a place is to cut,
 * the expected letter widths, and whether a letter's height fits (ascender, x-height, descender).
 */
(function (root) {
  'use strict';
  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;

  const STEP = 0.03; // resampling step, in x-heights
  // Gaussian smoothing of raw pen data, in samples. Small, quick handwriting has pen tremor that
  // shows up as jagged strokes once it is enlarged, so this is fairly strong.
  const SMOOTH_SIGMA = 2.4;

  // ---- priors ---------------------------------------------------------------------------

  const LOWER = {
    a: 0.95, b: 0.9, c: 0.8, d: 0.95, e: 0.85, f: 0.7, g: 0.95, h: 0.95, i: 0.45, j: 0.5,
    k: 0.9, l: 0.5, m: 1.4, n: 0.95, o: 0.9, p: 0.95, q: 0.95, r: 0.75, s: 0.75, t: 0.7,
    u: 0.95, v: 0.85, w: 1.3, x: 0.9, y: 0.9, z: 0.8,
  };
  const PUNCT = {
    '.': 0.3, ',': 0.3, "'": 0.25, '"': 0.5, '-': 0.6, '!': 0.3, '?': 0.75, ':': 0.3, ';': 0.35,
    '(': 0.45, ')': 0.45, '/': 0.6, '&': 1.1, '@': 1.3, '#': 1.0, '%': 1.3, '+': 0.8, '=': 0.8,
    '*': 0.6, $: 0.8,
  };

  function defaultWidth(ch) {
    if (ch > '\u007f') {
      const base = ch.normalize('NFD')[0]; // an accented letter is as wide as its letter
      if (base !== ch && base <= '\u007f') return defaultWidth(base);
    }
    if (LOWER[ch] !== undefined) return LOWER[ch];
    if (PUNCT[ch] !== undefined) return PUNCT[ch];
    if (ch >= 'A' && ch <= 'Z') {
      if (ch === 'M') return 1.6;
      if (ch === 'W') return 1.7;
      if (ch === 'I') return 0.45;
      if (ch === 'J') return 0.8;
      return 1.2;
    }
    if (ch >= '0' && ch <= '9') return ch === '1' ? 0.6 : 0.9;
    return 0.9;
  }

  const classCache = new Map();
  function heightClass(ch0) {
    let c = classCache.get(ch0);
    if (!c) {
      const ch = ch0 > '\u007f' ? ch0.normalize('NFD')[0] : ch0; // the accent is a separate mark, so an accented letter is measured as its letter
      c = {
        asc: 'bdfhkl'.includes(ch),
        tee: ch === 't',
        tall: /[A-Z0-9]/.test(ch),
        low: 'acemnorsuvwxz'.includes(ch),
        desc: 'gjpqy'.includes(ch),
        noDesc: 'abcdehiklmnorstuvwx'.includes(ch),
      };
      classCache.set(ch0, c);
    }
    return c;
  }

  let boxBuf = new Float64Array(0);

  function heightCostK(k, minY, maxY) {
    let c = 0;
    if (k.asc) c += Math.max(0, 1.45 - maxY) * 2;
    else if (k.tee) c += Math.max(0, 0.95 - maxY) * 2 + Math.max(0, maxY - 1.8) * 1.5;
    else if (k.tall) c += Math.max(0, 1.35 - maxY) * 2;
    else if (k.low) c += Math.max(0, maxY - 1.3) * 2 + Math.max(0, 0.7 - maxY) * 2;
    if (k.desc) c += Math.max(0, minY + 0.35) * 2;
    else if (k.noDesc) c += Math.max(0, -0.4 - minY) * 1.5;
    return c;
  }

  /** How badly a letter's vertical extent contradicts what the character should look like. */
  function heightCost(ch, b) {
    return heightCostK(heightClass(ch), b.minY, b.maxY);
  }

  // ---- normalisation --------------------------------------------------------------------

  const IDENTITY = { s: 1, dy: 0 };
  // How tall / deep letters usually are, in x-heights. learnProfile() replaces these with the
  // writer's own numbers once enough words have been measured.
  const DEFAULT_PROFILE = { asc: 1.85, tee: 1.35, tall: 1.8, dot: 1.55, desc: -0.85 };

  /**
   * raw = {text, strokes:[[ [x,y,t,p], ... ]], xh, baseline}; canvas pixels, y down.
   * view = {s, dy}: the writer's real x-height as a fraction of the guide's, and how far below
   * the guide baseline their real baseline sits (in guide x-heights). Words are normalised to
   * their own baseline and x-height, since people rarely write exactly at the guide size.
   */
  function normalize(raw, view) {
    const v = view || IDENTITY;
    const xh = raw.xh * v.s;
    const base = raw.baseline + v.dy * raw.xh;
    let minX = Infinity;
    for (const s of raw.strokes) for (const pt of s) minX = Math.min(minX, pt[0]);
    const out = [];
    for (const s of raw.strokes) {
      const pts = [];
      for (const pt of s) {
        const q = {
          x: (pt[0] - minX) / xh,
          y: (base - pt[1]) / xh,
          t: pt[2] || 0,
          p: pt[3] == null ? 0.5 : pt[3],
        };
        const last = pts[pts.length - 1];
        if (last && Math.abs(last.x - q.x) < 1e-9 && Math.abs(last.y - q.y) < 1e-9) continue;
        pts.push(q);
      }
      if (pts.length) out.push(pts);
    }
    return out;
  }

  function median(a) {
    if (!a.length) return 0;
    const b = a.slice().sort((x, y) => x - y);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** Resample + smooth one stroke and attach a width factor `w` per point. */
  function cleanStroke(s, stats) {
    const rs = G.resample(s, STEP);
    const sm = rs.length >= 8 ? G.smooth(rs, SMOOTH_SIGMA, ['p']) : rs;
    if (stats && stats.hasPressure) {
      const pm = stats.pMean || 0.5;
      for (const pt of sm) pt.w = clamp(0.5 + 0.5 * (pt.p / pm), 0.4, 1.8);
    } else {
      // speed based: faster -> thinner, like a real pen
      const v = [];
      for (let i = 0; i < sm.length; i++) {
        const a = sm[Math.max(0, i - 1)];
        const b = sm[Math.min(sm.length - 1, i + 1)];
        const dt = Math.max(1, b.t - a.t);
        v.push((G.dist(a, b) / dt) * 1000);
      }
      const vs = sm.length >= 8 ? G.smooth(v.map((x) => ({ x, y: 0 })), 3).map((q) => q.x) : v;
      const vm = (stats && stats.vMed) || median(vs) || 1;
      for (let i = 0; i < sm.length; i++) sm[i].w = clamp(1.12 - 0.2 * (vs[i] / vm - 1), 0.7, 1.3);
    }
    return sm;
  }

  function estimateSlant(strokes) {
    const sx = [];
    const sy = [];
    const sw = [];
    let total = 0;
    for (const s of strokes) {
      for (let i = 1; i < s.length; i++) {
        const a = s[i - 1];
        const b = s[i];
        const ym = (a.y + b.y) / 2;
        if (ym < 0.05 || ym > 1.25) continue;
        const dy = Math.abs(b.y - a.y);
        sx.push((a.x + b.x) / 2);
        sy.push(ym);
        sw.push(dy);
        total += dy;
      }
    }
    if (total < 0.8) return null;
    const BINS = 512;
    const hist = new Float64Array(BINS);
    let best = 0;
    let bestScore = -1;
    for (let th = -0.45; th <= 0.65; th += 0.025) {
      const tn = Math.tan(th);
      hist.fill(0);
      for (let i = 0; i < sx.length; i++) {
        const bin = Math.floor((sx[i] - sy[i] * tn) / 0.05) + 64;
        if (bin >= 0 && bin < BINS) hist[bin] += sw[i];
      }
      let score = 0;
      for (let i = 0; i < BINS; i++) score += hist[i] * hist[i];
      score *= 1 - 0.15 * Math.abs(th); // mild preference for upright on ties
      if (score > bestScore) {
        bestScore = score;
        best = th;
      }
    }
    return best;
  }

  /** Clean strokes + raw slant estimate (null when there is too little to judge from). */
  function preprocess(raw, stats, view) {
    const v = view || IDENTITY;
    const strokes = normalize(raw, v).map((s) => cleanStroke(s, stats));
    return { strokes, slant: strokes.length ? estimateSlant(strokes) : null, view: v };
  }

  /**
   * First guess at a word's baseline and x-height. The word's text says roughly how tall and
   * how deep its ink should be (a "b" reaches ~1.9 x-heights, a "g" drops ~0.85, an "o" only
   * fills the x-height), so the ink extent gives the size and the ink bottom gives the baseline.
   */
  function initialView(raw, prof) {
    const P = prof || DEFAULT_PROFILE;
    let top = Infinity;
    let bottom = -Infinity;
    for (const s of raw.strokes) {
      for (const p of s) {
        top = Math.min(top, p[1]);
        bottom = Math.max(bottom, p[1]);
      }
    }
    if (!isFinite(top) || bottom - top < 1) return IDENTITY;
    let up = 1.0; // nominal top of the tallest letter, in x-heights
    let down = 0; // nominal depth of the deepest letter
    for (const ch of Array.from(raw.text)) {
      const k = heightClass(ch);
      if (k.asc) up = Math.max(up, P.asc);
      else if (k.tall) up = Math.max(up, P.tall);
      else if (ch === 'i' || ch === 'j') up = Math.max(up, P.dot);
      else if (k.tee) up = Math.max(up, P.tee);
      if (k.desc) down = Math.min(down, P.desc);
      else if (ch === ',' || ch === ';') down = Math.min(down, -0.3);
    }
    const s = clamp((bottom - top) / raw.xh / (up - down), 0.25, 1.6);
    // baseline (canvas y) = ink bottom raised by the nominal depth
    const baselinePx = bottom + down * s * raw.xh;
    return { s, dy: (baselinePx - raw.baseline) / raw.xh };
  }

  /**
   * Correct a word's baseline and x-height using its own aligned letters. The bottoms of
   * letters that don't descend should sit at 0; the tops of x-height letters at 1, and the tops
   * of tall letters at the writer's usual ascender height. Every letter votes, using medians so
   * a few badly cut ones don't matter.
   */
  function refinedView(view, units, prof) {
    const P = prof || DEFAULT_PROFILE;
    const bottoms = [];
    for (const u of units) {
      const k = heightClass(u.ch);
      if (k.low || k.asc || k.tee || k.tall) bottoms.push(u.box.minY);
    }
    if (bottoms.length < 2) return view;
    const b = median(bottoms);
    const votes = [];
    for (const u of units) {
      const k = heightClass(u.ch);
      const h = u.box.maxY - b;
      if (k.low) votes.push(h);
      else if (k.asc) votes.push(h / P.asc);
      else if (k.tall) votes.push(h / P.tall);
    }
    if (votes.length < 2) return view;
    const h = median(votes);
    if (!(h > 0.2)) return view;
    return { s: clamp(view.s * h, 0.2, 2), dy: view.dy - b * view.s };
  }

  // Letter spacing is judged by nearest ink, like a writer does by eye, not by bounding boxes: a
  // loop, tail or crossbar shouldn't push the next letter away. The ink of a letter is summarised
  // as its rightmost and leftmost x in each horizontal band.
  const PB = 0.1; // band height, x-heights
  const PY0 = -1.4;
  const PN = 40;

  function inkProfile(u) {
    if (u._prof) return u._prof;
    const R = new Float64Array(PN).fill(-Infinity);
    const L = new Float64Array(PN).fill(Infinity);
    const add = (pts) => {
      for (const p of pts) {
        const b = Math.floor((p.y - PY0) / PB);
        if (b < 0 || b >= PN) continue;
        if (p.x > R[b]) R[b] = p.x;
        if (p.x < L[b]) L[b] = p.x;
      }
    };
    for (const s of u.strokes) add(s.pts);
    for (const m of u.marks) add(m.pts);
    u._prof = { R, L };
    return u._prof;
  }

  /**
   * How much the translation of B must exceed A's so the nearest ink of the two is exactly 0 apart;
   * i.e. "base": placing B at tx_B = tx_A + clearance - base leaves `clearance` between them.
   * Bands next to each other count, so a diagonal approach is seen. null if they never overlap
   * vertically (a comma beside a t, say).
   */
  function inkBase(a, b) {
    const pa = inkProfile(a);
    const pb = inkProfile(b);
    let base = Infinity;
    for (let i = 0; i < PN; i++) {
      if (!isFinite(pa.R[i])) continue;
      for (let d = -1; d <= 1; d++) {
        const j = i + d;
        if (j < 0 || j >= PN || !isFinite(pb.L[j])) continue;
        base = Math.min(base, pb.L[j] - pa.R[i]);
      }
    }
    return isFinite(base) ? base : null;
  }

  /** How far a letter's height is from this writer's usual for that letter (0 = typical). */
  function deviation(u, prof) {
    const k = heightClass(u.ch);
    if (k.low) return Math.abs(u.box.maxY - 1);
    if (k.asc) return Math.abs(u.box.maxY - prof.asc) / prof.asc;
    if (k.tall) return Math.abs(u.box.maxY - prof.tall) / prof.tall;
    if (k.tee) return Math.abs(u.box.maxY - prof.tee) / prof.tee;
    if (k.desc) return Math.abs(u.box.minY - prof.desc) / Math.abs(prof.desc);
    return 0;
  }

  /**
   * The writer's own letter proportions, measured on words whose size is reliably known (those
   * with several x-height letters, so the x-height itself can be read off them).
   * aligned: [{units, ...}] as returned by alignWord for a fitted word.
   */
  function learnProfile(aligned) {
    const pick = (test, val) => {
      const v = [];
      for (const w of aligned) {
        if (!w.ok) continue;
        if (w.units.filter((u) => heightClass(u.ch).low).length < 3) continue;
        for (const u of w.units) if (test(u.ch)) v.push(val(u));
      }
      return v.length >= 6 ? median(v) : null;
    };
    const P = Object.assign({}, DEFAULT_PROFILE);
    const asc = pick((c) => heightClass(c).asc, (u) => u.box.maxY);
    const tee = pick((c) => c === 't', (u) => u.box.maxY);
    const tall = pick((c) => heightClass(c).tall, (u) => u.box.maxY);
    const desc = pick((c) => heightClass(c).desc, (u) => u.box.minY);
    // how big, and where on the pad's baseline, this writer's x-height is (read off the same words)
    const views = aligned.filter((w) => w.ok && w.view && w.units.filter((u) => heightClass(u.ch).low).length >= 3).map((w) => w.view);
    if (views.length >= 5) {
      P.s = median(views.map((v) => v.s));
      P.dy = median(views.map((v) => v.dy));
    }
    if (asc) P.asc = clamp(asc, 1.3, 2.6);
    if (tee) P.tee = clamp(tee, 1.0, 2.0);
    if (tall) P.tall = clamp(tall, 1.3, 2.6);
    if (desc) P.desc = clamp(desc, -1.4, -0.4);
    return P;
  }

  /**
   * Find the baseline and x-height of a word: start from the text-based guess, align, measure
   * the result against what the letters should look like, and repeat until it settles.
   * Returns {prep, res}: the prepared word (strokes normalised to that baseline and x-height)
   * and its alignment.
   */
  function fitView(raw, stats, prof) {
    let view = initialView(raw, prof);
    let best = null;
    for (let round = 0; round < 4; round++) {
      const prep = preprocess(raw, stats, view);
      let res;
      try {
        res = alignWord(raw, { stats, prepared: prep });
      } catch {
        res = { ok: false };
      }
      const q = res.ok ? res.quality : Infinity;
      if (!best || q < best.q) best = { prep, res, q };
      if (!res.ok) break;
      const next = refinedView(view, res.units, prof);
      const moved = Math.abs(next.s / view.s - 1) + Math.abs(next.dy - view.dy) / view.s;
      view = next;
      if (moved < 0.04) break;
    }
    if (best) return { prep: best.prep, res: best.res };
    return { prep: preprocess(raw, stats, initialView(raw, prof)), res: { ok: false } };
  }

  /** Words made only of symbols have nothing to size them by, so they take the writer's usual size and baseline. */
  function fitFixed(raw, stats, view) {
    const prep = preprocess(raw, stats, view);
    let res;
    try {
      res = alignWord(raw, { stats, prepared: prep });
    } catch {
      res = { ok: false };
    }
    return { prep, res };
  }

  function strokeInfo(s) {
    let minX = Infinity;
    let maxX = -Infinity;
    let sx = 0;
    let sy = 0;
    for (const p of s) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      sx += p.x;
      sy += p.y;
    }
    return { minX, maxX, cx: sx / s.length, cy: sy / s.length, len: G.pathLength(s) };
  }

  /** Small strokes written *after* something further right (i-dots, t-bars written late). */
  function splitDelayed(strokes) {
    const primary = [];
    const delayed = [];
    let maxX = -Infinity;
    for (const s of strokes) {
      const info = strokeInfo(s);
      if (primary.length && info.len < 2.2 && info.cy > 0.25 && info.cx < maxX - 0.4) delayed.push(s);
      else {
        primary.push(s);
        maxX = Math.max(maxX, info.maxX);
      }
    }
    return { primary, delayed };
  }

  // ---- cut costs ------------------------------------------------------------------------

  /** Do two polylines cross each other? (bounding-box pruned segment intersection) */
  function polylinesCross(a, b) {
    const ccw = (p, q, r) => (r.y - p.y) * (q.x - p.x) - (q.y - p.y) * (r.x - p.x);
    for (let i = 1; i < a.length; i++) {
      const a0 = a[i - 1];
      const a1 = a[i];
      const ax0 = Math.min(a0.x, a1.x);
      const ax1 = Math.max(a0.x, a1.x);
      const ay0 = Math.min(a0.y, a1.y);
      const ay1 = Math.max(a0.y, a1.y);
      for (let j = 1; j < b.length; j++) {
        const b0 = b[j - 1];
        const b1 = b[j];
        if (Math.max(b0.x, b1.x) < ax0 || Math.min(b0.x, b1.x) > ax1 || Math.max(b0.y, b1.y) < ay0 || Math.min(b0.y, b1.y) > ay1) continue;
        if (ccw(a0, a1, b0) * ccw(a0, a1, b1) < 0 && ccw(b0, b1, a0) * ccw(b0, b1, a1) < 0) return true;
      }
    }
    return false;
  }

  /** 0..1: how much of the narrower of two strokes' x-ranges lies inside the other's. */
  function xOverlap(a, b) {
    const w = Math.max(0.15, Math.min(a.maxX - a.minX, b.maxX - b.minX));
    return clamp((Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)) / w, 0, 1);
  }

  function computeCutCosts(P, first, sStart, sEnd, sId, strokeMaxX, strokeDot, together) {
    const N = P.length;
    const cost = new Float64Array(N + 1).fill(Infinity);
    const W = 4;
    for (let k = 1; k < N; k++) {
      if (first[k]) {
        const prevMax = strokeMaxX[sId[k] - 1];
        const over = prevMax - P[k].x;
        cost[k] = clamp((over - 0.25) * 1.5, 0, 2) + (strokeDot[sId[k]] ? 2.5 : 0); // a dot belongs to the letter before it
        cost[k] += together[sId[k]]; // strokes that cross or sit on top of each other are one letter (x, a t and its bar)
        continue;
      }
      const si = sId[k];
      if (k - sStart[si] < W || sEnd[si] - k < W) continue;
      const a = P[k - W];
      const b = P[k + W];
      const m = P[k];
      const v1x = m.x - a.x;
      const v1y = m.y - a.y;
      const v2x = b.x - m.x;
      const v2y = b.y - m.y;
      const turn = Math.abs(Math.atan2(v1x * v2y - v1y * v2x, v1x * v2x + v1y * v2y));
      const cx = b.x - a.x;
      const cl = Math.hypot(cx, b.y - a.y) || 1e-9;
      const dxn = cx / cl;
      let c = 0.5;
      const y = m.y;
      if (y >= -0.05 && y <= 0.6) c += 0;
      else if (y > 0.6 && y <= 1.15) c += 0.4;
      else c += 3;
      c += 2.5 * Math.max(0, 0.15 - dxn) * 4;
      c += 1.5 * (turn / (Math.PI / 2));
      cost[k] = c;
    }
    return cost;
  }

  // ---- main entry -----------------------------------------------------------------------

  /**
   * @param raw   {text, strokes, xh, baseline}
   * @param opts  {stats: {hasPressure, pMean, vMed}, slantHint (rad), prepared (from preprocess), widths}
   * @returns {ok, units, slant, quality, reason}
   */
  function alignWord(raw, opts) {
    opts = opts || {};
    const chars = Array.from(raw.text);
    const n = chars.length;
    const prep = opts.prepared || preprocess(raw, opts.stats);
    const strokes = prep.strokes.map((s) => s.map(G.copyPt)); // deslanting below edits in place
    if (!strokes.length || n === 0) return { ok: false, reason: 'empty' };

    // de-slant. A single short word has too few upright strokes to judge slant from, so when
    // the caller knows the writer's overall slant, a word may only deviate a little from it.
    const hint = opts.slantHint;
    let slant = prep.slant;
    if (slant === null) slant = hint !== undefined ? hint : 0;
    else if (hint !== undefined) slant = clamp(slant, hint - 0.1, hint + 0.1);
    const tn = Math.tan(slant);
    for (const s of strokes) for (const p of s) p.x -= p.y * tn;
    // shift so the word starts at x = 0
    let minX = Infinity;
    for (const s of strokes) for (const p of s) minX = Math.min(minX, p.x);
    for (const s of strokes) for (const p of s) p.x -= minX;

    if (n === 1) {
      const unit = buildUnit(chars[0], strokes.map((pts) => ({ pts, entryMid: false, exitMid: false })), []);
      return { ok: true, units: [unit], slant, quality: 0, view: prep.view };
    }

    const { primary, delayed } = splitDelayed(strokes);

    // path
    const P = [];
    const sId = [];
    const first = [];
    const sStart = [];
    const sEnd = [];
    const strokeMaxX = [];
    const strokeDot = [];
    const strokeInfos = [];
    primary.forEach((s, si) => {
      sStart.push(P.length);
      let mx = -Infinity;
      s.forEach((pt, k) => {
        P.push(pt);
        sId.push(si);
        first.push(k === 0);
        mx = Math.max(mx, pt.x);
      });
      sEnd.push(P.length - 1);
      strokeMaxX.push(mx);
      const inf = strokeInfo(s);
      strokeDot.push(inf.len < 0.35 && inf.cy > 1.0);
      strokeInfos.push(inf);
    });
    const N = P.length;
    if (N < n * 3) return { ok: false, reason: 'too short' };

    // how strongly each stroke belongs with the one before it
    const together = primary.map((st, si) => {
      if (si === 0 || strokeDot[si]) return 0;
      let c = 0;
      if (polylinesCross(primary[si - 1], st)) c += 3;
      c += 1.5 * Math.max(0, xOverlap(strokeInfos[si - 1], strokeInfos[si]) - 0.4);
      return c;
    });
    const cutCost = computeCutCosts(P, first, sStart, sEnd, sId, strokeMaxX, strokeDot, together);
    const isMid = (c) => c > 0 && c < N && !first[c];

    // expected widths
    const widths = opts.widths || {};
    const prior = chars.map((c) => (widths[c] !== undefined ? widths[c] : defaultWidth(c)));
    const priorSum = prior.reduce((a, b) => a + b, 0);
    let allMin = Infinity;
    let allMax = -Infinity;
    for (const p of P) {
      allMin = Math.min(allMin, p.x);
      allMax = Math.max(allMax, p.x);
    }
    const alpha = clamp((allMax - allMin) / priorSum, 0.6, 1.8);
    const LW = 2.0; // weight of the width term
    const HW = 2.0; // weight of the ascender / descender term
    const hk = chars.map(heightClass);
    const wMaxAll = 3 * alpha * Math.max.apply(null, prior) + 0.8;

    // candidate nodes
    const nodes = [0];
    for (let k = 1; k < N; k++) {
      if (first[k]) nodes.push(k);
      else if (k % 2 === 0 && cutCost[k] < 3.0) nodes.push(k);
    }
    nodes.push(N);
    const M = nodes.length;
    if (M - 1 < n) return { ok: false, reason: 'too few cut points' };

    // extents of every node pair, only while a segment can still have a plausible width
    const need = M * M * 4;
    if (boxBuf.length < need) boxBuf = new Float64Array(need);
    const bb = boxBuf;
    const jEnd = new Int32Array(M);
    for (let i = 0; i < M - 1; i++) {
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      let k = nodes[i];
      jEnd[i] = i;
      for (let j = i + 1; j < M; j++) {
        const c = nodes[j];
        while (k < c) {
          const p = P[k];
          if (p.x < x0) x0 = p.x;
          if (p.x > x1) x1 = p.x;
          if (p.y < y0) y0 = p.y;
          if (p.y > y1) y1 = p.y;
          k++;
        }
        let bx0 = x0;
        let bx1 = x1;
        let by0 = y0;
        let by1 = y1;
        if (isMid(c)) {
          const p = P[c];
          if (p.x < bx0) bx0 = p.x;
          if (p.x > bx1) bx1 = p.x;
          if (p.y < by0) by0 = p.y;
          if (p.y > by1) by1 = p.y;
        }
        if (bx1 - bx0 > wMaxAll) break;
        const o = (i * M + j) * 4;
        bb[o] = bx0;
        bb[o + 1] = bx1;
        bb[o + 2] = by0;
        bb[o + 3] = by1;
        jEnd[i] = j;
      }
    }

    const segCost = (l, o) => {
      const e = alpha * prior[l];
      const r = (bb[o + 1] - bb[o] - e) / Math.max(e, 0.35);
      return LW * r * r + HW * heightCostK(hk[l], bb[o + 2], bb[o + 3]);
    };

    // DP
    const INF = 1e18;
    let prev = new Float64Array(M).fill(INF);
    prev[0] = 0;
    const back = [];
    for (let l = 0; l < n; l++) {
      const cur = new Float64Array(M).fill(INF);
      const bk = new Int32Array(M).fill(-1);
      const e = alpha * prior[l];
      const wLimit = 3 * e + 0.8; // beyond this the width term alone is > 8: never optimal
      for (let j = 1; j < M; j++) {
        const last = j === M - 1;
        if (l < n - 1 && last) continue;
        if (l === n - 1 && !last) continue;
        const cj = last ? 0 : cutCost[nodes[j]];
        if (l === 0) {
          if (jEnd[0] >= j) {
            cur[j] = segCost(l, j * 4) + cj; // starts at node 0
            bk[j] = 0;
          }
          continue;
        }
        for (let i = j - 1; i >= 1; i--) {
          if (jEnd[i] < j) break;
          const o = (i * M + j) * 4;
          if (bb[o + 1] - bb[o] > wLimit) break;
          if (prev[i] >= INF) continue;
          const v = prev[i] + segCost(l, o) + cj;
          if (v < cur[j]) {
            cur[j] = v;
            bk[j] = i;
          }
        }
      }
      back.push(bk);
      prev = cur;
    }
    if (prev[M - 1] >= INF) return { ok: false, reason: 'no alignment' };
    const seq = [M - 1];
    for (let l = n - 1; l >= 0; l--) seq.push(back[l][seq[seq.length - 1]]);
    seq.reverse(); // node indices: 0 .. M-1, length n+1
    const quality = prev[M - 1] / n;

    // units
    const units = [];
    for (let l = 0; l < n; l++) {
      const a = nodes[seq[l]];
      const c = nodes[seq[l + 1]];
      const lastIdx = isMid(c) ? c : c - 1;
      const pieces = [];
      let curPiece = null;
      for (let k = a; k <= lastIdx; k++) {
        if (!curPiece || curPiece.sid !== sId[k] || (first[k] && k !== a)) {
          curPiece = { sid: sId[k], pts: [] };
          pieces.push(curPiece);
        }
        curPiece.pts.push(G.copyPt(P[k]));
      }
      const entryMid = a > 0 && !first[a];
      const exitMid = isMid(c);
      const strokesOut = pieces.map((pc, idx) => ({
        pts: pc.pts,
        entryMid: idx === 0 ? entryMid : false,
        exitMid: idx === pieces.length - 1 ? exitMid : false,
      }));
      units.push(buildUnit(chars[l], strokesOut, []));
    }

    // attach delayed strokes (i-dots, t-bars, ...)
    for (const d of delayed) assignMark(units, d);

    return { ok: true, units, slant, quality, view: prep.view };
  }

  function boxOf(pieces) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pc of pieces) {
      for (const p of pc.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    return { minX, maxX, minY, maxY };
  }

  function buildUnit(ch, strokesOut, marks) {
    const firstPiece = strokesOut[0];
    const lastPiece = strokesOut[strokesOut.length - 1];
    const f = firstPiece.pts[0];
    const l = lastPiece.pts[lastPiece.pts.length - 1];
    const fd = G.dirAt(firstPiece.pts, 0, 4);
    const ld = G.dirAt(lastPiece.pts, lastPiece.pts.length - 1, 4);
    return {
      ch,
      strokes: strokesOut,
      marks,
      entry: { x: f.x, y: f.y, dx: fd.dx, dy: fd.dy, mid: firstPiece.entryMid },
      exit: { x: l.x, y: l.y, dx: ld.dx, dy: ld.dy, mid: lastPiece.exitMid },
      box: boxOf(strokesOut),
      hc: heightCost(ch, boxOf(strokesOut)),
    };
  }

  function assignMark(units, stroke) {
    const info = strokeInfo(stroke);
    const owners = 'ijtf:;!?"\'áéíóúüñÁÉÍÓÚÜÑ¿¡'; // letters that carry a mark or a dot of their own
    const score = (u) => {
      const lo = u.box.minX - 0.1;
      const hi = u.box.maxX + 0.1;
      let d = 0;
      if (info.cx < lo) d = lo - info.cx;
      else if (info.cx > hi) d = info.cx - hi;
      if (owners.includes(u.ch)) d -= 0.15;
      return d + 0.001 * Math.abs(info.cx - (u.box.minX + u.box.maxX) / 2);
    };
    // a long bar spanning several t/f letters is cut between them
    if (info.len > 0.9 && info.maxX - info.minX > 0.8) {
      const tu = units.filter((u) => 'tf'.includes(u.ch) && (u.box.minX + u.box.maxX) / 2 > info.minX && (u.box.minX + u.box.maxX) / 2 < info.maxX);
      if (tu.length >= 2) {
        const centers = tu.map((u) => (u.box.minX + u.box.maxX) / 2);
        const cuts = [];
        for (let i = 0; i < centers.length - 1; i++) cuts.push((centers[i] + centers[i + 1]) / 2);
        let pieces = [[]];
        let ci = 0;
        for (const p of stroke) {
          if (ci < cuts.length && p.x > cuts[ci]) {
            const prevPt = pieces[pieces.length - 1].slice(-1)[0];
            const shared = G.copyPt(p);
            if (prevPt) pieces[pieces.length - 1].push(shared);
            pieces.push([G.copyPt(p)]);
            ci++;
          } else pieces[pieces.length - 1].push(p);
        }
        pieces.forEach((pts, i) => {
          if (pts.length >= 2 && tu[i]) tu[i].marks.push({ pts });
        });
        return;
      }
    }
    let best = units[0];
    let bs = Infinity;
    for (const u of units) {
      // a late bar or dot that crosses a letter's strokes belongs to that letter
      const crosses = u.strokes.some((p) => polylinesCross(p.pts, stroke));
      const s = score(u) - (crosses ? 1 : 0);
      if (s < bs) {
        bs = s;
        best = u;
      }
    }
    best.marks.push({ pts: stroke });
  }

  const api = { alignWord, preprocess, fitView, fitFixed, initialView, learnProfile, deviation, inkBase, DEFAULT_PROFILE, heightCost, defaultWidth, normalize, cleanStroke, estimateSlant, splitDelayed, median, STEP };
  root.HW = root.HW || {};
  root.HW.align = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/render.js": function (module, exports, __req) {
/*
 * Strokes to filled ink outlines, as SVG path data. Used for the canvas, SVG export and PNG export.
 */
(function (root) {
  'use strict';
  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;

  const f2 = (v) => (Math.round(v * 100) / 100).toString();

  function smoothstep(t) {
    t = Math.min(1, Math.max(0, t));
    return t * t * (3 - 2 * t);
  }

  function dotPath(x, y, r) {
    return `M${f2(x - r)} ${f2(y)}a${f2(r)} ${f2(r)} 0 1 0 ${f2(2 * r)} 0a${f2(r)} ${f2(r)} 0 1 0 ${f2(-2 * r)} 0Z`;
  }

  // The constant pen is 0.12 x-heights wide at a pen thickness of 1. That is a Notability pen at
  // thickness 3 (1.2 pt wide) against a lowercase x-height of about 10 pt, measured from a sample page.
  const CONSTANT_W = 0.12 / 0.085;

  /**
   * stroke: {pts:[{x,y,w}], taperStart, taperEnd} in px; taper values are in x-heights.
   * constant: one width all along with round ends, like a ballpoint in a note-taking app, ignoring w and the tapers.
   */
  function strokeToPath(stroke, penPx, xh, constant) {
    let pts = stroke.pts;
    if (!pts.length) return '';
    const len0 = G.pathLength(pts);
    const w0 = pts[0].w || 1;
    if (pts.length < 2 || len0 < 0.25 * penPx) {
      const c = pts[Math.floor(pts.length / 2)];
      return dotPath(c.x, c.y, 0.5 * penPx * (constant ? CONSTANT_W : (c.w || 1) * 1.05));
    }
    // The Pencil records tiny back-and-forth jitter where it slows down. An outline offset from such a zigzag folds over
    // itself: white notches inside the stroke and a ragged double edge (the "bold" 2 and t in a blind test). Points closer
    // than a fifth of the pen to the last one kept are dropped; nothing that small can be seen under the pen anyway.
    const minGap = 0.1 * penPx * (constant ? CONSTANT_W : w0);
    const kept = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) if (G.dist(pts[i], kept[kept.length - 1]) >= minGap) kept.push(pts[i]);
    const lastPt = pts[pts.length - 1];
    if (kept.length > 1 && G.dist(lastPt, kept[kept.length - 1]) < minGap) kept.pop();
    kept.push(lastPt);
    pts = kept;
    const spacing = len0 / (pts.length - 1);
    if (spacing > 1.4) pts = G.catmull(pts, Math.ceil(spacing / 1.2));
    const n = pts.length;
    // arc length along the stroke
    const s = [0];
    for (let i = 1; i < n; i++) s.push(s[i - 1] + G.dist(pts[i - 1], pts[i]));
    const total = s[n - 1];
    const tsLen = Math.max(0.5, (stroke.taperStart > 0 ? stroke.taperStart : 0.08) * xh);
    const teLen = Math.max(0.5, (stroke.taperEnd > 0 ? stroke.taperEnd : 0.08) * xh);
    const tsMin = stroke.taperStart > 0 ? 0.25 : 0.6;
    const teMin = stroke.taperEnd > 0 ? 0.25 : 0.6;

    const hw = new Array(n);
    for (let i = 0; i < n; i++) {
      if (constant) {
        hw[i] = 0.5 * penPx * CONSTANT_W;
        continue;
      }
      const w = pts[i].w !== undefined ? pts[i].w : w0;
      const a = tsMin + (1 - tsMin) * smoothstep(s[i] / tsLen);
      const b = teMin + (1 - teMin) * smoothstep((total - s[i]) / teLen);
      hw[i] = 0.5 * penPx * w * Math.min(a, b);
    }
    // never let the pen be wider than the local radius of curvature (not for the constant pen: a real pen keeps its width
    // round a tight turn, and the narrowing showed as notches; the round joins below fill the turn instead)
    for (let i = 1; i < n - 1 && !constant; i++) {
      const ax = pts[i].x - pts[i - 1].x;
      const ay = pts[i].y - pts[i - 1].y;
      const bx = pts[i + 1].x - pts[i].x;
      const by = pts[i + 1].y - pts[i].y;
      const la = Math.hypot(ax, ay);
      const lb = Math.hypot(bx, by);
      if (la < 1e-6 || lb < 1e-6) continue;
      const turn = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
      if (turn > 0.02) {
        const r = (0.5 * (la + lb)) / turn;
        if (hw[i] > 0.8 * r) hw[i] = Math.max(0.5 * hw[i], 0.8 * r);
      }
    }

    // Each point's normal comes from the stroke's direction over about the pen's half width either side, not from its
    // immediate neighbours, so a wiggle smaller than the pen cannot flip it.
    const nx = new Array(n);
    const ny = new Array(n);
    for (let i = 0; i < n; i++) {
      let j = i;
      while (j > 0 && s[i] - s[j] < hw[i]) j--;
      let k = i;
      while (k < n - 1 && s[k] - s[i] < hw[i]) k++;
      const a = pts[j];
      const b = pts[k];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const l = Math.hypot(dx, dy) || 1;
      dx /= l;
      dy /= l;
      nx[i] = -dy;
      ny[i] = dx;
    }
    const d = [];
    const P = (x, y, first) => d.push((first ? 'M' : 'L') + f2(x) + ' ' + f2(y));
    for (let i = 0; i < n; i++) P(pts[i].x + nx[i] * hw[i], pts[i].y + ny[i] * hw[i], i === 0);
    // end cap: left -> forward -> right
    const e = n - 1;
    const edx = ny[e];
    const edy = -nx[e];
    for (let k = 1; k < 8; k++) {
      const phi = (Math.PI * k) / 8;
      P(pts[e].x + hw[e] * (Math.cos(phi) * nx[e] + Math.sin(phi) * edx), pts[e].y + hw[e] * (Math.cos(phi) * ny[e] + Math.sin(phi) * edy));
    }
    for (let i = n - 1; i >= 0; i--) P(pts[i].x - nx[i] * hw[i], pts[i].y - ny[i] * hw[i]);
    // start cap: right -> backward -> left
    const sdx = ny[0];
    const sdy = -nx[0];
    for (let k = 1; k < 8; k++) {
      const phi = (Math.PI * k) / 8;
      P(pts[0].x - hw[0] * (Math.cos(phi) * nx[0] + Math.sin(phi) * sdx), pts[0].y - hw[0] * (Math.cos(phi) * ny[0] + Math.sin(phi) * sdy));
    }
    // round joins: stamp a disc on every tight vertex (hides mitre / inner-loop artefacts)
    let discs = '';
    for (let i = 1; i < n - 1; i++) {
      const ax = pts[i].x - pts[i - 1].x;
      const ay = pts[i].y - pts[i - 1].y;
      const bx = pts[i + 1].x - pts[i].x;
      const by = pts[i + 1].y - pts[i].y;
      if (Math.hypot(ax, ay) < 1e-6 || Math.hypot(bx, by) < 1e-6) continue;
      const turn = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
      if (turn > 0.35) discs += dotPath(pts[i].x, pts[i].y, hw[i]);
    }
    return d.join('') + 'Z' + discs;
  }

  function layoutToPath(layout, penMult, constant) {
    const xh = layout.xh;
    const penPx = 0.085 * xh * (penMult || 1);
    const parts = [];
    for (const s of layout.strokes) parts.push(strokeToPath(s, penPx, xh, constant));
    return parts.join('');
  }

  function paperMarkup(layout, kind, lineColor) {
    const W = layout.width;
    const H = layout.height;
    const xh = layout.xh;
    const lh = layout.lineHeightPx;
    const base0 = layout.baselines[0];
    let out = '';
    if (kind === 'lined') {
      const y0 = base0 + 0.12 * xh;
      let y = y0 - Math.floor(y0 / lh) * lh;
      for (; y < H; y += lh) out += `<line x1="0" y1="${f2(y)}" x2="${W}" y2="${f2(y)}"/>`;
      out = `<g stroke="${lineColor}" stroke-width="1" opacity=".9">${out}</g>`;
      out += `<line x1="${f2(xh * 0.9)}" y1="0" x2="${f2(xh * 0.9)}" y2="${H}" stroke="#e58b8b" stroke-width="1.2" opacity=".8"/>`;
    } else if (kind === 'grid') {
      const g = Math.max(12, xh * 0.9);
      let s = '';
      for (let x = g; x < W; x += g) s += `<line x1="${f2(x)}" y1="0" x2="${f2(x)}" y2="${H}"/>`;
      for (let y = g; y < H; y += g) s += `<line x1="0" y1="${f2(y)}" x2="${W}" y2="${f2(y)}"/>`;
      out = `<g stroke="${lineColor}" stroke-width="1" opacity=".8">${s}</g>`;
    }
    return out;
  }

  /**
   * opts: {ink, pen (thickness multiplier), constant (one pen width all along), paper: 'white'|'plain'|'lined'|'grid'|'none',
   *        paperColor, lineColor}
   */
  function withDefaults(opts) {
    const o = Object.assign({ ink: '#1b1f3b', pen: 1, constant: false, paper: 'plain', paperColor: '#fffdf7', lineColor: '#b9c7e6' }, opts || {});
    if (o.paper === 'white') {
      o.paper = 'plain';
      o.paperColor = '#ffffff';
    }
    return o;
  }

  function toSVG(layout, opts) {
    const o = withDefaults(opts);
    const W = layout.width;
    const H = Math.ceil(layout.height);
    const d = layoutToPath(layout, o.pen, o.constant);
    let body = '';
    if (o.paper !== 'none') body += `<rect width="${W}" height="${H}" fill="${o.paperColor}"/>`;
    body += paperMarkup(layout, o.paper, o.lineColor);
    body += `<path d="${d}" fill="${o.ink}" fill-rule="nonzero"/>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${body}</svg>`;
  }

  function drawToCanvas(ctx, layout, opts, scale) {
    const o = withDefaults(opts);
    const sc = scale || 1;
    const W = layout.width;
    const H = Math.ceil(layout.height);
    ctx.save();
    ctx.setTransform(sc, 0, 0, sc, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (o.paper !== 'none') {
      ctx.fillStyle = o.paperColor;
      ctx.fillRect(0, 0, W, H);
    }
    const xh = layout.xh;
    const lh = layout.lineHeightPx;
    ctx.strokeStyle = o.lineColor;
    ctx.lineWidth = 1;
    if (o.paper === 'lined') {
      const y0 = layout.baselines[0] + 0.12 * xh;
      let y = y0 - Math.floor(y0 / lh) * lh;
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      for (; y < H; y += lh) {
        ctx.moveTo(0, y);
        ctx.lineTo(W, y);
      }
      ctx.stroke();
      ctx.strokeStyle = '#e58b8b';
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      ctx.moveTo(xh * 0.9, 0);
      ctx.lineTo(xh * 0.9, H);
      ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (o.paper === 'grid') {
      const g = Math.max(12, xh * 0.9);
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      for (let x = g; x < W; x += g) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, H);
      }
      for (let y = g; y < H; y += g) {
        ctx.moveTo(0, y);
        ctx.lineTo(W, y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = o.ink;
    ctx.fill(new Path2D(layoutToPath(layout, o.pen, o.constant)));
    ctx.restore();
  }

  /**
   * Move and grow a layout so none of its ink is outside it (a tall letter on the first line, a long tail at the
   * right), with `pad` to spare on every side. Returns how far everything moved right and down, so a caller that
   * places the layout somewhere can move it back by the same amount and keep the writing where it was meant to be.
   */
  function fitLayout(layout, pad) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of layout.strokes) {
      for (const p of s.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (!isFinite(minX)) return { dx: 0, dy: 0 };
    const dx = Math.max(0, pad - minX);
    const dy = Math.max(0, pad - minY);
    if (dx || dy) {
      for (const s of layout.strokes) {
        for (const p of s.pts) {
          p.x += dx;
          p.y += dy;
        }
      }
      layout.baselines = layout.baselines.map((b) => b + dy);
    }
    layout.width = Math.max(layout.width + dx, maxX + dx + pad);
    layout.height = Math.max(layout.height + dy, maxY + dy + pad);
    return { dx, dy };
  }

  const api = { strokeToPath, layoutToPath, toSVG, drawToCanvas, fitLayout };
  root.HW = root.HW || {};
  root.HW.render = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/sheet.js": function (module, exports, __req) {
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

  const Y = typeof require !== 'undefined' ? __req("src/synth.js") : root.HW.synth;
  const M = typeof require !== 'undefined' ? __req("src/math.js") : root.HW.math;
  const X = typeof require !== 'undefined' ? __req("src/mixed.js") : root.HW.mixed;
  const R = typeof require !== 'undefined' ? __req("src/render.js") : root.HW.render;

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
        }, redoOpt)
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

},
"src/synth.js": function (module, exports, __req) {
/*
 * Text to pen strokes. A small beam search picks recorded letters for each word (letters that
 * were written side by side get a bonus, repeats a penalty), joins are bridged with a smooth
 * curve, and a slow deformation adds drift. Letters are only moved, never rotated or scaled
 * one by one, so the pen path stays intact.
 */
(function (root) {
  'use strict';
  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;
  const S = typeof require !== 'undefined' ? __req("src/style.js") : root.HW.style;
  const A = typeof require !== 'undefined' ? __req("src/align.js") : root.HW.align;
  const Gl = typeof require !== 'undefined' ? __req("src/glyphs.js") : root.HW.glyphs;

  const STEP = A.STEP;
  const TRIM = 0.12; // how much of each half-ligature is replaced by the bridge
  const BEAM = 6;

  // ---- unit selection -------------------------------------------------------------------

  const MIN_TURN_RADIUS = 0.06; // x-heights; tightest curve a bridge may make

  function angleBetween(a, b) {
    const dot = Math.max(-1, Math.min(1, a.dx * b.dx + a.dy * b.dy));
    return Math.acos(dot);
  }

  function angleDiff(a, b) {
    let d = Math.abs(Math.atan2(a.dy, a.dx) - Math.atan2(b.dy, b.dx));
    if (d > Math.PI) d = 2 * Math.PI - d;
    return d;
  }

  function transCost(prev, cand) {
    if (!prev) return 0;
    const p = prev.unit;
    const u = cand.unit;
    if (prev.scale === 1 && cand.scale === 1 && p.wid === u.wid && u.idx === p.idx + 1) return -0.5;
    const pm = p.exit.mid && prev.scale === 1;
    const um = u.entry.mid && cand.scale === 1;
    if (pm && um) {
      const dy = Math.abs(p.exit.y - u.entry.y);
      // an end that is heading *down* at the join can't be bridged without a hairpin
      const down = Math.max(0, -p.exit.dy - 0.15) + Math.max(0, -u.entry.dy - 0.15);
      return 1.5 * dy + 0.8 * angleDiff(p.exit, u.entry) + 4 * down + (dy > 0.6 ? 3 : 0);
    }
    if (pm || um) return 0.7;
    return 0.05;
  }

  function pickSubset(list, k, rng) {
    if (list.length <= k) return list;
    const a = list.slice();
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(rng() * (a.length - i));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a.slice(0, k);
  }

  // ---- drawn stand-ins ---------------------------------------------------------------------------

  const penCache = new WeakMap();
  /** The writer's usual pen width, from the strokes they recorded. */
  function penWidth(style) {
    if (penCache.has(style)) return penCache.get(style);
    const ws = [];
    for (const list of style.byChar.values()) {
      for (const u of list.slice(0, 2)) for (const st of u.strokes) for (let i = 0; i < st.pts.length; i += 3) if (st.pts[i].w > 0) ws.push(st.pts[i].w);
      if (ws.length > 400) break;
    }
    ws.sort((a, b) => a - b);
    const w = ws.length ? ws[ws.length >> 1] : 1.2;
    penCache.set(style, w);
    return w;
  }

  const glyphCache = new WeakMap();
  /**
   * A unit (shaped like a letter cut out of a recorded word) for a character the writer has no sample of but that has a clean
   * drawing in glyphs.js, or null. Made once per style and character. It is a drawing, not their writing, so callers say so.
   */
  function glyphUnit(style, ch) {
    let cache = glyphCache.get(style);
    if (!cache) glyphCache.set(style, (cache = new Map()));
    if (cache.has(ch)) return cache.get(ch);
    const polys = Gl.polys(ch);
    let unit = null;
    if (polys) {
      const w = penWidth(style);
      const strokes = polys.map((poly) => {
        const pts = [];
        for (let i = 0; i < poly.length - 1; i++) {
          const a = poly[i];
          const b = poly[i + 1];
          const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.04));
          for (let k = 0; k < n; k++) pts.push({ x: a[0] + ((b[0] - a[0]) * k) / n, y: a[1] + ((b[1] - a[1]) * k) / n, w });
        }
        const last = poly[poly.length - 1];
        pts.push({ x: last[0], y: last[1], w });
        return { pts: pts.length >= 5 ? G.smooth(pts, 2, ['w']) : pts, taperStart: 0.12, taperEnd: 0.12, entryMid: false, exitMid: false };
      });
      const all = strokes.flatMap((s) => s.pts);
      const first = strokes[0].pts;
      const lastPts = strokes[strokes.length - 1].pts;
      const fd = G.dirAt(first, 0, 4);
      const ld = G.dirAt(lastPts, lastPts.length - 1, 4);
      unit = {
        ch,
        id: 'glyph:' + ch,
        glyph: true,
        strokes,
        marks: [],
        entry: { x: first[0].x, y: first[0].y, dx: fd.dx, dy: fd.dy, mid: false },
        exit: { x: lastPts[lastPts.length - 1].x, y: lastPts[lastPts.length - 1].y, dx: ld.dx, dy: ld.dy, mid: false },
        box: {
          minX: Math.min(...all.map((p) => p.x)),
          maxX: Math.max(...all.map((p) => p.x)),
          minY: Math.min(...all.map((p) => p.y)),
          maxY: Math.max(...all.map((p) => p.y)),
        },
        hc: 0,
        word: { suspect: false, units: [] },
        wid: 'glyph:' + ch,
        idx: 0,
      };
    }
    cache.set(ch, unit);
    return unit;
  }

  /** chars: array of single characters (already normalised). Returns [{unit, scale}] */
  /**
   * pins (optional): one unit id (or null) per character. A pinned character uses exactly that
   * example, which is how a page keeps every letter it had when only one letter is replaced.
   */
  function chooseUnits(style, chars, rng, ctx, pins) {
    const variation = ctx.variation;
    let beams = [{ cost: 0, seq: [] }];
    const n = chars.length;
    for (let j = 0; j < n; j++) {
      let fb = S.fallbackFor(style, chars[j]);
      if (!fb && ctx.glyphs) {
        const g = glyphUnit(style, chars[j]);
        if (g) {
          fb = { ch: chars[j], scale: 1, glyph: g };
          ctx.substituted.add(chars[j]);
        }
      }
      if (!fb) {
        ctx.missing.add(chars[j]);
        continue;
      }
      const pinned = pins && pins[j] && style.unitById ? style.unitById.get(pins[j]) : null;
      const usePin = !!pinned && pinned.ch === fb.ch && !pinned.skipped;
      const base = usePin ? [pinned] : fb.glyph ? [fb.glyph] : pickSubset(style.byChar.get(fb.ch), 24, rng);
      const next = [];
      for (const h of beams) {
        const prev = h.seq.length ? h.seq[h.seq.length - 1] : null;
        let list = base;
        if (!usePin && prev && prev.scale === 1 && fb.scale === 1) {
          const nat = prev.unit.word.units[prev.unit.idx + 1];
          if (nat && nat.ch === fb.ch && !nat.skipped && !list.includes(nat)) list = list.concat([nat]); // never one the writer crossed out
        }
        for (const unit of list) {
          const cand = { unit, scale: fb.scale, accent: fb.accent, flip: fb.flip, j };
          let c = h.cost + transCost(prev, cand);
          if (!prev && unit.entry.mid) c += 2;
          if (j === n - 1 && unit.exit.mid) c += 0.6;
          c += 2.5 * Math.min(unit.hc || 0, 3); // implausible shape for this character (mis-cut)
          c += 2 * (unit.odd || 0); // looks unlike the writer's other examples of this letter
          if (unit.word.suspect) c += 1.5; // taken from a word the aligner was unsure about
          if (unit.wrong) c += 2; // looks more like a different letter than this one (probably cut in the wrong place)
          if (unit.iso) {
            // Written on its own, so never mis-cut. Digits and symbols cut out of words are mis-cut far more often
            // than letters (a 9 comes out as a hook, a 1 picks up a stroke from its neighbour) and a single digit has
            // no run-in stroke to give it away, so the writer's own are strongly preferred. A lowercase letter carries
            // a run-in stroke the writer only makes when it stands alone, so it is kept to the start of a word.
            const neat = ctx.neat || 0; // 0..3: how much cleaner single letters are preferred over cut-out ones
            if (!/[A-Za-z]/.test(chars[j])) c -= 2.5;
            else if (j === 0 || n === 1) c -= 0.5 + 0.3 * neat;
            else if (/[a-z]/.test(chars[j])) c += 1.5 - neat;
          }
          if (unit.stray) c += 3; // carries a scrap of a neighbouring letter
          if (unit.open) c += 2.5; // the writer closes this letter, this copy stays open (cut wrongly?)
          c += 1.5 * (unit.far || 0); // unlike the writer's own single-letter version of it
          c += 4 * Math.min(Math.max(0, (unit.dev || 0) - 0.25), 1.5); // much taller / deeper than this writer usually writes it
          let rep = 0;
          for (const s of h.seq) if (s.unit === unit) rep++;
          c += variation * 1.2 * rep + variation * 0.12 * (ctx.usage.get(unit.id) || 0);
          // Letters have plenty of near-equal examples, so a little noise is enough to give another take. A digit or symbol has a few
          // clean examples and a strong preference for them (above): a nudge of 0.14 never made another seed pick another one, so for those
          // the noise is wider, +-1.0 at the default variation. That is still less than half that preference (2.5, less the repeat penalty),
          // so another seed swaps between the good examples but never puts a digit cut out of a word in front of a clean one.
          c += /[A-Za-z]/.test(chars[j]) ? rng() * 0.35 * variation : (rng() * 2 - 1) * 2.5 * variation;
          next.push({ cost: c, seq: h.seq.concat([cand]) });
        }
      }
      next.sort((a, b) => a.cost - b.cost);
      beams = next.slice(0, BEAM);
    }
    const best = beams[0].seq;
    for (const s of best) ctx.usage.set(s.unit.id, (ctx.usage.get(s.unit.id) || 0) + 1);
    return best;
  }

  // ---- assembly -------------------------------------------------------------------------

  function trimEnd(pts, len) {
    let acc = 0;
    while (pts.length > 4) {
      const d = G.dist(pts[pts.length - 1], pts[pts.length - 2]);
      if (acc + d > len) break;
      acc += d;
      pts.pop();
    }
  }

  function trimStart(pts, len) {
    let acc = 0;
    let cut = 0;
    while (pts.length - cut > 4) {
      const d = G.dist(pts[cut], pts[cut + 1]);
      if (acc + d > len) break;
      acc += d;
      cut++;
    }
    if (cut) pts.splice(0, cut);
  }

  /** Do the segments a-b and c-d cross each other? (proper crossings only) */
  function segmentsCross(a, b, c, d) {
    const side = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    const d1 = side(a, b, c);
    const d2 = side(a, b, d);
    const d3 = side(c, d, a);
    const d4 = side(c, d, b);
    return d1 * d2 < 0 && d3 * d4 < 0;
  }

  /**
   * A y (g, j, q) written in one go ends with the pen climbing back up across its own stem, towards the next letter. That
   * straight climb is part of the cut-out unit, so where nothing is joined after the letter (the end of a word, or a pen lift)
   * it hangs in the air as a diagonal line through the letter. Cut it off: walk back from the end while the stretch to the end
   * is still nearly straight (path <= 1.07 x chord), and if that run is at least 0.55 long, climbs at least 0.2 (y is up) and
   * crosses the letter's own earlier ink, truncate the stroke where the run starts. Returns whether it cut.
   */
  function cutReturnStroke(pts, ch) {
    const n = pts.length;
    if (!/^[gjqy]$/.test(ch) || n < 14) return false;
    const end = pts[n - 1];
    let path = 0;
    let start = -1;
    for (let i = n - 2; i >= 0; i--) {
      path += G.dist(pts[i], pts[i + 1]);
      const chord = G.dist(pts[i], end);
      if (chord < 0.2) continue; // too close to the end to say whether it is straight
      if (path > 1.07 * chord) break;
      start = i;
    }
    if (start < 0 || G.dist(pts[start], end) < 0.55 || end.y - pts[start].y < 0.2) return false;
    for (let j = 0; j + 1 <= start - 3; j++) {
      if (segmentsCross(pts[start], end, pts[j], pts[j + 1])) {
        pts.length = start + 1;
        return true;
      }
    }
    return false;
  }

  const MAX_JOIN_TURN = 60; // degrees; a bridge that bends more than this becomes a pen lift instead

  /**
   * Join the end of stroke `aIn` to the start of `bIn` with a smooth bridge. Works on copies.
   * Returns {a, b, bridge} or null when the join would bend sharply (then the caller lifts the
   * pen, as a real writer would, instead of drawing a kink).
   */
  function bridgeJoin(aIn, bIn) {
    const a = aIn.slice();
    const b = bIn.slice();
    trimEnd(a, TRIM);
    trimStart(b, TRIM);
    // The bridge needs enough length for the pen to make its turn at a sensible radius.
    // If the two ends are too close for the direction change between them, trim further
    // back on both sides until they are not.
    let p0;
    let p1;
    let t0;
    let t1;
    for (let tries = 0; tries < 10; tries++) {
      p0 = a[a.length - 1];
      p1 = b[0];
      t0 = G.dirAt(a, a.length - 1, 3);
      t1 = G.dirAt(b, 0, 3);
      const d = G.dist(p0, p1);
      const c = d > 1e-6 ? { dx: (p1.x - p0.x) / d, dy: (p1.y - p0.y) / d } : t0;
      const turn = Math.max(angleBetween(t0, c), angleBetween(c, t1));
      if (d >= MIN_TURN_RADIUS * turn || tries === 9) break;
      trimEnd(a, 0.05);
      trimStart(b, 0.05);
    }
    const bridge = G.hermite(p0, t0, p1, t1, STEP);
    if (G.maxTurnDeg(a.slice(-2).concat(bridge, b.slice(0, 2))) > MAX_JOIN_TURN) return null;
    return { a, b, bridge };
  }

  // ---- accents and upside-down marks ----------------------------------------------------

  // The strokes of an accent, in units of the x-height, centred on x = 0 and sitting on y = 0.
  const ACCENT_SHAPES = {
    acute: [[[-0.09, 0], [0.02, 0.13], [0.13, 0.3]]],
    grave: [[[0.09, 0], [-0.02, 0.13], [-0.13, 0.3]]],
    circ: [[[-0.14, 0], [0, 0.26], [0.14, 0]]],
    tilde: [], // drawn by tildePoly: never the same twice
    diaer: [[[-0.14, 0.2], [-0.125, 0.1]], [[0.12, 0.2], [0.135, 0.1]]],
  };

  /**
   * The strokes of an accent drawn over a letter: kind, where its middle is (cx), where it sits (y0), how big (k) and the
   * pen width of the letter under it. A little different every time, like a hand's.
   */
  /** One smooth wave, a single stroke: its length, height, where the wave starts and which hump is bigger are all different every time. */
  function tildePoly(rng) {
    const len = 0.42 + rng() * 0.22;
    const amp = 0.065 + rng() * 0.065;
    const phase = (rng() - 0.5) * 0.9;
    const skew = (rng() - 0.5) * 0.7;
    const n = 16;
    return Array.from({ length: n }, (_, i) => {
      const t = i / (n - 1);
      return [(t - 0.5) * len, 0.15 + amp * (1 + skew * (t - 0.5) * 2) * Math.sin(2 * Math.PI * t + phase)];
    });
  }

  function accentStrokes(kind, cx, y0, k, w, rng) {
    const dx = (rng() - 0.5) * 0.06;
    const dy = (rng() - 0.5) * 0.05;
    const tilt = (rng() - 0.5) * 0.25;
    const rot = (rng() - 0.5) * 0.4; // turned a little, either way
    const len = 1 + (rng() - 0.5) * 0.3; // and longer or shorter
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    return (kind === 'tilde' ? [tildePoly(rng)] : ACCENT_SHAPES[kind] || []).map((poly) => {
      const pts = [];
      const at = (p) => {
        const px = p[0] * cr - (p[1] - 0.15) * sr;
        const py = (p[1] - 0.15) * cr + p[0] * sr + 0.15;
        return { x: cx + dx + (px * len + tilt * py) * k, y: y0 + dy + py * len * k, w };
      };
      for (let i = 0; i < poly.length - 1; i++) {
        const a = poly[i];
        const b = poly[i + 1];
        const n = Math.max(1, Math.ceil((Math.hypot(b[0] - a[0], b[1] - a[1]) * k) / 0.04));
        for (let j = 0; j < n; j++) pts.push(at([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n]));
      }
      pts.push(at(poly[poly.length - 1]));
      return { pts, taperStart: 0.12, taperEnd: 0.12, delayed: true };
    });
  }

  /** A stroke that is only a dot: small, and above the x-height. */
  function isDot(piece) {
    let lo = Infinity;
    let hi = -Infinity;
    let l = Infinity;
    let r = -Infinity;
    for (const p of piece.pts) {
      lo = Math.min(lo, p.y);
      hi = Math.max(hi, p.y);
      l = Math.min(l, p.x);
      r = Math.max(r, p.x);
    }
    return hi - lo < 0.3 && r - l < 0.3 && lo > 0.9;
  }

  // a copy of a unit turned half way round about the middle of its box (an inverted ? or !), made once per unit
  const turned = new WeakMap();
  function turnedUnit(u) {
    let t = turned.get(u);
    if (t) return t;
    const cx = (u.box.minX + u.box.maxX) / 2;
    const cy = (u.box.minY + u.box.maxY) / 2;
    const turn = (p) => ({ ...p, x: 2 * cx - p.x, y: 2 * cy - p.y });
    const strokes = u.strokes.map((st) => ({ ...st, pts: st.pts.map(turn), entryMid: false, exitMid: false }));
    const first = strokes[0].pts[0];
    const lastPts = strokes[strokes.length - 1].pts;
    const last = lastPts[lastPts.length - 1];
    t = {
      ...u,
      _prof: undefined, // the spacing profile is of the letter the right way up
      strokes,
      marks: u.marks.map((m) => ({ ...m, pts: m.pts.map(turn) })),
      entry: { x: first.x, y: first.y, dx: -u.entry.dx, dy: -u.entry.dy, mid: false },
      exit: { x: last.x, y: last.y, dx: -u.exit.dx, dy: -u.exit.dy, mid: false },
      turned: true,
    };
    turned.set(u, t);
    return t;
  }

  /**
   * A letter the writer has only a few examples of (a capital X, the E and L that open a line) comes out the same every time, whatever the
   * seed. A copy a little turned, stretched and sheared makes each use its own. Never the original (units are cached).
   */
  function jitterUnit(u, rng, amount) {
    const k = amount === undefined ? 1 : amount;
    const rot = (rng() - 0.5) * 0.22 * k * (k < 1 ? 0.5 : 1); // a digit turns less (about 2.5 degrees): it leans with its row
    const sx = 1 + (rng() - 0.5) * 0.12 * k;
    const sy = 1 + (rng() - 0.5) * 0.1 * k;
    const sh = (rng() - 0.5) * 0.12 * k;
    // and, for a digit (amount under 1), a slow bend through it, so two copies of one example differ in their curves, not only in
    // their angle. Letters draw nothing more from the stream, so they are drawn as before.
    const bend = k < 1 ? 0.045 * k : 0;
    const ph = bend ? rng() * 6.283 : 0;
    const ph2 = bend ? rng() * 6.283 : 0;
    const cx = (u.box.minX + u.box.maxX) / 2;
    const cy = (u.box.minY + u.box.maxY) / 2;
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const map = (p) => {
      const x = (p.x - cx) * sx + bend * Math.sin(2.1 * (p.y - cy) + ph);
      const y = (p.y - cy) * sy + bend * Math.sin(2.3 * (p.x - cx) + ph2);
      return { ...p, x: cx + x * c - y * sn + sh * y, y: cy + y * c + x * sn };
    };
    return remapUnit(u, map, c, sn);
  }

  /** A copy of a unit with every point moved by map (entry and exit directions turned by the angle whose cos and sin are given). */
  function remapUnit(u, map, c, sn) {
    const dir = (e) => {
      const m = map({ x: e.x, y: e.y });
      const dx = e.dx * c - e.dy * sn;
      const dy = e.dy * c + e.dx * sn;
      return { ...e, x: m.x, y: m.y, dx, dy };
    };
    const strokes = u.strokes.map((st) => ({ ...st, pts: st.pts.map(map) }));
    const marks = u.marks.map((m) => ({ ...m, pts: m.pts.map(map) }));
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const piece of strokes.concat(marks)) {
      for (const p of piece.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    return { ...u, _prof: undefined, strokes, marks, entry: dir(u.entry), exit: dir(u.exit), box: { minX, maxX, minY, maxY }, jittered: true };
  }

  /**
   * opts.scrawl (0..1): fast notes on paper. Each letter its own size (about 14% x scrawl, now and then one half again to nearly
   * twice as big, as a 6 next to a small k in someone's class notes) and its own lean (about 5 degrees x scrawl), scaled about its
   * left foot so it stays on the line. A copy, never the cached unit; from the word's scrawl stream, so the letters chosen and their
   * spacing stream are the same as without it.
   */
  function scrawlUnit(u, rng, k, big) {
    let size = Math.exp(0.14 * k * G.gaussian(rng));
    const jump = rng() < 0.05 * k; // drawn either way, so turning big letters off changes nothing else
    const amount = 1.45 + 0.45 * rng();
    if (jump && big !== false) size *= amount;
    size = Math.max(0.6, Math.min(2, size));
    const lean = 0.09 * k * G.gaussian(rng);
    const x0 = u.box.minX;
    const map = (p) => ({ ...p, x: x0 + (p.x - x0) * size + lean * p.y * size, y: p.y * size });
    return remapUnit(u, map, 1, 0);
  }

  function assemble(choices, liftGap, clearance, rng, gaps) {
    const out = [];
    const joins = []; // where letters were bridged (kept so tests can check the joins are smooth)
    const marks = [];
    let prev = null;
    let wander = 0; // opts.bounce: the slow up and down along the word (see ly)
    const spans = []; // where each letter's ink starts and ends, along the word
    for (const ch of choices) {
      let u = ch.thin && !ch.flip && !ch.accent ? jitterUnit(ch.unit, rng, ch.thin) : ch.flip ? turnedUnit(ch.unit) : ch.unit;
      if (gaps && gaps.scrawl > 0 && u.strokes.length) u = scrawlUnit(u, gaps.srng, gaps.scrawl, gaps.scrawlBig);
      const sc = ch.scale;
      let conn = !!prev && prev.unit.exit.mid && u.entry.mid && prev.sc === 1 && sc === 1;
      // a little up and down from letter to letter (opts.bounce); a letter that carries on a recorded one keeps its lift.
      // Measured on the owner's own words: the bottoms of their x-height letters wander 0.16 x-heights round the word's line, cut
      // letters put side by side only 0.09 (each sits on its own word's fitted baseline). So on top of the small jump, a slow wander
      // (AR 0.5, 0.12 x-heights at bounce 1.5) from the bounce's own stream: which letters are chosen never changes.
      const carried = prev && prev.sc === 1 && sc === 1 && !u.turned && !prev.unit.turned && !u.jittered && !prev.unit.jittered && prev.unit.wid === u.wid && u.idx === prev.unit.idx + 1;
      if (gaps && gaps.bounce && !carried) wander = Math.max(-0.15, Math.min(0.15, 0.5 * wander + 0.866 * 0.08 * gaps.bounce * G.gaussian(gaps.brng))); // its tails would reach the next line
      const ly = !gaps || !gaps.bounce ? 0 : carried ? prev.ly : wander + (gaps.brng() * 2 - 1) * 0.03 * gaps.bounce;
      const natural = !!prev && prev.sc === 1 && sc === 1 && !u.turned && !prev.unit.turned && !u.jittered && !prev.unit.jittered && prev.unit.wid === u.wid && u.idx === prev.unit.idx + 1;
      let tx;
      let bridged = null;
      if (!prev) tx = -u.box.minX * sc;
      else if (natural) tx = prev.tx;
      else {
        if (conn) {
          tx = prev.tx + prev.unit.exit.x - u.entry.x;
          bridged = bridgeJoin(prev.lastStroke.pts, u.strokes[0].pts.map((p) => ({ x: tx + p.x * sc, y: p.y * sc + ly, w: p.w })));
          if (!bridged) conn = false; // no clean join between these two: lift the pen
        }
        if (!conn) {
          const base = prev.sc === 1 && sc === 1 ? A.inkBase(prev.unit, u) : null;
          const byBox = prev.tx + prev.unit.box.maxX * prev.sc + liftGap - u.box.minX * sc;
          const dotPair = (prev.unit.ch === '.' && /[0-9]/.test(u.ch)) || (u.ch === '.' && /[0-9]/.test(prev.unit.ch));
          const digitPair = /[0-9]/.test(prev.unit.ch) && /[0-9]/.test(u.ch);
          // digits and decimal points keep the distance the writer leaves in their numbers, when they have written enough of them
          const clear = (digitPair && gaps && gaps.digit) || (dotPair && gaps && gaps.dot) || clearance;
          if (clear && base !== null) {
            // nearest ink of the two letters ends up `want` apart, which varies a little like the writer's does
            // Letters (not digits or a point) sit closer than the measured clearance: it is measured on the pairs the writer did NOT
            // join, but their words also hold joined pairs, which sit closer, so words came out about 7% wider with more white gaps
            // between letters than the writer's own (held-out test on the owner's words: 1.36 gaps a word against 0.93, width
            // 1.69 against 1.58 heights; at 0.78 of the clearance, 0.8 and 1.56).
            const tight = clear === clearance ? 0.78 : 1;
            let want = Math.max(0.02, clear.median * tight + clear.sd * 0.5 * G.gaussian(rng));
            // a decimal point squeezed against its digits turns 71.45 into 7145, and digits that touch read as one
            if (dotPair) want = Math.max(want, 0.2);
            if (digitPair) want = Math.max(want, 0.15);
            tx = prev.tx + want - base;
            // a decimal point is tiny: whatever the nearest ink says, its digit neighbours keep a small gap from its own box
            if (dotPair) {
              const gap = tx + u.box.minX * sc - (prev.tx + prev.unit.box.maxX * prev.sc);
              if (gap < 0.12) tx += 0.12 - gap;
            }
          } else tx = byBox;
        }
      }

      const T = (p) => ({ x: tx + p.x * sc, y: p.y * sc + ly, w: p.w });
      let lastStroke = null;
      for (let pi = 0; pi < u.strokes.length; pi++) {
        const piece = u.strokes[pi];
        if (pi > 0 && ch.accent && u.ch === 'i' && isDot(piece)) continue; // the accent takes the dot's place (an i written on its own has its dot as a stroke)
        const pts = piece.pts.map(T);
        let stroke = null;
        if (pi === 0 && natural && piece.entryMid) {
          stroke = prev.lastStroke;
          for (let k = 1; k < pts.length; k++) stroke.pts.push(pts[k]);
        } else if (pi === 0 && conn) {
          stroke = prev.lastStroke;
          const at = bridged.a.length - 1;
          stroke.pts = bridged.a.concat(bridged.bridge, bridged.b);
          joins.push({ stroke, from: at, to: at + bridged.bridge.length + 1 });
        } else {
          stroke = { pts, taperStart: 0, taperEnd: 0 };
          if (pi === 0) {
            if (piece.entryMid) {
              trimStart(stroke.pts, TRIM);
              stroke.taperStart = 0.18;
            }
            if (prev && prev.unit.exit.mid && prev.lastStroke.taperEnd === 0) {
              trimEnd(prev.lastStroke.pts, TRIM);
              prev.lastStroke.taperEnd = 0.18;
            }
            if (prev && cutReturnStroke(prev.lastStroke.pts, prev.unit.ch)) prev.lastStroke.taperEnd = 0.18; // the climb back over a y's stem hangs in the air once nothing is joined after it
          }
          out.push(stroke);
        }
        lastStroke = stroke;
      }
      // an i that carries an accent has no dot: the accent takes its place
      if (!(ch.accent && u.ch === 'i')) for (const m of u.marks) marks.push({ pts: m.pts.map(T), taperStart: 0, taperEnd: 0, delayed: true });
      if (ch.accent) {
        const mid = tx + ((u.box.minX + u.box.maxX) / 2) * sc;
        const w = u.strokes[0].pts[u.strokes[0].pts.length >> 1].w;
        for (const m of accentStrokes(ch.accent, mid, u.box.maxY * sc + (u.ch === 'i' ? 0.2 : 0.14), 1 + (sc - 1) * 0.5, w, rng)) marks.push(m);
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (const piece of u.strokes.concat(u.marks)) {
        for (const p of piece.pts) {
          const x = tx + p.x * sc;
          if (x < lo) lo = x;
          if (x > hi) hi = x;
        }
      }
      spans.push([lo, hi]);
      prev = { unit: u, sc, tx, lastStroke, ly };
    }
    // a dangling connected tail at the very end of the word
    if (prev && prev.unit.exit.mid) {
      trimEnd(prev.lastStroke.pts, TRIM);
      prev.lastStroke.taperEnd = 0.18;
    }
    if (prev && cutReturnStroke(prev.lastStroke.pts, prev.unit.ch)) prev.lastStroke.taperEnd = 0.18;
    const all = out.concat(marks);
    for (const s of all) {
      if (s.pts.length >= 5) s.pts = G.smooth(s.pts, 1.6, ['w']);
    }
    // safety net: extra smoothing that fades in only around each bridge
    const strokeJoins = new Map();
    for (const j of joins) {
      if (!strokeJoins.has(j.stroke)) strokeJoins.set(j.stroke, []);
      strokeJoins.get(j.stroke).push(j);
    }
    for (const [stroke, list] of strokeJoins) {
      const n = stroke.pts.length;
      if (n < 8) continue;
      const wide = G.smooth(stroke.pts, 3);
      const w = new Float64Array(n);
      const HALF = 7;
      for (const j of list) {
        for (let i = Math.max(0, j.from - HALF); i <= Math.min(n - 1, j.to + HALF); i++) {
          const d = i < j.from ? j.from - i : i > j.to ? i - j.to : 0;
          const v = 0.5 + 0.5 * Math.cos((Math.PI * d) / (HALF + 1));
          if (v > w[i]) w[i] = v;
        }
      }
      for (let i = 0; i < n; i++) {
        if (!w[i]) continue;
        stroke.pts[i].x += (wide[i].x - stroke.pts[i].x) * w[i];
        stroke.pts[i].y += (wide[i].y - stroke.pts[i].y) * w[i];
      }
    }
    all.joins = joins;
    all.spans = spans;
    return all;
  }

  // ---- natural imperfection -------------------------------------------------------------

  function deform(strokes, rng, m, wordLevel) {
    if (m <= 0) return;
    const nY = G.makeNoise(rng);
    const nS = G.makeNoise(rng);
    const nT = G.makeNoise(rng);
    // per-word offset and size are replaced by the writer's measured line rhythm when we have it
    const off = wordLevel === false ? 0 : (rng() * 2 - 1) * 0.05 * m;
    const gs = wordLevel === false ? 1 : 1 + G.gaussian(rng) * 0.025 * m;
    for (const s of strokes) {
      for (const p of s.pts) {
        const u = p.x;
        const size = gs * (1 + 0.035 * m * nS(u / 2.2));
        const dy = 0.05 * m * nY(u / 1.4) + off;
        const sh = 0.06 * m * nT(u / 3);
        const x = p.x;
        const y = p.y;
        p.x = x * gs + y * sh;
        p.y = y * size + dy;
      }
    }
  }

  // a "word" that is only an operator or a relation: = + - < > and their kin, typed with spaces round them
  const OP_WORD = /^[=<>\u2264\u2265\u2260\u2248+\-\u2212\u00d7\u00f7\u00b1\u00b7\u2192\u21d2]{1,2}$/;

  /** The widest gap between two neighbouring letters of a word (spans: [lo, hi] of each letter along the word). */
  function innerGap(spans) {
    let g = 0;
    for (let i = 1; i < spans.length; i++) g = Math.max(g, spans[i][0] - spans[i - 1][1]);
    return g;
  }

  function bounds(strokes) {
    let minX = Infinity;
    let maxX = -Infinity;
    for (const s of strokes) for (const p of s.pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
    }
    return { minX, maxX };
  }

  function expandChars(word) {
    const out = [];
    for (const c of Array.from(word.normalize('NFC'))) for (const d of Array.from(S.normalizeChar(c))) out.push(d); // n + a combining tilde is the same as one n with a tilde
    return out;
  }

  const codeOf = (ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');

  /**
   * Before writing anything: which characters of `text` can the writer's handwriting not produce? Returns
   *   missing:     [{ch, code, words, standIn, speck}]  nothing can draw these (or, without opts.fallback, only a drawing could:
   *                                              standIn is true then, so the caller can offer it; speck: the writer did write
   *                                              one, too small to read, and it was left out)
   *   substituted: [{ch, code, words}]           drawn from glyphs.js because opts.fallback is on
   *   composed:    [ch]                          drawn from the writer's own letter and a mark (an accent, or a turned ? or !)
   * words are the words of the text each character is in, as typed (up to 6).
   */
  function checkText(style, text, opts) {
    const fallback = !!(opts && opts.fallback);
    const missing = new Map();
    const substituted = new Map();
    const composed = new Set();
    const note = (map, ch, word, standIn) => {
      if (!map.has(ch)) map.set(ch, { ch, code: codeOf(ch), words: [], standIn, speck: !!(style.specks && style.specks.includes(ch)) });
      const e = map.get(ch);
      if (!e.words.includes(word) && e.words.length < 6) e.words.push(word);
    };
    for (const word of String(text).normalize('NFC').split(/\s+/).filter(Boolean)) {
      for (const typed of Array.from(word)) {
        for (const c of Array.from(S.normalizeChar(typed))) {
          const fb = S.fallbackFor(style, c);
          if (fb) {
            if (fb.accent || fb.flip) composed.add(typed);
            continue;
          }
          const drawable = Gl.has(c);
          note(drawable && fallback ? substituted : missing, typed, word, drawable);
        }
      }
    }
    return { missing: Array.from(missing.values()), substituted: Array.from(substituted.values()), composed: Array.from(composed) };
  }

  /**
   * If the writer wrote this very word, pins for its letters so it is written back from their real strokes (the
   * letters of a recorded word fit each other, and none of them can have been cut wrongly out of a *different*
   * word). A word is pasted less and less willingly the more it has already been used on the page, and the
   * least-used recorded copy goes first, so a page does not repeat itself. Returns null to write the word fresh.
   */
  function wholeWordPins(style, chars, rng, ctx) {
    const reuse = ctx.wordReuse || 0;
    if (!reuse || !style.wholeWords) return null;
    const core = chars.join('').replace(/[.,!?;:]+$/, '');
    const found = style.wholeWords.get(core);
    if (!found || !found.length) return null;
    if (!ctx.wordUse) ctx.wordUse = new Map();
    let best = null;
    for (const w of found) {
      const used = ctx.wordUse.get(w) || 0;
      if (!best || used < best.used || (used === best.used && rng() < 0.5)) best = { w, used };
    }
    if (rng() >= reuse * Math.pow(0.55, best.used)) return null;
    ctx.wordUse.set(best.w, best.used + 1);
    return chars.map((_, i) => (i < core.length ? best.w.units[i].id : null));
  }

  /**
   * One word -> strokes in engine units (x from 0, baseline 0, x-height 1, no global slant).
   * A word takes one number from `rng` and makes its own streams from it, one for picking letters and
   * one for everything after (spacing, wobble), so what happens to one word cannot change another.
   * pins: see chooseUnits.
   * take (redo): 0 is the plain word. Another number mixes itself into this word's seed, so it gets streams of its own (other
   * examples, other spacing) and nothing else on the page notices: the number taken from `rng` is the same either way.
   * The result's `pins` are the examples it used, one id (or null) per character, ready to be given back as pins.
   */
  function synthWord(style, word, rng, ctx, pins, take) {
    const chars = expandChars(word).filter((c) => !/\s/.test(c));
    let seed = Math.floor(rng() * 4294967296) >>> 0;
    if (take) seed = takeSeed(seed, take);
    if (!chars.length) return null;
    const crng = G.mulberry32(seed);
    // a word the writer wrote is written back as they wrote it, unless the page has asked for specific letters
    const use = pins || wholeWordPins(style, chars, crng, ctx);
    const choices = chooseUnits(style, chars, crng, ctx, use);
    if (!choices.length) return null;
    // a letter with only a few examples gets a little turn and stretch each time it is used
    for (const c of choices) if (!c.flip && !c.accent && (style.byChar.get(c.unit.ch) || []).length <= 4 && /[A-Za-z]/.test(c.unit.ch)) c.thin = 1;
    // A digit is nearly always one of the writer's few single digits (four each in the user's data), so a page of working shows the
    // same four 2s again and again, copies to the pixel. Each use gets a smaller turn, stretch and bend of its own.
    for (const c of choices) if (!c.flip && !c.accent && !c.thin && /[0-9]/.test(c.unit.ch)) c.thin = 0.8;
    const arng = G.mulberry32((seed ^ 0x9e3779b9) >>> 0);
    const strokes = assemble(choices, style.liftGap, style.clearance, arng, { digit: style.digitClearance, dot: style.dotClearance, bounce: ctx.bounce, brng: ctx.bounce > 0 ? G.mulberry32((seed ^ 0x5bd1e995) >>> 0) : null, scrawl: ctx.scrawl || 0, scrawlBig: ctx.scrawlBig, srng: ctx.scrawl > 0 ? G.mulberry32((seed ^ 0x6a09e667) >>> 0) : null });
    const spans = strokes.spans;
    deform(strokes, arng, ctx.messiness, !ctx.rhythm);
    const b = bounds(strokes);
    for (const s of strokes) for (const p of s.pts) p.x -= b.minX;
    const used = chars.map(() => null);
    for (const c of choices) if (c.j !== undefined) used[c.j] = c.unit.id;
    return { strokes, width: b.maxX - b.minX, joins: strokes.joins, choices, spans: spans.map(([lo, hi]) => [lo - b.minX, hi - b.minX]), pins: used };
  }

  /** A word's seed for take number `take` (1, 2, ...): a different seed for each, the same every time. */
  const takeSeed = (seed, take) => (Math.imul(seed ^ Math.imul(take, 0x27d4eb2f), 0x85ebca6b) + Math.imul(take, 0x9e3779b1)) >>> 0;

  // ---- inline boxes (mixed.js) -----------------------------------------------------------

  // mixed.js puts a marker for each inline box (a piece of math, laid out already) into the text: MARK_OPEN, the box's number, MARK_CLOSE.
  // Characters from the private use area, which nobody types.
  const MARK_OPEN = '\uE000';
  const MARK_CLOSE = '\uE001';
  const MARK_RE = /\uE000(\d+)\uE001/;

  const cloneStrokes = (strokes, dx) => strokes.map((s) => ({ taperStart: s.taperStart, taperEnd: s.taperEnd, pts: s.pts.map((p) => ({ x: p.x + dx, y: p.y, w: p.w })) }));

  /**
   * A "word" that holds inline boxes, with or without plain text stuck to them ("(", then a box, then ","), as one unbreakable
   * piece in engine units like synthWord's. It takes ONE number from `rng` however many parts it has and whatever is in them,
   * and gives each text part a stream of its own, so editing a box never changes the letters of any other word.
   * The boxes are never changed (they are copied). Returns what synthWord returns plus up and down (x-heights of the boxes).
   */
  function synthCompound(style, word, rng, ctx, boxes, pinsParts) {
    const seed = Math.floor(rng() * 4294967296) >>> 0;
    const parts = word.split(/(\uE000\d+\uE001)/).filter(Boolean);
    const strokes = [];
    const choices = [];
    const spans = [];
    let x = 0;
    let up = 0;
    let down = 0;
    let prev = null;
    const partPins = []; // per part: the examples a text part used (null for a box), to give back as pins
    parts.forEach((part, j) => {
      const m = MARK_RE.exec(part);
      let piece = null;
      let w = 0;
      let t = null;
      if (m) {
        const box = boxes[Number(m[1])];
        if (!box) return;
        piece = cloneStrokes(box.strokes, 0);
        w = box.w;
        up = Math.max(up, box.up);
        down = Math.max(down, box.down);
      } else {
        t = synthWord(style, part, G.mulberry32((seed + 7919 * (j + 1)) >>> 0), ctx, pinsParts ? pinsParts[j] : null);
        if (!t) return;
        partPins[j] = t.pins;
        piece = t.strokes;
        w = t.width;
      }
      // a mark of punctuation stays close to the box before it, anything else gets the gap of a letter pair
      if (prev) x += prev.math && !m && /^[.,;:!?)\]]/.test(part) ? 0.08 : 0.25;
      if (t) {
        for (const c of t.choices) choices.push(c);
        for (const sp of t.spans) spans.push([sp[0] + x, sp[1] + x]);
      }
      for (const s of piece) {
        for (const p of s.pts) p.x += x;
        strokes.push(s);
      }
      x += w;
      prev = { math: !!m };
    });
    if (!strokes.length) return null;
    return { strokes, width: x, joins: [], choices, spans, up, down, pins: partPins };
  }

  // ---- redo one word ----------------------------------------------------------------------

  const stripPunct = (w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const sameIds = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const REDO_TRIES = 12; // other streams tried for each take that is asked for

  function redoError(msg) {
    const e = new Error(msg);
    e.redo = true;
    return e;
  }

  /**
   * Which word (or piece of math) does a redo request mean? `entries` are what the layout holds: {type: 'word', n, text} (n is the
   * layout's own word number) and {type: 'math', k, text} (k counts the pieces of math). The whole token is matched first, then the
   * TeX of a piece of math, then tokens with leading and trailing punctuation taken off ("9.81" finds "9.81," and "(9.81)").
   */
  function redoMatches(entries, req) {
    const words = entries.filter((e) => e.type === 'word');
    const maths = entries.filter((e) => e.type === 'math');
    const runs = entries.filter((e) => e.type === 'run');
    const hasMath = req.math !== undefined && req.math !== null;
    // a written run (digits with their point, a letter run) of a kind math answer, or of piece `math` of a kind mixed one
    if ((hasMath && req.word) || (!words.length && !maths.length)) {
      const pool = hasMath ? runs.filter((e) => e.box === req.math - 1) : runs;
      const w = String(req.word);
      const exact = pool.filter((e) => e.text === w);
      if (exact.length) return { list: exact };
      const core = stripPunct(w);
      return { list: core ? pool.filter((e) => stripPunct(e.text) === core) : [] };
    }
    if (hasMath) return { list: maths.slice(req.math - 1, req.math) };
    const w = String(req.word);
    const squash = (t) => t.replace(/\s+/g, ' ').trim();
    const exact = words.filter((e) => e.text === w);
    if (exact.length) return { list: exact };
    const tex = maths.filter((e) => squash(e.text) === squash(w) || '$' + squash(e.text) + '$' === squash(w));
    if (tex.length) return { list: tex };
    const core = stripPunct(w);
    return { list: core ? words.filter((e) => stripPunct(e.text) === core) : [] };
  }

  /** The distinct characters of a word the writer has at most one usable example of, for the report. */
  function fewExamples(style, text) {
    const few = [];
    for (const ch of new Set(expandChars(text))) {
      if (/\s/.test(ch)) continue;
      const fb = S.fallbackFor(style, ch);
      if (fb && (style.byChar.get(fb.ch) || []).length <= 1 && !few.includes(ch)) few.push(ch);
    }
    return few;
  }

  /**
   * Redraws chosen words of a layout and keeps every other word as it was. `run(patch)` lays the text out once with `patch` merged into
   * the options. The page picks each word's letters from state it shares with the words before it (which examples were used, which
   * recorded words were pasted), so simply drawing one word again would change all the words after it. Instead: lay the text out as it
   * is (that tells every word's examples), then lay it out again with every other word pinned to those examples (`pins`) and the chosen
   * word on a stream of its own (`retake`: the take number is mixed into that word's seed). Every other word keeps its examples;
   * positions may shift a little because the redone word has another width.
   *
   * requests: [{word, nth, take, math}]. Take 1 is a different drawing than the plain one, take 2 another, and so on: each take is the
   * next stream (at most REDO_TRIES of them for each) whose examples differ from the plain drawing and from the earlier takes. If there
   * is none (a digit with one clean example) the word stays as it was and the report says so. Throws (error.redo) when a word is not in
   * the text. Returns the layout, with `redo`: one report per request {word, math, text, nth, take, usedTake, matches, ok, changed, total, reason}.
   */
  function redoLayout(style, requests, run) {
    const first = run({});
    const entries = [];
    first.words.forEach((w, n) => {
      if (w && !w.compound) entries.push({ type: 'word', n, text: w.text });
    });
    (first.mathTex || []).forEach((tex, k) => entries.push({ type: 'math', k, text: tex }));
    // the written runs of every piece of math (kind math: one piece), in the order they were drawn: what redo of a run points at
    (first.runBoxes || []).forEach((runs, box) => runs.forEach((r, k) => entries.push({ type: 'run', box, k, text: r.text })));
    const nameOf = (req) => (req.math !== undefined && req.math !== null && !req.word ? 'math piece ' + req.math : '"' + req.word + '"');
    const slots = requests.map((req, i) => {
      const m = redoMatches(entries, req);
      if (!m.list.length || (req.nth && req.nth > m.list.length)) {
        const have = entries.filter((e) => e.type === 'word').map((e) => '"' + e.text + '"');
        const why = m.list.length ? `has ${m.list.length} match${m.list.length === 1 ? '' : 'es'}, so nth ${req.nth} does not exist` : 'is not in the text';
        const maths = (first.mathTex || []).map((t, k) => `${k + 1}: ${t}`);
        const runs = entries.filter((e) => e.type === 'run' && (req.math == null || e.box === req.math - 1)).map((e) => '"' + e.text + '"');
        throw redoError(`redo ${i + 1}: ${nameOf(req)} ${why}.${have.length || !runs.length ? ' The words are: ' + (have.join(', ') || '(none)') + '.' : ''}${maths.length ? ' The pieces of math are: ' + maths.join(' | ') + '.' : ''}${runs.length ? ' The written runs of the math are: ' + runs.join(', ') + '.' : ''}`);
      }
      return { req, entry: m.list[req.nth ? req.nth - 1 : 0], matches: m.list.length, nth: req.nth || null };
    });
    const seen = new Set();
    for (const sl of slots) {
      const key = sl.entry.type + (sl.entry.type === 'word' ? sl.entry.n : sl.entry.type === 'run' ? sl.entry.box + ':' + sl.entry.k : sl.entry.k);
      if (seen.has(key)) throw redoError(`redo: ${nameOf(sl.req)} is listed twice (it is the same place in the text). List each word once.`);
      seen.add(key);
    }
    // runs: per piece of math {pins: {run number: pins}, take: {run number: take}}; every run starts pinned to what the plain drawing used
    const runsOf = (lay) => (lay.runBoxes || []).map((rs) => { const pins = {}; rs.forEach((r, k) => { if (r.pins) pins[k] = r.pins; }); return { pins, take: {} }; });
    const state = { pins: first.words.map((w) => (w ? w.pins : null)), retake: {}, retakeMath: {}, runs: runsOf(first) };
    const idsOf = (lay, e) => (e.type === 'word' ? (lay.words[e.n] ? lay.words[e.n].ids : []) : e.type === 'run' ? ((lay.runBoxes[e.box] || [])[e.k] || { ids: [] }).ids : (lay.mathIds || [])[e.k] || []);
    let cur = first;
    const reports = [];
    for (const sl of slots) {
      const e = sl.entry;
      const take = sl.req.take || 1;
      const base = idsOf(first, e);
      const seenIds = [base];
      let accepted = null; // {s, lay, ids}
      const patchFor = (s) => {
        if (e.type === 'word') {
          const pins = state.pins.slice();
          pins[e.n] = null; // this word is drawn afresh, on its own stream
          return { pins, retake: Object.assign({}, state.retake, { [e.n]: s }), retakeMath: state.retakeMath, runs: state.runs };
        }
        const runs = state.runs.slice();
        if (e.type === 'run') {
          const b = runs[e.box];
          const pins = Object.assign({}, b.pins);
          delete pins[e.k]; // this run is drawn afresh, on its own stream
          runs[e.box] = { pins, take: Object.assign({}, b.take, { [e.k]: s }) };
          return { pins: state.pins, retake: state.retake, retakeMath: state.retakeMath, runs };
        }
        runs[e.k] = null; // a whole piece of math redone: none of its runs is pinned
        return { pins: state.pins, retake: state.retake, retakeMath: Object.assign({}, state.retakeMath, { [e.k]: s }), runs };
      };
      let got = 0;
      for (let s = 1; s <= REDO_TRIES * take && got < take; s++) {
        const lay = run(patchFor(s));
        const ids = idsOf(lay, e);
        if (seenIds.some((q) => sameIds(q, ids))) continue;
        seenIds.push(ids);
        got++;
        accepted = { s, lay, ids };
      }
      const report = { type: e.type, word: sl.req.word !== undefined ? sl.req.word : null, math: sl.req.math || null, text: e.type === 'math' ? '$' + e.text + '$' : e.text, box: e.box, nth: sl.nth, take, usedTake: got, matches: sl.matches, ok: got > 0, changed: 0, total: base.length, reason: '' };
      if (accepted) {
        report.changed = accepted.ids.reduce((n, id, i) => n + (id === base[i] ? 0 : 1), 0);
        if (e.type === 'word') {
          state.pins[e.n] = accepted.lay.words[e.n].pins;
          state.retake[e.n] = accepted.s;
        } else if (e.type === 'math') state.retakeMath[e.k] = accepted.s;
        if (e.type !== 'word') {
          // the piece of math now draws what the accepted layout drew: keep its other runs (and a run just redone) pinned to that
          const box = e.type === 'run' ? e.box : e.k;
          const was = state.runs[box] || { pins: {}, take: {} };
          const fresh = runsOf(accepted.lay)[box];
          state.runs[box] = { pins: fresh.pins, take: e.type === 'run' ? Object.assign({}, was.take, { [e.k]: accepted.s }) : {} };
        }
        cur = accepted.lay;
      } else {
        const few = e.type !== 'math' ? fewExamples(style, e.text) : [];
        report.reason = few.length ? `only one usable example of ${few.join(' and ')}` : `no other example fits (${REDO_TRIES} streams were tried and all gave the same examples)`;
      }
      reports.push(report);
    }
    cur.redo = reports;
    return cur;
  }

  // ---- page layout ----------------------------------------------------------------------

  /**
   * opts: {xh (px), width (px), lineHeight (x-heights), wordSpacing, messiness 0..1,
   *        neatness 0..1 (how much the writer's clean single letters are preferred over letters cut out of words),
   *        wordReuse 0..1 (how willingly a word the writer wrote is written back from their real strokes), variation 0..1, slantDelta (deg), seed, margin (px)}
   * returns {width, height, strokes:[{pts:[{x,y,w}], taperStart, taperEnd}], missing:[...], baselines:[...]}
   */
  function layout(style, text, opts) {
    const o = Object.assign(
      { xh: 34, width: 900, lineHeight: 3.1, wordSpacing: 1, messiness: 0.3, variation: 0.4, slantDelta: 0, seed: 1, wordReuse: 0.25, neatness: 0.5, bounce: 1.5, sizeDrift: 1 },
      opts || {}
    );
    if (o.bounce === undefined) o.bounce = 1.5; // a caller that passes the key with nothing in it gets the default
    if (o.redo && o.redo.length) return redoLayout(style, o.redo, (patch) => layout(style, text, Object.assign({}, o, patch, { redo: null })));
    const rng = G.mulberry32(o.seed);
    // The writer's own line rhythm (word gaps, baseline / size / slant drift), when they have
    // written full lines. The Natural variation slider scales it: 30% (the default) is exactly as
    // measured, 0 is none, above 30% exaggerates.
    const R = style.rhythm && style.rhythm.learned ? style.rhythm : null;
    const k = R ? Math.min(3.5, Math.max(0, o.messiness / 0.3)) : 0;
    const ctx = { variation: o.variation, messiness: o.messiness, usage: new Map(), missing: new Set(), substituted: new Set(), glyphs: !!o.fallbackGlyphs, rhythm: !!R, wordReuse: o.wordReuse, wordUse: new Map(), neat: 4 * o.neatness, bounce: o.bounce, scrawl: Math.max(0, Math.min(1, Number(o.scrawl) || 0)), scrawlBig: o.scrawlBig };
    remember(ctx, o.memory);
    const xh = o.xh;
    const margin = o.margin != null ? o.margin : xh * 1.2;
    const lineH = o.lineHeight * xh;
    const tanS = Math.tan(style.slant + (o.slantDelta * Math.PI) / 180);
    const spaceW = 0.6 * xh * o.wordSpacing;
    const firstBase = margin + 1.7 * xh;

    const strokesOut = [];
    const wordsOut = [];
    const baselines = [];
    // opts.inline (mixed.js): boxes of laid-out math. Which line each stroke and word is on, and how far each line's boxes reach up and down
    // (x-heights), so lines holding tall boxes can be given room once all words are placed
    const boxes = o.inline || null;
    const strokeLine = [];
    const strokeTall = []; // per stroke: it belongs to a word holding a tall box (opts.snapLines looks at its ink)
    const wordLine = [];
    const reachUp = [];
    const reachDown = [];
    let line = 0;
    let x = margin;
    let lineStart = margin; // where the current line began (a word wider than the line still goes on it, never on an empty line of its own)
    const pickSlope = () => (R ? Math.tan(R.slopeSd * k * G.gaussian(rng)) : (rng() * 2 - 1) * 0.006 * o.messiness);
    let slope = pickSlope();
    let wordOff = 0;
    let liftState = 0; // opts.bounce: how far this word sits above or below the line, in x-heights
    // the gap left after the last word, the widest gap between letters inside it, and how far its ink reaches past its last letter
    let lastGap = null;
    let prevInner = 0;
    let prevTail = 0;
    let prevOp = false;
    // its own random stream: how much bounce there is never changes which letters are chosen or how they are spaced
    const brng = o.bounce > 0 ? G.mulberry32((o.seed * 2654435761 + 12345) >>> 0) : null;
    const wavePhase = brng ? brng() * 6.283 : 0;
    let sizeState = 0; // log scale of the current word, drifts like the writer's does
    baselines.push(firstBase);
    // AR(1): next = rho * previous + noise, so drift is smooth along the line instead of jumping
    const ar = (prev, rho, sd) => rho * prev + Math.sqrt(1 - rho * rho) * sd * G.gaussian(rng);

    // opts.hand: a line written by hand does not start exactly under the one before. Its own stream, so the letters do not change.
    const hrng = o.hand ? G.mulberry32(((Number(o.seed) || 1) ^ 0x2c1b3c6d) >>> 0) : null;
    // and it rises a little to the right, as the owner's rows do on paper (1 to 2 degrees; y is down here, so up is negative)
    // Measured on the owner's Derivatives #3 (row bottoms fitted in their vector ink): rows climb a median 4.8 degrees, 4 to 10. A long
    // line of words cannot climb like that (it would reach the line above), so see climbOf. Not on printed ruled lines: it follows them.
    const rise = () => (hrng && !o.snapLines ? -(0.08 + 0.035 * G.gaussian(hrng)) : 0);
    // the climb levels off softly after about 1.2 x-heights (a hand drifting up corrects itself): short lines keep the full tilt
    const climbOf = (dxPx) => {
      const c = slope * dxPx;
      if (!hrng) return c;
      const cap = 1.2 * xh;
      return cap * Math.tanh(c / cap);
    };
    slope += rise();
    // opts.scrawl: each line leans its own way (about 3 degrees x scrawl) and tilts a little more, as fast notes do. Its own stream.
    const lrng = ctx.scrawl > 0 ? G.mulberry32(((Number(o.seed) || 1) ^ 0x3c6ef372) >>> 0) : null;
    const lineLean = () => (lrng ? 0.05 * ctx.scrawl * G.gaussian(lrng) : 0);
    const lineTilt = () => (lrng && !o.snapLines ? 0.015 * ctx.scrawl * G.gaussian(lrng) : 0);
    let lean = lineLean();
    slope += lineTilt();
    const newLine = () => {
      line++;
      x = margin + (hrng ? (hrng() * 2 - 1) * 0.35 * xh : 0);
      lineStart = x;
      slope = pickSlope() + rise() + lineTilt();
      lean = lineLean();
      wordOff = 0;
      liftState = 0;
      lastGap = null;
      prevInner = 0;
      prevTail = 0;
      prevOp = false;
      sizeState = 0;
      baselines.push(firstBase + line * lineH);
    };

    let wordNo = 0;
    const paragraphs = text.replace(/\r/g, '').split('\n');
    paragraphs.forEach((para, pi) => {
      if (pi > 0) newLine();
      const words = para.split(/[ \t]+/).filter(Boolean);
      for (const word of words) {
        const pinsForWord = o.pins ? o.pins[wordNo] : null;
        const takeForWord = o.retake ? o.retake[wordNo] : 0; // redo: this word's take (see redoLayout)
        wordNo++;
        const compound = !!boxes && word.includes(MARK_OPEN);
        const w = compound ? synthCompound(style, word, rng, ctx, boxes, pinsForWord) : synthWord(style, word, rng, ctx, pinsForWord, takeForWord);
        if (!w) {
          wordsOut.push(null); // keeps the numbering of words, so pins stay lined up
          wordLine.push(line);
          continue;
        }
        // to pixels, with slant (and, from the writer's rhythm, this word's own size and slant)
        let sc = 1;
        let tanW = tanS;
        if (R) {
          sizeState = ar(sizeState, R.sizeRho, R.sizeSd * k * o.sizeDrift); // sizeDrift: less of it inside a small answer box
          sc = Math.exp(sizeState);
          tanW = Math.tan(style.slant + (o.slantDelta * Math.PI) / 180 + R.slantSd * k * G.gaussian(rng));
        }
        if (lean) tanW = Math.tan(Math.atan(tanW) + lean);
        const pxStrokes = w.strokes.map((s) => ({
          taperStart: s.taperStart,
          taperEnd: s.taperEnd,
          pts: s.pts.map((p) => ({ x: (p.x + p.y * tanW) * xh * sc, y: -p.y * xh * sc, w: p.w })),
        }));
        const b = bounds(pxStrokes);
        const wpx = b.maxX - b.minX;
        // An = or + typed with spaces round it is not a word: a full word gap each side spread "P(X > 0)" and "x = -3" over
        // twice the room the writer gives them (about 0.8 x-heights round =, not 1.75). Half the gap, at least 0.5 x-heights.
        const op = OP_WORD.test(word);
        if (lastGap !== null && x > lineStart && (op || prevOp)) {
          const keep = Math.max(0.5 * xh * o.wordSpacing, 0.45 * lastGap);
          if (keep < lastGap) {
            x -= lastGap - keep;
            lastGap = keep;
          }
        }
        // A gap between words has to read as one: clearly wider than the widest gap between two letters inside either word, or
        // "is wrong" reads as one word and "pass ion" as two.
        // (measured between the letters themselves at mid height, as the eye does, not between the slanted ink's outer edges)
        const inner = compound || !w.spans.length ? 0 : innerGap(w.spans) * xh * sc; // math inside a word has its own spacing
        const leadIn = !w.spans.length ? 0 : (w.spans[0][0] + 0.5 * tanW) * xh * sc - b.minX;
        const tailOut = !w.spans.length ? 0 : b.maxX - (w.spans[w.spans.length - 1][1] + 0.5 * tanW) * xh * sc;
        if (x > lineStart && lastGap !== null) {
          const need = 1.6 * Math.max(prevInner, inner);
          const seen = lastGap + prevTail + leadIn;
          if (seen < need) x += need - seen;
        }
        if (x > lineStart && x + wpx > o.width - margin) newLine();
        if (w.up !== undefined) {
          reachUp[line] = Math.max(reachUp[line] || 0, w.up * sc);
          reachDown[line] = Math.max(reachDown[line] || 0, w.down * sc);
        }
        if (R) wordOff = ar(wordOff / xh, R.baseRho, R.baseSd * k) * xh;
        else wordOff = wordOff * 0.7 + (rng() * 2 - 1) * 0.035 * xh * o.messiness;
        // opts.bounce: a small up and down, on top of the writer's own drift: a slow wave along the line, each word a little above or
        // below its neighbours, and a slight tilt of each word (nothing is drawn from the random stream when it is 0)
        let lift = 0;
        let tilt = 0;
        if (o.bounce > 0) {
          liftState = 0.4 * liftState + Math.sqrt(1 - 0.16) * 0.06 * o.bounce * G.gaussian(brng);
          lift = (liftState + 0.05 * o.bounce * Math.sin(wavePhase + (6.283 * (x - margin)) / (14 * xh))) * xh;
          tilt = G.gaussian(brng) * 0.018 * o.bounce;
        }
        const base = baselines[line] + climbOf(x - margin) + wordOff + lift;
        const dx = x - b.minX;
        for (const s of pxStrokes) {
          for (const p of s.pts) {
            p.y += base + (p.x - b.minX) * tilt;
            p.x += dx;
          }
          strokesOut.push(s);
          strokeLine.push(line);
          strokeTall.push(compound && w.up !== undefined && (w.up * sc > 1.9 || w.down * sc > 0.9));
        }
        wordLine.push(line);
        // where each letter ended up on the page, so a tap can be traced back to the example that drew it
        wordsOut.push({
          text: boxes ? word.replace(/\uE000(\d+)\uE001/g, (_, n) => '$' + (boxes[Number(n)] ? boxes[Number(n)].tex : '') + '$') : word,
          choices: w.choices.map((c) => c.unit),
          ids: w.choices.map((c) => c.unit.id),
          pins: w.pins, // the same examples as ids, but one per character (a plain word) or per part (a word with math): what `pins` takes
          compound,
          spans: w.spans.map(([lo, hi]) => [(lo + 0.5 * tanW) * xh * sc + dx, (hi + 0.5 * tanW) * xh * sc + dx]),
          top: base - 2.7 * xh * sc,
          bottom: base + 1.3 * xh * sc,
        });
        // a gap is never tiny (it would read as one word), and a little wider after . , ! ? ; :
        const floor = /[.,!?;:]$/.test(word) ? 0.4 : 0.28;
        // and never wider than the writer's usual gap and one spread more (an unlucky draw left holes in a line), nor narrower than it
        // less one and a half (a draw of 0.6 x-heights ran "even realize" together though it was wider than the gaps inside both)
        const spread = R ? R.gapSd * Math.max(1, k) : 0;
        const gap = R ? Math.min(R.gapMean + spread, Math.max(floor, R.gapMean - 1.5 * spread, R.gapMean + R.gapSd * k * G.gaussian(rng))) * xh * o.wordSpacing : spaceW * (0.85 + 0.3 * rng());
        x += wpx + gap;
        lastGap = gap;
        prevInner = inner;
        prevTail = tailOut;
        prevOp = op;
      }
    });

    let height = baselines[baselines.length - 1] + 1.5 * xh + margin * 0.5;
    // Lines with tall boxes (a fraction, an integral with limits) get room so they do not touch the lines around them. A line with
    // nothing beyond the usual reach (ascenders up to 1.9 x-heights, descenders down to 0.9) gets none, so plain text is unchanged.
    const NORMAL_UP = 1.9;
    const NORMAL_DOWN = 0.9;
    const GAP = 0.5; // letters now wander up and down a little inside their words (assemble), so a little more than 0.35
    let lineInk = null;
    if (reachUp.length || reachDown.length) {
      const shift = [];
      let total = 0;
      // opts.snapLines: how far (px) tall ink on line i-1 or i overlaps the neighbouring line's ink in the same columns
      const snapOverlap = (i) => {
        if (!o.snapLines) return 0;
        const ext = (ln, tallOnly) => {
          const out = [];
          strokesOut.forEach((st, k) => {
            if (strokeLine[k] !== ln || (tallOnly && !strokeTall[k])) return;
            let x0 = Infinity;
            let x1 = -Infinity;
            let y0 = Infinity;
            let y1 = -Infinity;
            for (const p of st.pts) {
              if (p.x < x0) x0 = p.x;
              if (p.x > x1) x1 = p.x;
              if (p.y < y0) y0 = p.y;
              if (p.y > y1) y1 = p.y;
            }
            out.push({ x0, x1, y0, y1 });
          });
          return out;
        };
        const mar = 0.1 * xh;
        let worst = -Infinity;
        const pass = (tall, other, down) => {
          for (const t of tall) for (const q of other) {
            if (q.x1 < t.x0 - mar || q.x0 > t.x1 + mar) continue;
            worst = Math.max(worst, down ? t.y1 - q.y0 : q.y1 - t.y0);
          }
        };
        pass(ext(i - 1, true), ext(i, false), true); // a tall piece reaching down over the next line's ink
        pass(ext(i, true), ext(i - 1, false), false); // a tall piece reaching up into the line above's ink
        return worst;
      };
      for (let i = 0; i < baselines.length; i++) {
        const tallUp = (reachUp[i] || 0) > NORMAL_UP;
        const tallDownAbove = i > 0 && (reachDown[i - 1] || 0) > NORMAL_DOWN;
        // opts.snapLines (the caller writes on ruled lines): the room is a whole number of line heights, so every line stays on a
        // rule, and it is given only where the ink really collides: with the lines exactly one line height apart, a tall piece
        // (its own strokes) may overlap the other line's ink within its columns (+-0.1 x-heights) by at most 0.15 x-heights (about 1.4 pt: a brush of ink is not a collision); with
        // more than that whole line heights are skipped, with less there is no room at all (a fraction just pokes under the rule).
        // The first line moves nothing.
        if (i === 0) total += tallUp && !o.snapLines ? Math.max(0, reachUp[0] - 1.7) * xh : 0;
        else if (o.snapLines) {
          const hit = snapOverlap(i);
          if (hit > 0.15 * xh) total += Math.ceil((hit - 0.15 * xh) / lineH - 1e-6) * lineH;
        } else if (tallUp || tallDownAbove) {
          const need = Math.max(reachDown[i - 1] || 0, NORMAL_DOWN) + Math.max(reachUp[i] || 0, NORMAL_UP) + GAP;
          total += Math.max(0, need * xh - lineH);
        }
        shift.push(total);
      }
      strokesOut.forEach((s, i) => {
        const d = shift[strokeLine[i]];
        if (d) for (const p of s.pts) p.y += d;
      });
      wordsOut.forEach((wd, i) => {
        const d = shift[wordLine[i]];
        if (wd && d) {
          wd.top += d;
          wd.bottom += d;
        }
      });
      baselines.forEach((b, i) => (baselines[i] = b + shift[i]));
      const last = baselines.length - 1;
      height += shift[last] + Math.max(0, (reachDown[last] || 0) - 1.3) * xh;
      // what each line really covers (px), and whether it holds something tall: for a caller (or a test) checking lines do not touch
      lineInk = baselines.map((_, i) => ({ top: Infinity, bottom: -Infinity, tall: (reachUp[i] || 0) > NORMAL_UP || (reachDown[i] || 0) > NORMAL_DOWN }));
      strokesOut.forEach((s, i) => {
        const L = lineInk[strokeLine[i]];
        for (const p of s.pts) {
          if (p.y < L.top) L.top = p.y;
          if (p.y > L.bottom) L.bottom = p.y;
        }
      });
    }
    const result = { width: o.width, height, strokes: strokesOut, words: wordsOut, missing: Array.from(ctx.missing), substituted: Array.from(ctx.substituted), baselines, xh, lineHeightPx: lineH };
    if (lineInk) result.lineInk = lineInk;
    if (o.memory) result.memory = { usage: ctx.usage, wordUse: ctx.wordUse };
    return result;
  }

  /**
   * opts.memory = {usage, wordUse}: what earlier pieces of writing on the same page used (the examples, and the recorded words pasted
   * whole), so this one avoids them too. Each answer of a filled page used to start afresh, and "the" in thirty answer boxes was the
   * same recorded "the" thirty times. Copied in, never changed here: the caller keeps the result's .memory of the drawing it keeps.
   */
  function remember(ctx, memory) {
    if (!memory) return;
    for (const [k, v] of memory.usage || []) ctx.usage.set(k, v);
    for (const [k, v] of memory.wordUse || []) ctx.wordUse.set(k, v);
  }

  const api = { remember, layout, redoLayout, MARK_OPEN, MARK_CLOSE, synthWord, chooseUnits, assemble, deform, checkText, glyphUnit, cutReturnStroke, accentStrokes };
  root.HW = root.HW || {};
  root.HW.synth = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/glyphs.js": function (module, exports, __req) {
/*
 * Clean vector drawings for characters, as lists of polylines in engine units (x from 0, baseline 0, x-height 1, y up).
 * They are what gets drawn when the writer has no sample of a symbol (math mode always, plain text when asked), and the
 * writing engine turns them into hand-wobbled strokes. There are none for letters and digits: those cannot be faked, so a
 * letter the writer never wrote is reported, not drawn.
 */
(function (root) {
  'use strict';

  const line = (x0, y0, x1, y1) => [[x0, y0], [x1, y1]];
  const dot = (x, y) => [[x, y], [x + 0.01, y + 0.02]];
  const ring = (cx, cy, r, n) => {
    const p = [];
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * 2 * Math.PI;
      p.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
    }
    return p;
  };
  const wave = (x0, x1, y, amp) => Array.from({ length: 12 }, (_, i) => [x0 + ((x1 - x0) * i) / 11, y + amp * Math.sin((2 * Math.PI * i) / 11)]);
  const question = () => [[[0.05, 1.4], [0.12, 1.75], [0.38, 1.75], [0.45, 1.45], [0.25, 1.1], [0.22, 0.65]], dot(0.22, 0.05)];

  /**
   * The polylines for `c`, or null when there is no drawing for it. up and down (in x-heights) are how far a bracket reaches
   * above the baseline and below it; they only matter for brackets, bars and the integral and sum signs.
   */
  function polys(c, up, down) {
    const U = up === undefined ? 1.8 : up;
    const D = down === undefined ? 0.4 : down;
    const mid = (U - D) / 2;
    switch (c) {
      case '[': return [[[0.35, U], [0, U], [0, -D], [0.35, -D]]];
      case ']': return [[[0, U], [0.35, U], [0.35, -D], [0, -D]]];
      case '{': return [[[0.4, U], [0.2, U - 0.1], [0.2, mid + 0.15], [0, mid], [0.2, mid - 0.15], [0.2, -D + 0.1], [0.4, -D]]];
      case '}': return [[[0, U], [0.2, U - 0.1], [0.2, mid + 0.15], [0.4, mid], [0.2, mid - 0.15], [0.2, -D + 0.1], [0, -D]]];
      case '(': return [[[0.35, U], [0.08, mid + 0.4], [0.08, mid - 0.4], [0.35, -D]]];
      case ')': return [[[0, U], [0.27, mid + 0.4], [0.27, mid - 0.4], [0, -D]]];
      case '|': return [[[0, U], [0.02, -D]]];
      case '<': return [[[0.55, 0.95], [0, 0.5], [0.55, 0.05]]];
      case '>': return [[[0, 0.95], [0.55, 0.5], [0, 0.05]]];
      case '≤': return [[[0.55, 1.0], [0, 0.6], [0.55, 0.2]], line(0, -0.05, 0.55, -0.05)];
      case '≥': return [[[0, 1.0], [0.55, 0.6], [0, 0.2]], line(0, -0.05, 0.55, -0.05)];
      case '=': return [line(0, 0.35, 0.7, 0.35), line(0, 0.7, 0.7, 0.7)];
      case '≠': return [line(0, 0.3, 0.7, 0.3), line(0, 0.65, 0.7, 0.65), line(0.5, 0.95, 0.2, 0.0)];
      case '≈': return [[[0, 0.3], [0.2, 0.45], [0.45, 0.2], [0.7, 0.35]], [[0, 0.65], [0.2, 0.8], [0.45, 0.55], [0.7, 0.7]]];
      case '+': return [line(0, 0.5, 0.7, 0.5), line(0.35, 0.85, 0.35, 0.15)];
      case '-': return [line(0, 0.45, 0.6, 0.45)];
      case '±': return [line(0, 0.7, 0.7, 0.7), line(0.35, 1.05, 0.35, 0.35), line(0, 0.05, 0.7, 0.05)];
      case '×': return [line(0, 0.15, 0.6, 0.85), line(0, 0.85, 0.6, 0.15)];
      case '÷': return [line(0, 0.5, 0.7, 0.5), [[0.35, 0.9], [0.36, 0.92]], [[0.35, 0.1], [0.36, 0.12]]];
      case '·': return [[[0, 0.5], [0.02, 0.52]]];
      case '→': return [line(0, 0.5, 1.0, 0.5), [[0.75, 0.8], [1.0, 0.5], [0.75, 0.2]]];
      case '∞': return [ring(0.5, 0.5, 1, 40).map((_, i) => {
        const t = (i / 40) * 2 * Math.PI;
        return [0.5 + 0.5 * Math.sin(t), 0.5 + 0.3 * Math.sin(t) * Math.cos(t)];
      })];
      case '∫': return [[[0.5, 1.9], [0.38, 2.0], [0.28, 1.85], [0.25, 1.4], [0.2, 0.5], [0.15, -0.2], [0.05, -0.65], [-0.08, -0.55]]];
      case '∑': return [[[1.0, 1.5], [0.1, 1.5], [0.7, 0.5], [0.0, -0.45], [1.0, -0.45]]];
      case '∏': return [line(0, 1.5, 1.0, 1.5), line(0.15, 1.5, 0.12, -0.45), line(0.85, 1.5, 0.88, -0.45)];
      // arrows and relations
      case '\u21d2': return [line(0, 0.33, 0.9, 0.33), line(0, 0.67, 0.9, 0.67), [[0.6, 1.0], [1.0, 0.5], [0.6, 0.0]]];
      case '\u21d0': return [line(0.1, 0.33, 1.0, 0.33), line(0.1, 0.67, 1.0, 0.67), [[0.4, 1.0], [0, 0.5], [0.4, 0.0]]];
      case '\u21d4': return [line(0.1, 0.33, 1.3, 0.33), line(0.1, 0.67, 1.3, 0.67), [[0.4, 1.0], [0, 0.5], [0.4, 0.0]], [[0.9, 1.0], [1.4, 0.5], [0.9, 0.0]]];
      case '\u2190': return [line(0, 0.5, 1.0, 0.5), [[0.25, 0.8], [0, 0.5], [0.25, 0.2]]];
      case '\u2194': return [line(0, 0.5, 1.2, 0.5), [[0.25, 0.8], [0, 0.5], [0.25, 0.2]], [[0.95, 0.8], [1.2, 0.5], [0.95, 0.2]]];
      case '\u21a6': return [line(0, 0.15, 0, 0.85), line(0, 0.5, 1.0, 0.5), [[0.75, 0.8], [1.0, 0.5], [0.75, 0.2]]];
      case '\u2208': return [[[0.55, 0.95], [0.25, 0.95], [0.05, 0.7], [0.05, 0.3], [0.25, 0.05], [0.55, 0.05]], line(0.05, 0.5, 0.5, 0.5)];
      case '\u2209': return [[[0.55, 0.95], [0.25, 0.95], [0.05, 0.7], [0.05, 0.3], [0.25, 0.05], [0.55, 0.05]], line(0.05, 0.5, 0.5, 0.5), line(0.5, 1.0, 0.1, 0.0)];
      case '\u2282': return [[[0.55, 0.95], [0.25, 0.95], [0.05, 0.7], [0.05, 0.3], [0.25, 0.05], [0.55, 0.05]]];
      case '\u2286': return [[[0.55, 0.95], [0.25, 0.95], [0.05, 0.7], [0.05, 0.3], [0.25, 0.05], [0.55, 0.05]], line(0, -0.1, 0.55, -0.1)];
      case '\u222a': return [[[0, 0.95], [0, 0.35], [0.15, 0.08], [0.45, 0.08], [0.6, 0.35], [0.6, 0.95]]];
      case '\u2229': return [[[0, 0.05], [0, 0.65], [0.15, 0.92], [0.45, 0.92], [0.6, 0.65], [0.6, 0.05]]];
      case '\u2205': return [ring(0.3, 0.5, 0.3, 16), line(0.05, 0.0, 0.55, 1.0)];
      case '\u2200': return [[[0, 1.0], [0.3, 0.0], [0.6, 1.0]], line(0.12, 0.62, 0.48, 0.62)];
      case '\u2203': return [[[0, 1.0], [0.5, 1.0], [0.5, 0.0], [0, 0.0]], line(0.5, 0.5, 0.1, 0.5)];
      case '\u2234': return [dot(0.3, 0.9), dot(0.05, 0.2), dot(0.55, 0.2)];
      case '\u2235': return [dot(0.05, 0.9), dot(0.55, 0.9), dot(0.3, 0.2)];
      case '\u2026': return [dot(0.05, 0.05), dot(0.4, 0.05), dot(0.75, 0.05)];
      case '\u22ef': return [dot(0.05, 0.5), dot(0.4, 0.5), dot(0.75, 0.5)];
      case '\u2213': return [line(0, 1.0, 0.7, 1.0), line(0, 0.4, 0.7, 0.4), line(0.35, 0.75, 0.35, 0.05)];
      case '\u2218': return [ring(0.15, 0.5, 0.15, 10)];
      case '\u223c': return [wave(0, 0.7, 0.5, 0.12)];
      case '\u2261': return [line(0, 0.2, 0.7, 0.2), line(0, 0.5, 0.7, 0.5), line(0, 0.8, 0.7, 0.8)];
      case '\u22a5': return [line(0, 0.0, 0.7, 0.0), line(0.35, 0.0, 0.35, 1.0)];
      case '\u2225': return [line(0.1, 1.0, 0.1, 0.0), line(0.4, 1.0, 0.4, 0.0)];
      case '\u2220': return [[[0.65, 0.95], [0, 0], [0.75, 0]]];
      case '\u25b3': return [[[0, 0], [0.4, 0.95], [0.8, 0], [0, 0]]];
      case '\u00ac': return [[[0, 0.7], [0.6, 0.7], [0.6, 0.3]]];
      case '\u2227': return [[[0, 0], [0.3, 0.9], [0.6, 0]]];
      case '\u2228': return [[[0, 0.9], [0.3, 0], [0.6, 0.9]]];
      case '\u226a': return [[[0.45, 0.95], [0, 0.5], [0.45, 0.05]], [[0.9, 0.95], [0.45, 0.5], [0.9, 0.05]]];
      case '\u226b': return [[[0, 0.95], [0.45, 0.5], [0, 0.05]], [[0.45, 0.95], [0.9, 0.5], [0.45, 0.05]]];
      case '\u2207': return [[[0, 0.9], [0.3, 0], [0.6, 0.9], [0, 0.9]]];
      case '\u221d': return [[[0.6, 0.85], [0.3, 0.95], [0.05, 0.65], [0.05, 0.35], [0.3, 0.05], [0.6, 0.15]]];
      // marks that sit above the line
      case '°': return [ring(0.18, 1.5, 0.17, 14)];
      case '¯': case '‾': case 'ˉ': return [line(0.02, 1.75, 0.62, 1.75)];
      case '′': return [line(0.12, 1.8, 0.06, 1.4)];
      case '″': return [line(0.08, 1.8, 0.02, 1.4), line(0.26, 1.8, 0.2, 1.4)];
      case '´': return [[[0.05, 1.45], [0.25, 1.8]]];
      case '`': return [[[0.25, 1.45], [0.05, 1.8]]];
      case '¨': return [dot(0.05, 1.55), dot(0.3, 1.55)];
      case '^': return [[[0, 1.3], [0.2, 1.75], [0.4, 1.3]]];
      case '~': case '˜': return [wave(0, 0.7, 0.6, 0.1)];
      case '•': return [ring(0.1, 0.5, 0.09, 8)];
      // marks on the line
      case '_': return [line(0, -0.15, 0.7, -0.15)];
      case '\\': return [line(0, 1.7, 0.5, -0.2)];
      case '/': return [line(0.5, 1.7, 0, -0.2)];
      case '*': return [line(0.35, 0.95, 0.35, 1.65), line(0.05, 1.1, 0.65, 1.5), line(0.05, 1.5, 0.65, 1.1)];
      case '.': return [dot(0.1, 0.05)];
      case ',': return [[[0.1, 0.05], [0.12, -0.1], [0.08, -0.3]]];
      case ':': return [dot(0.1, 0.05), dot(0.1, 0.65)];
      case ';': return [[[0.1, 0.05], [0.12, -0.1], [0.08, -0.3]], dot(0.1, 0.65)];
      case '!': return [line(0.1, 1.8, 0.12, 0.5), dot(0.12, 0.05)];
      case "'": return [line(0.1, 1.8, 0.07, 1.4)];
      case '"': return [line(0.08, 1.8, 0.05, 1.4), line(0.26, 1.8, 0.23, 1.4)];
      case '?': return question();
      // the Spanish marks are the same marks turned upside down
      case '¿': case '¡': {
        const base = polys(c === '¿' ? '?' : '!');
        const cx = 0.25;
        const cy = 0.925;
        return base.map((poly) => poly.map(([x, y]) => [2 * cx - x, 2 * cy - y]));
      }
      default: return null;
    }
  }

  const has = (c) => polys(c) !== null;

  const api = { polys, has };
  root.HW = root.HW || {};
  root.HW.glyphs = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/math.js": function (module, exports, __req) {
/*
 * Math mode: lays out TeX-style input (x^2, x_1, \frac{a}{b}, \sqrt{x}, \lim_{x \to 0}, \int_0^1,
 * \sum_{i=1}^n, brackets that stretch to fit) using the writer's own letters and symbols.
 * A symbol the writer has not written yet is drawn as a plain hand-wobbled stand-in.
 *
 * Boxes are in engine units: x from 0, y up from the baseline, x-height = 1.
 */
(function (root) {
  'use strict';

  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;
  const Y = typeof require !== 'undefined' ? __req("src/synth.js") : root.HW.synth;
  const Gl = typeof require !== 'undefined' ? __req("src/glyphs.js") : root.HW.glyphs;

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

},
"src/mixed.js": function (module, exports, __req) {
/*
 * Words and math together: `The slope is $\frac{3}{4}$, so $y = 3x + 1$.`
 *
 * $...$ and \(...\) are math (the dialect of math.js); everything else is plain words, written exactly as text mode writes them.
 * \$ is a dollar sign. Each piece of math is laid out as one box (math.inline) and goes into the text as one unbreakable
 * word that sits on the baseline, slanted and sized like the words next to it: synth.layout does the flowing and wrapping
 * (opts.inline). Punctuation typed against a closing $ is part of the same word, so it never wraps away from the math.
 * Lines holding something tall (a fraction, an integral with limits) get extra room from synth.layout; other lines do not.
 */
(function (root) {
  'use strict';

  const Y = typeof require !== 'undefined' ? __req("src/synth.js") : root.HW.synth;
  const M = typeof require !== 'undefined' ? __req("src/math.js") : root.HW.math;

  const clip = (s) => (s.length > 40 ? s.slice(0, 40) + '...' : s);

  /**
   * Cut text into segments: [{t: 'text' | 'math', s}]. Throws an Error that says where, for a $ that is never closed
   * (nothing is guessed), a closing $ with nothing in it, or a line break inside math.
   */
  function split(text) {
    const src = String(text);
    const out = [];
    let buf = '';
    let i = 0;
    const flush = () => {
      if (buf) out.push({ t: 'text', s: buf });
      buf = '';
    };
    while (i < src.length) {
      const c = src[i];
      if (c === '\\' && src[i + 1] === '$') {
        buf += '$';
        i += 2;
      } else if (c === '$' || (c === '\\' && src[i + 1] === '(')) {
        const paren = c === '\\';
        const start = i;
        i += paren ? 2 : 1;
        let j = i;
        let end = -1;
        while (j < src.length) {
          if (src[j] === '\\' && j + 1 < src.length) {
            if (paren && src[j + 1] === ')') {
              end = j;
              break;
            }
            j += 2; // \$ and every other TeX command: the backslash goes with the next character
            continue;
          }
          if (!paren && src[j] === '$') {
            end = j;
            break;
          }
          j++;
        }
        if (end < 0) throw new Error(`Unclosed ${paren ? '\\(' : '$'} at character ${start + 1}, before "${clip(src.slice(start + (paren ? 2 : 1)))}". Math in mixed text is written $...$ or \\(...\\); write \\$ for a dollar sign.`);
        const body = src.slice(i, end);
        if (!body.trim()) throw new Error(`Empty math ${paren ? '\\(\\)' : '$$'} at character ${start + 1}. Put the TeX between single dollar signs ($x^2$); display math ($$...$$) is not supported; write \\$ for a dollar sign.`);
        if (/\n/.test(body.trim()) || /(^|[^\\])\\\\/.test(body)) throw new Error(`A line break inside math at character ${start + 1} ("${clip(body.trim())}"). Math in mixed text is one inline piece: end the math, start a new line in the text, and open the math again.`);
        flush();
        out.push({ t: 'math', s: body.trim() });
        i = end + (paren ? 2 : 1);
      } else {
        buf += c;
        i++;
      }
    }
    flush();
    return out;
  }

  /** The text with the math taken out (one space where each piece was), for the pre-flight check of the words. Throws as split does. */
  function plainText(text) {
    return split(text)
      .map((g) => (g.t === 'text' ? g.s : ' '))
      .join('');
  }

  /** Each piece of math has a stream of its own, from the layout's seed and the piece's number: editing one never changes another. */
  // take (redo): 0 is the plain piece; another number gives the piece a stream of its own and nothing else changes
  const segSeed = (seed, n, take) => {
    const s = (Math.imul((Number(seed) | 0) ^ 0x9e3779b9, 2654435761) + Math.imul(n + 1, 0x85ebca6b)) >>> 0;
    return take ? Math.imul(s ^ Math.imul(take, 0x27d4eb2f), 0x85ebca6b) >>> 0 : s;
  };

  /**
   * Same result shape as synth.layout, plus what math.layout reports: unknown (TeX commands that are not supported) and standIns.
   * `missing` holds the characters missing from the words and from the math. opts are synth.layout's.
   */
  function layout(style, text, opts) {
    const o = Object.assign({ messiness: 0.3, variation: 0.4, seed: 1 }, opts || {});
    // opts.redo (see synth.redoLayout): the same text laid out again with the chosen words or pieces of math redrawn and the rest kept
    if (o.redo && o.redo.length) return Y.redoLayout(style, o.redo, (patch) => layout(style, text, Object.assign({}, o, patch, { redo: null })));
    const segs = split(text);
    const boxes = [];
    const unknown = new Set();
    const standIns = new Set();
    const missing = new Set();
    let flow = '';
    for (const g of segs) {
      if (g.t === 'text') {
        flow += g.s;
        continue;
      }
      const n = boxes.length;
      const box = M.inline(style, g.s.replace(/\s+/g, ' '), { seed: segSeed(o.seed, n, o.retakeMath ? o.retakeMath[n] : 0), messiness: o.messiness, variation: o.variation, wordReuse: o.wordReuse, runSet: o.runs ? o.runs[n] : null });
      box.tex = g.s;
      for (const c of box.unknown) unknown.add(c);
      for (const c of box.standIns) standIns.add(c);
      for (const c of box.missing) missing.add(c);
      boxes.push(box);
      flow += Y.MARK_OPEN + n + Y.MARK_CLOSE;
    }
    const lay = Y.layout(style, flow, Object.assign({}, o, { inline: boxes }));
    for (const c of lay.missing) missing.add(c);
    lay.missing = Array.from(missing);
    lay.unknown = Array.from(unknown);
    lay.standIns = Array.from(standIns);
    lay.substituted = Array.from(new Set([...(lay.substituted || []), ...standIns])); // what the tools list as drawn rather than written
    lay.math = boxes.length;
    lay.mathTex = boxes.map((b) => b.tex); // what each piece of math says, and the examples it was written with (redo)
    lay.mathIds = boxes.map((b) => b.ids);
    lay.runBoxes = boxes.map((b) => b.runs); // the written runs of each piece of math (redo of one number inside a piece)
    return lay;
  }

  const api = { layout, split, plainText };
  root.HW = root.HW || {};
  root.HW.mixed = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"mcp/raster.js": function (module, exports, __req) {
'use strict';
/*
 * Draws the ink (SVG path data from render.js: M, L, Z and the small round arcs of the pen's dots) into a PNG, so an
 * AI that calls the tools can look at what was written. Filled with the nonzero rule, like the canvas and the PDF.
 * No dependencies: Node's zlib writes the PNG.
 */
const zlib = require('zlib');

/** Path data -> list of closed polygons [[x, y], ...]. */
function polygons(d) {
  const out = [];
  let cur = null;
  let x = 0;
  let y = 0;
  const re = /([MLZa])([^MLZa]*)/g;
  let m;
  while ((m = re.exec(d))) {
    const n = (m[2].match(/-?\d*\.?\d+(?:e-?\d+)?/gi) || []).map(Number);
    if (m[1] === 'M') {
      cur = [[(x = n[0]), (y = n[1])]];
      out.push(cur);
    } else if (m[1] === 'L' && cur) {
      for (let i = 0; i + 1 < n.length; i += 2) cur.push([(x = n[i]), (y = n[i + 1])]);
    } else if (m[1] === 'a' && cur) {
      // a half circle from here to (x + dx, y), as render.js writes the dots: rx ry rot large sweep dx dy
      const r = n[0];
      const dx = n[5];
      const sweep = n[4] ? 1 : -1;
      const cx = x + dx / 2;
      const a0 = Math.atan2(0, -dx);
      for (let k = 1; k <= 12; k++) {
        const t = a0 + sweep * (Math.PI * k) / 12;
        cur.push([cx + r * Math.cos(t), y + r * Math.sin(t)]);
      }
      x += dx;
    }
  }
  return out;
}

/**
 * Fill polygons (already in pixels) into a width x height grey-coverage buffer, 0..1, 4 sub-scanlines per pixel and
 * exact horizontal coverage.
 */
function coverage(polys, width, height) {
  const cov = new Float32Array(width * height);
  const SUB = 4;
  const edges = [];
  for (const p of polys) {
    for (let i = 0; i < p.length; i++) {
      const a = p[i];
      const b = p[(i + 1) % p.length];
      if (a[1] !== b[1]) edges.push(a[1] < b[1] ? [a[0], a[1], b[0], b[1], 1] : [b[0], b[1], a[0], a[1], -1]);
    }
  }
  const byRow = Array.from({ length: height * SUB }, () => []);
  for (const e of edges) {
    const lo = Math.max(0, Math.ceil(e[1] * SUB - 0.5));
    const hi = Math.min(height * SUB - 1, Math.ceil(e[3] * SUB - 0.5) - 1);
    for (let s = lo; s <= hi; s++) {
      const yy = (s + 0.5) / SUB;
      byRow[s].push([e[0] + ((yy - e[1]) / (e[3] - e[1])) * (e[2] - e[0]), e[4]]);
    }
  }
  for (let s = 0; s < height * SUB; s++) {
    const xs = byRow[s].sort((p, q) => p[0] - q[0]);
    const row = Math.floor(s / SUB) * width;
    let wind = 0;
    for (let i = 0; i < xs.length - 1; i++) {
      wind += xs[i][1];
      if (!wind) continue;
      const x0 = Math.max(0, xs[i][0]);
      const x1 = Math.min(width, xs[i + 1][0]);
      if (x1 <= x0) continue;
      for (let px = Math.floor(x0); px < Math.ceil(x1); px++) cov[row + px] += (Math.min(x1, px + 1) - Math.max(x0, px)) / SUB;
    }
  }
  return cov;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * Ink path data (layout pixels) as a PNG on white. scale: output pixels per layout pixel. rgb: [0..255 x3].
 * Returns {png: Buffer, width, height}.
 */
function renderPng(pathData, layoutWidth, layoutHeight, scale, rgb) {
  const width = Math.max(1, Math.min(4000, Math.ceil(layoutWidth * scale)));
  const height = Math.max(1, Math.min(4000, Math.ceil(layoutHeight * scale)));
  const polys = polygons(pathData).map((p) => p.map(([x, y]) => [x * scale, y * scale]));
  const cov = coverage(polys, width, height);
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const o = y * (1 + width * 3);
    raw[o] = 0;
    for (let x = 0; x < width; x++) {
      const a = Math.min(1, cov[y * width + x]);
      for (let c = 0; c < 3; c++) raw[o + 1 + x * 3 + c] = Math.round(255 + (rgb[c] - 255) * a);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bit depth
  head[9] = 2; // RGB
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return { png, width, height };
}

module.exports = { renderPng, polygons, coverage };

},
"mcp/sealed.js": function (module, exports, __req) {
'use strict';
/*
 * The handwriting samples, locked with a password so the file can sit on a public site. Gzip, then AES-256-GCM with a key
 * from PBKDF2 (the same recipe as the protected page, scripts/build-protected.js). The file is JSON with "kind" first, so
 * isSealed can tell it from a plain samples file without parsing all of it.
 *
 * The password is the only protection: anyone can download the file and try passwords offline, so use a long one.
 */
const crypto = require('crypto');
const zlib = require('zlib');

const ITERATIONS = 600000;
const MIN_LENGTH = 12;

const keyFor = (password, salt, iter) => crypto.pbkdf2Sync(Buffer.from(String(password).normalize('NFKC'), 'utf8'), salt, iter, 32, 'sha256');

function seal(plain, password, opts) {
  if (!password) throw new Error('A password is needed to seal the handwriting.');
  if (String(password).length < MIN_LENGTH && !(opts && opts.allowShort)) throw new Error(`The password is under ${MIN_LENGTH} characters. The sealed file is public, so a short one can be cracked offline.`);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(password, salt, ITERATIONS), iv);
  const ct = Buffer.concat([cipher.update(zlib.gzipSync(plain)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ kind: 'handwriting-samples', v: 1, iter: ITERATIONS, salt: salt.toString('base64'), iv: iv.toString('base64'), data: ct.toString('base64') });
}

function isSealed(buf) {
  return /^\s*\{\s*"kind"\s*:\s*"handwriting-samples"/.test(Buffer.from(buf).subarray(0, 120).toString('utf8'));
}

function unseal(buf, password) {
  if (!password) throw new Error('The handwriting file is locked. Give the password with --password or the HANDWRITING_PASSWORD environment variable.');
  const o = JSON.parse(Buffer.from(buf).toString('utf8'));
  const data = Buffer.from(o.data, 'base64');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', keyFor(password, Buffer.from(o.salt, 'base64'), o.iter), Buffer.from(o.iv, 'base64'));
    d.setAuthTag(data.subarray(data.length - 16));
    return zlib.gunzipSync(Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]));
  } catch {
    throw new Error('Wrong password for the handwriting file, or the file is damaged.');
  }
}

module.exports = { seal, unseal, isSealed, MIN_LENGTH };

},
"src/notability.js": function (module, exports, __req) {
/*
 * Writing a Notability note (.note) whose handwriting is real pen strokes, so it can be selected, moved and erased in
 * Notability like anything drawn there, instead of being a flat picture on a PDF.
 *
 * How a note is built is not documented by Notability. This follows what jvns/svg2notability worked out (the note is a
 * zip of NSKeyedArchiver property lists, and the strokes are packed into a handful of byte arrays) and what a real note
 * looks like inside. Nothing here has been checked against a current Notability: if a note does not open, or the strokes
 * come out the wrong size or upside down, the numbers to adjust are the options of noteFromLayout.
 *
 * Plain JavaScript with no dependencies, for the page and for Node.
 */
(function (root) {
  'use strict';

  // ---- numbers ---------------------------------------------------------------------------------

  // In Node the pictures can be compressed; in a page they are stored (they are small, and there is no zlib there)
  const zlib = (() => {
    try {
      return typeof require !== 'undefined' ? require('zlib') : null;
    } catch {
      return null;
    }
  })();

  const PAGE_W = 537.5999755859375; // width of a page in Notability's own units on an iPad (pageWidthInDocumentCoordsKey)
  const PAGE_H = 705.6; // the page shape of the thumbnails Notability writes (48 x 63)
  // Found by opening a calibration note on an iPad: strokes are placed with y going DOWN from the top of the page, and x = 0
  // is 12.8 units in from the page's left edge (the page has a 12.8 margin each side), so the drawable width is 512.
  const INNER_W = 512;
  const COCOA_EPOCH = 978307200; // seconds from 1970 to 2001, which is where Apple's dates start

  // ---- binary property lists ---------------------------------------------------------------------

  class UID {
    constructor(value) {
      this.value = value;
    }
  }
  /** A number that must be written as a real (1.0), not an integer (1). */
  class Real {
    constructor(value) {
      this.value = value;
    }
  }

  const be = (n, bytes) => {
    const out = new Uint8Array(bytes);
    let v = BigInt(n);
    for (let i = bytes - 1; i >= 0; i--) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  };
  const concat = (parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  function encodeInt(n) {
    if (n < 0) return concat([Uint8Array.of(0x13), be(BigInt.asUintN(64, BigInt(n)), 8)]);
    if (n < 256) return Uint8Array.of(0x10, n);
    if (n < 65536) return concat([Uint8Array.of(0x11), be(n, 2)]);
    if (n < 4294967296) return concat([Uint8Array.of(0x12), be(n, 4)]);
    return concat([Uint8Array.of(0x13), be(n, 8)]);
  }
  /** The marker byte for a type with a length, with the length after it when it does not fit in the low four bits. */
  function marker(type, n) {
    return n < 15 ? Uint8Array.of((type << 4) | n) : concat([Uint8Array.of((type << 4) | 0xf), encodeInt(n)]);
  }

  function bplistWrite(top) {
    const objs = []; // {kind, ...}; index 0 is the top object
    function add(v) {
      const idx = objs.length;
      objs.push(null);
      if (v instanceof UID) objs[idx] = { kind: 'uid', v: v.value };
      else if (v instanceof Real) objs[idx] = { kind: 'real', v: v.value };
      else if (v instanceof Uint8Array) objs[idx] = { kind: 'data', v };
      else if (Array.isArray(v)) {
        const refs = [];
        objs[idx] = { kind: 'array', refs };
        for (const x of v) refs.push(add(x));
      } else if (typeof v === 'string') objs[idx] = { kind: 'str', v };
      else if (typeof v === 'boolean') objs[idx] = { kind: 'bool', v };
      else if (typeof v === 'number') objs[idx] = Number.isInteger(v) ? { kind: 'int', v } : { kind: 'real', v };
      else if (v && typeof v === 'object') {
        const keys = Object.keys(v);
        const krefs = [];
        const vrefs = [];
        objs[idx] = { kind: 'dict', krefs, vrefs };
        for (const k of keys) krefs.push(add(k));
        for (const k of keys) vrefs.push(add(v[k]));
      } else throw new Error('cannot write ' + typeof v + ' into a property list');
      return idx;
    }
    add(top);
    const refSize = objs.length < 256 ? 1 : objs.length < 65536 ? 2 : 4;
    const ref = (i) => be(i, refSize);
    const header = new TextEncoder().encode('bplist00');
    const parts = [header];
    const offsets = [];
    let at = header.length;
    for (const o of objs) {
      offsets.push(at);
      let b;
      if (o.kind === 'bool') b = Uint8Array.of(o.v ? 0x09 : 0x08);
      else if (o.kind === 'int') b = encodeInt(o.v);
      else if (o.kind === 'real') {
        const dv = new DataView(new ArrayBuffer(9));
        dv.setUint8(0, 0x23);
        dv.setFloat64(1, o.v, false);
        b = new Uint8Array(dv.buffer);
      } else if (o.kind === 'data') b = concat([marker(4, o.v.length), o.v]);
      else if (o.kind === 'str') {
        if (/^[\x00-\x7f]*$/.test(o.v)) b = concat([marker(5, o.v.length), new TextEncoder().encode(o.v)]);
        else {
          const u = new Uint8Array(o.v.length * 2);
          for (let i = 0; i < o.v.length; i++) {
            u[2 * i] = o.v.charCodeAt(i) >> 8;
            u[2 * i + 1] = o.v.charCodeAt(i) & 255;
          }
          b = concat([marker(6, o.v.length), u]);
        }
      } else if (o.kind === 'uid') {
        const n = o.v < 256 ? 1 : o.v < 65536 ? 2 : 4;
        b = concat([Uint8Array.of(0x80 | (n - 1)), be(o.v, n)]);
      } else if (o.kind === 'array') b = concat([marker(0xa, o.refs.length), ...o.refs.map(ref)]);
      else b = concat([marker(0xd, o.krefs.length), ...o.krefs.map(ref), ...o.vrefs.map(ref)]);
      parts.push(b);
      at += b.length;
    }
    const offSize = at < 256 ? 1 : at < 65536 ? 2 : at < 4294967296 ? 4 : 8;
    for (const off of offsets) parts.push(be(off, offSize));
    const trailer = new Uint8Array(32);
    trailer[6] = offSize;
    trailer[7] = refSize;
    trailer.set(be(objs.length, 8), 8);
    trailer.set(be(0, 8), 16);
    trailer.set(be(at, 8), 24);
    parts.push(trailer);
    return concat(parts);
  }

  /** Reads a binary property list back (for tests and for looking inside a note). UIDs come back as UID, data as Uint8Array. */
  function bplistRead(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (new TextDecoder().decode(bytes.subarray(0, 8)) !== 'bplist00') throw new Error('not a binary property list');
    const t = bytes.length - 32;
    const offSize = bytes[t + 6];
    const refSize = bytes[t + 7];
    const count = Number(dv.getBigUint64(t + 8));
    const topIdx = Number(dv.getBigUint64(t + 16));
    const tableAt = Number(dv.getBigUint64(t + 24));
    const uint = (at, n) => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + bytes[at + i];
      return v;
    };
    const offsetOf = (i) => uint(tableAt + i * offSize, offSize);
    function lengthAt(p, low) {
      if (low < 15) return { n: low, next: p + 1 };
      const sizeBytes = 1 << (bytes[p + 1] & 0xf);
      return { n: uint(p + 2, sizeBytes), next: p + 2 + sizeBytes };
    }
    const cache = new Map();
    function read(i) {
      if (cache.has(i)) return cache.get(i);
      const p = offsetOf(i);
      const hi = bytes[p] >> 4;
      const lo = bytes[p] & 0xf;
      let v;
      if (bytes[p] === 0x08) v = false;
      else if (bytes[p] === 0x09) v = true;
      else if (bytes[p] === 0x00) v = null;
      else if (hi === 0x1) v = lo === 3 ? Number(dv.getBigInt64(p + 1)) : uint(p + 1, 1 << lo);
      else if (hi === 0x2) v = lo === 2 ? dv.getFloat32(p + 1) : dv.getFloat64(p + 1);
      else if (hi === 0x3) v = { date: dv.getFloat64(p + 1) };
      else if (hi === 0x4) {
        const { n, next } = lengthAt(p, lo);
        v = bytes.slice(next, next + n);
      } else if (hi === 0x5) {
        const { n, next } = lengthAt(p, lo);
        v = new TextDecoder().decode(bytes.subarray(next, next + n));
      } else if (hi === 0x6) {
        const { n, next } = lengthAt(p, lo);
        v = '';
        for (let k = 0; k < n; k++) v += String.fromCharCode((bytes[next + 2 * k] << 8) | bytes[next + 2 * k + 1]);
      } else if (hi === 0x8) v = new UID(uint(p + 1, lo + 1));
      else if (hi === 0xa) {
        const { n, next } = lengthAt(p, lo);
        v = [];
        for (let k = 0; k < n; k++) v.push(read(uint(next + k * refSize, refSize)));
      } else if (hi === 0xd) {
        const { n, next } = lengthAt(p, lo);
        v = {};
        for (let k = 0; k < n; k++) v[read(uint(next + k * refSize, refSize))] = read(uint(next + (n + k) * refSize, refSize));
      } else throw new Error('unknown property list type 0x' + bytes[p].toString(16));
      cache.set(i, v);
      return v;
    }
    if (count < 1) throw new Error('empty property list');
    return read(topIdx);
  }

  // ---- zip and png ---------------------------------------------------------------------------------

  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf, start) {
    let c = start === undefined ? 0xffffffff : start;
    for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
    return start === undefined ? (c ^ 0xffffffff) >>> 0 : c;
  }

  /** entries: [{name, data}] (a name ending in "/" is a folder). Stored, not compressed: notes are small. */
  function makeZip(entries, when) {
    const d = when || new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
      const name = enc.encode(e.name);
      const data = e.data || new Uint8Array(0);
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true);
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      parts.push(new Uint8Array(local.buffer), name, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(12, time, true);
      c.setUint16(14, date, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true);
      c.setUint32(24, data.length, true);
      c.setUint16(28, name.length, true);
      c.setUint32(38, e.name.endsWith('/') ? 0x10 : 0, true); // folder flag
      c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const cd = concat(central);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, cd.length, true);
    end.setUint32(16, offset, true);
    return concat([...parts, cd, new Uint8Array(end.buffer)]);
  }

  function adler32(buf) {
    let a = 1;
    let b = 0;
    for (let i = 0; i < buf.length; i++) {
      a = (a + buf[i]) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  }
  function pngChunk(type, data) {
    const t = new TextEncoder().encode(type);
    const body = concat([t, data]);
    return concat([be(data.length, 4), body, be(crc32(body), 4)]);
  }
  /** An RGB PNG from rgb (width*height*3 bytes). The picture data is stored, not compressed: these are thumbnails. */
  function encodePng(width, height, rgb) {
    const raw = new Uint8Array(height * (1 + width * 3));
    for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (1 + width * 3) + 1);
    const ihdr = concat([be(width, 4), be(height, 4), Uint8Array.of(8, 2, 0, 0, 0)]);
    const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    if (zlib) return concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', new Uint8Array(zlib.deflateSync(raw, { level: 9 }))), pngChunk('IEND', new Uint8Array(0))]);
    const blocks = [Uint8Array.of(0x78, 0x01)];
    for (let at = 0; at < raw.length; at += 65535) {
      const chunk = raw.subarray(at, Math.min(raw.length, at + 65535));
      const last = at + 65535 >= raw.length ? 1 : 0;
      blocks.push(Uint8Array.of(last, chunk.length & 255, chunk.length >> 8, ~chunk.length & 255, (~chunk.length >> 8) & 255), chunk);
    }
    blocks.push(be(adler32(raw), 4));
    return concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', concat(blocks)), pngChunk('IEND', new Uint8Array(0))]);
  }

  /** A small picture of the note for the thumbnails: the strokes as thin lines on white. */
  function thumbnail(curves, width, height) {
    const rgb = new Uint8Array(width * height * 3).fill(255);
    const sx = width / PAGE_W;
    const sy = height / PAGE_H;
    const dot = (x, y, c) => {
      if (x < 0 || y < 0 || x >= width || y >= height) return;
      for (let k = 0; k < 3; k++) rgb[(y * width + x) * 3 + k] = c[k];
    };
    for (const cv of curves) {
      let prev = null;
      for (const [x, y] of cv.pts) {
        const px = Math.round((x + 12.8) * sx);
        const py = Math.round(y * sy); // y goes down in a note, as in a picture
        if (prev) {
          const n = Math.max(Math.abs(px - prev[0]), Math.abs(py - prev[1]), 1);
          for (let k = 0; k <= n; k++) dot(Math.round(prev[0] + ((px - prev[0]) * k) / n), Math.round(prev[1] + ((py - prev[1]) * k) / n), cv.color);
        } else dot(px, py, cv.color);
        prev = [px, py];
      }
    }
    return encodePng(width, height, rgb);
  }

  // ---- the strokes ------------------------------------------------------------------------------------

  const f32 = (values) => {
    const out = new Uint8Array(values.length * 4);
    const dv = new DataView(out.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    return out;
  };
  const i32 = (values) => {
    const out = new Uint8Array(values.length * 4);
    const dv = new DataView(out.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, v, true));
    return out;
  };
  const hexToRgb = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    const n = m ? parseInt(m[1], 16) : 0x1749b3;
    return [n >> 16, (n >> 8) & 255, n & 255];
  };

  /**
   * A stroke is a chain of cubic Bezier segments: points 0 and 3, 3 and 6, and so on are the ends of a segment and the two points
   * between are its control points, so a stroke has 3k + 1 points. A stroke with any other number of points is not drawn at all
   * (found by opening notes on an iPad), and the width fractions are one per end point (k + 1 of them).
   *
   * This turns the points a stroke passes through into such a chain: a smooth curve through every one of them (a Catmull-Rom
   * spline written as Beziers). Two points give a straight line, and one point, a dot.
   */
  function toChain(anchors) {
    let a = anchors;
    if (a.length === 1) a = [[a[0][0] - 0.01, a[0][1]], [a[0][0] + 0.01, a[0][1]]];
    if (a.length === 2 && a[0][0] === a[1][0] && a[0][1] === a[1][1]) a = [[a[0][0] - 0.01, a[0][1]], [a[0][0] + 0.01, a[0][1]]];
    const m = a.length;
    const at = (i) => {
      if (i < 0) return [2 * a[0][0] - a[1][0], 2 * a[0][1] - a[1][1]]; // past the ends, carry on in the same direction
      if (i >= m) return [2 * a[m - 1][0] - a[m - 2][0], 2 * a[m - 1][1] - a[m - 2][1]];
      return a[i];
    };
    const out = [a[0]];
    for (let i = 0; i < m - 1; i++) {
      const p0 = at(i - 1);
      const p1 = a[i];
      const p2 = a[i + 1];
      const p3 = at(i + 2);
      out.push([p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6], [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6], p2);
    }
    return out;
  }

  /** Drop points closer than `spacing` to the last one kept (the first and last always stay): a stroke of thousands of points becomes a few hundred. */
  function thin(pts, spacing) {
    if (pts.length < 3 || !(spacing > 0)) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const l = out[out.length - 1];
      if (Math.hypot(pts[i][0] - l[0], pts[i][1] - l[1]) >= spacing) out.push(pts[i]);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /**
   * The byte arrays a note keeps its strokes in. curves: [{pts: [[x, y], ...] (3k + 1 of them, see toChain), width, color: [r, g, b]}], already in the
   * note's own units. Little-endian, as written on an iPad.
   */
  function packCurves(curves) {
    const counts = curves.map((c) => c.pts.length);
    counts.forEach((n) => {
      if (n % 3 !== 1 || n < 4) throw new Error('A stroke must have 3k + 1 points (see toChain), not ' + n);
    });
    const fracCounts = counts.map((n) => (n - 1) / 3 + 1); // one width fraction (1.0 = the pen's width) for each end point of a segment
    const colors = new Uint8Array(curves.length * 4);
    curves.forEach((c, i) => colors.set([c.color[0], c.color[1], c.color[2], 255], i * 4));
    return {
      curvespoints: f32(curves.flatMap((c) => c.pts.flat())),
      curveswidth: f32(curves.map((c) => c.width)),
      curvesnumpoints: i32(counts),
      curvescolors: colors,
      curvesfractionalwidths: f32(curves.flatMap((c, i) => (c.fractions && c.fractions.length === fracCounts[i] ? c.fractions : new Array(fracCounts[i]).fill(1)))),
      eventTokens: new Uint8Array(curves.length * 4).fill(255),
      numcurves: curves.length,
      numpoints: counts.reduce((a, b) => a + b, 0),
      numfractionalwidths: fracCounts.reduce((a, b) => a + b, 0),
    };
  }

  // ---- the note ---------------------------------------------------------------------------------------------

  const safeName = (s) => String(s || 'Handwriting').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 60) || 'Handwriting';

  // ---- a PDF behind the pages ---------------------------------------------------------------------------------
  //
  // From the notes of people who read Notability files (lh/notability-to-pdf, which checked them against thousands of notes):
  // the PDF sits in the note's PDFs/ folder; Session.plist lists it in `pdfFiles` (objects with pdfFileName, version 2) and has
  // one entry per page in `pageLayoutArray` (which PDF, which page of it). A note is one long canvas PAGE_W wide, y down, and
  // the pages are stacked on it top to bottom, each scaled to the canvas width. Not checked here by opening one in Notability:
  // the class name of the PDF object, and the exact left/top offsets (PDF_X0, PDF_Y0), which the calibration note is for.
  const PDF_X0 = -12.8; // where the PDF's left edge is, in stroke x (a blank page's edge is 12.8 left of x = 0 too)
  const PDF_Y0 = 0; // and its top edge, relative to the top of its page's band
  const PDF_PAGE_GAP = 0.9; // points between one page and the next: page 2's PDF sat 0.9 pt lower than its stacked position (zoomed screenshot on an iPad, 21 px per point)
  const PDF_SHIFT_X = -1.5; // points: measured with the colour ladder note on an iPad, pen lines came out 1.5 pt right of the PDF (up and down was exact)

  /**
   * Where each PDF page is on the canvas. pages: [{w, h}] in points. Returns [{top, height, scale, xoff}]: the page's band starts
   * `top` units down the canvas and is `height` units tall, one note unit is `scale` points, and the page starts `xoff` points
   * in from the left. Measured on an iPad with a letter page followed by an A4 one: every page has the same scale (the
   * widest page fills the canvas width) and a narrower page is centred, rather than each being stretched to the width.
   */
  function pdfBands(pages) {
    const widest = Math.max(...pages.map((p) => p.w));
    const scale = widest / PAGE_W;
    let top = 0;
    return pages.map((p) => {
      const band = { top, height: p.h / scale, scale, xoff: (widest - p.w) / 2 };
      top += band.height + PDF_PAGE_GAP / scale;
      return band;
    });
  }

  /** A point on page `page` (0-based), in points from the page's top left corner, as a point of the canvas. */
  function pdfPoint(bands, page, x, y) {
    const b = bands[page];
    return [(x + b.xoff + PDF_SHIFT_X) / b.scale + PDF_X0, b.top + PDF_Y0 + y / b.scale];
  }

  /** The objects Session.plist needs to show a PDF, to go after the 45 a blank note has; first is at index `at`. */
  function pdfObjects(pdf, at) {
    const U = (n) => new UID(n);
    const o = [
      { $classname: 'PDFFile', $classes: ['PDFFile', 'NSObject'] }, // at
      pdf.fileName, // at + 1
      { pdfFileName: U(at + 1), highlights: U(3), pageNumbers: U(0), version: 2, type: 0, contentBoxVersion: 1, $class: U(at) }, // at + 2
      { 'NS.object.0': U(at + 2), $class: U(4) }, // at + 3: pdfFiles
      'kPageLayoutPDFFileKey', // at + 4
      'kPageLayoutPDFPageNumberKey', // at + 5
      'kPageLayoutPDFIsOriginalPageKey', // at + 6
      true, // at + 7
    ];
    const entries = [];
    for (let i = 0; i < pdf.pageCount; i++) {
      o.push(i + 1); // the page number, 1-based
      const num = at + o.length - 1;
      o.push({ 'NS.key.0': U(at + 4), 'NS.object.0': U(at + 2), 'NS.key.1': U(at + 5), 'NS.object.1': U(num), 'NS.key.2': U(at + 6), 'NS.object.2': U(at + 7), $class: U(24) });
      entries.push(at + o.length - 1);
    }
    const layout = { $class: U(6) };
    entries.forEach((e, i) => (layout['NS.object.' + i] = U(e)));
    o.push(layout);
    return { objects: o, files: at + 3, layout: at + o.length - 1 };
  }

  /** Session.plist: the same 45 objects, in the same order, as a note written by Notability, with the strokes put in. */
  function sessionPlist(name, packed, when, pdf) {
    const U = (n) => new UID(n);
    const cocoa = (when.getTime() / 1000 - COCOA_EPOCH);
    const extra = pdf ? pdfObjects(pdf, 45) : { objects: [], files: 3, layout: 3 };
    const objects = [
      '$null',
      { subject: U(40), NBNoteTakingSessionBundleVersionNumberKey: U(41), contentPlaybackEventManager: U(42), paperLineStyle: 0, NBNoteTakingSessionMinorVersionNumberKey: 3, packagePath: U(37), tags: U(36), sessionFormatVersion: 4, $class: U(44), paperIndex: 12, richText: U(2), isReadOnly: false, creationDate: U(38), name: U(37) },
      { formatVersion: 4, pageLayoutArray: U(extra.layout), attributedString: U(29), 'Handwriting Overlay': U(7), NBAttributedBackingString: U(17), $class: U(35), reflowState: U(14), didBecomeReflowable: true, pdfFiles: U(extra.files), mediaObjects: U(3), 'Handwriting Objects': U(5), recordingTimestampString: U(32) },
      { $class: U(4) },
      { $classname: 'NSArray', $classes: ['NSArray', 'NSObject'] },
      { $class: U(6) },
      { $classname: 'NSMutableArray', $classes: ['NSMutableArray', 'NSArray', 'NSObject'] },
      { SpatialHash: U(8), $class: U(13) },
      { eventTokens: packed.eventTokens, curvesnumpoints: packed.curvesnumpoints, numfractionalwidths: U(9), curveswidth: packed.curveswidth, curvesfractionalwidths: packed.curvesfractionalwidths, $class: U(12), curvescolors: packed.curvescolors, curvespoints: packed.curvespoints, numpoints: U(11), numcurves: U(10) },
      packed.numfractionalwidths,
      packed.numcurves,
      packed.numpoints,
      { $classname: 'InkedSpatialHash', $classes: ['InkedSpatialHash', 'NSObject'] },
      { $classname: 'HandwritingObject', $classes: ['HandwritingObject', 'NSObject'] },
      { pageWidthInDocumentCoordsKey: new Real(PAGE_W), nativeLayoutDeviceStringKey: U(15), $class: U(16) },
      'iPad',
      { $classname: 'NBReflowStateLocked', $classes: ['NBReflowStateLocked', 'NBReflowState', 'NSObject'] },
      { $class: U(28), NBAttributedBackingStringCodingKey: U(18), NBAttributedLayoutStringCodingKey: U(25) },
      { 'NS.key.1': U(22), 'NS.object.1': U(23), 'NS.key.0': U(19), 'NS.object.0': U(20), $class: U(24) },
      'stringKey',
      { $class: U(21), 'NS.bytes': new Uint8Array(0) },
      { $classname: 'NSMutableString', $classes: ['NSMutableString', 'NSString', 'NSObject'] },
      'subRangesKey',
      { $class: U(6) },
      { $classname: 'NSMutableDictionary', $classes: ['NSMutableDictionary', 'NSDictionary', 'NSObject'] },
      { 'NS.key.1': U(22), 'NS.object.1': U(27), 'NS.key.0': U(19), 'NS.object.0': U(26), $class: U(24) },
      { $class: U(21), 'NS.bytes': new Uint8Array(0) },
      { $class: U(6) },
      { $classname: 'NBAttributedString', $classes: ['NBAttributedString', 'NSObject'] },
      { 'NS.key.1': U(22), 'NS.object.1': U(31), 'NS.key.0': U(19), 'NS.object.0': U(30), $class: U(24) },
      '',
      { $class: U(6) },
      { 'NS.key.1': U(22), 'NS.object.1': U(34), 'NS.key.0': U(19), 'NS.object.0': U(33), $class: U(24) },
      { $class: U(21), 'NS.bytes': new Uint8Array(0) },
      { $class: U(6) },
      { $classname: 'FormattedString', $classes: ['FormattedString', 'NSObject'] },
      '',
      name,
      { 'NS.time': new Real(cocoa), $class: U(39) },
      { $classname: 'NSDate', $classes: ['NSDate', 'NSObject'] },
      'unsortedNotesKey',
      '7.2.5',
      { $class: U(43), NBCPTimeManagerSOATimestampsKey: new Uint8Array(0), NBCPTimeManagerSOANumEventsKey: 0, NBCPTimeManagerSOARecordingIDsKey: new Uint8Array(0), NBCPTimeManagerSOADurationsKey: new Uint8Array(0), NBCPTimeManagerSOAEventIDsKey: new Uint8Array(0) },
      { $classname: 'NBCPEventManager', $classes: ['NBCPEventManager', 'NSObject'] },
      { $classname: 'NoteTakingSession', $classes: ['NoteTakingSession', 'NSObject'] },
    ].concat(extra.objects);
    return bplistWrite({ $version: 100000, $objects: objects, $archiver: 'GLKeyedArchiver', $top: { $0: U(1) } });
  }

  function metadataPlist(name, when) {
    const U = (n) => new UID(n);
    const cocoa = new Real(when.getTime() / 1000 - COCOA_EPOCH);
    return bplistWrite({
      $version: 100000,
      $objects: [
        '$null',
        { notePackagePath: U(6), exportedSinceLastSave: false, documentVersion: 1, noteCreationDateKey: U(2), $class: U(8), noteSubject: U(7), noteHasRecordingKey: false, noteSizeKey: 0, noteName: U(6), noteTags: U(5), noteModifiedDateKey: U(4) },
        { 'NS.time': cocoa, $class: U(3) },
        { $classname: 'NSDate', $classes: ['NSDate', 'NSObject'] },
        { 'NS.time': cocoa, $class: U(3) },
        '',
        name,
        'unsortedNotesKey',
        { $classname: 'SessionInfo', $classes: ['SessionInfo', 'NSObject'] },
      ],
      $archiver: 'NSKeyedArchiver',
      $top: { root: U(1) },
    });
  }

  /** The thumbnail files are a UIImage archived into a property list around a PNG. */
  function imagePlist(png, scale) {
    const U = (n) => new UID(n);
    return bplistWrite({
      $version: 100000,
      $objects: [
        '$null',
        { UIImageIsFlippedInRightToLeft: false, UIRenderingMode: 0, $class: U(5), UIScale: new Real(scale), UIKitDidEncode: true, UIHasPattern: false, UIImageOrientation: 0, UIImageTraitCollection: U(3), UIImageData: U(2) },
        png,
        { 'UITraitCollectionBuiltinTrait-_UITraitNameDisplayScale': new Real(scale), $class: U(4) },
        { $classname: 'UITraitCollection', $classes: ['UITraitCollection', 'NSObject'] },
        { $classname: 'UIImage', $classes: ['UIImage', 'NSObject'] },
      ],
      $archiver: 'NSKeyedArchiver',
      $top: { root: U(1) },
    });
  }

  const LIBRARY_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>application version</key>
\t<string>3392</string>
\t<key>library-format-version</key>
\t<string>1.0</string>
\t<key>recordings</key>
\t<dict/>
</dict>
</plist>
`;

  /**
   * A .note file (a Uint8Array) from curves in the note's units (see packCurves).
   * opts: {name, when (a Date), pdf: {bytes (Uint8Array), pages: [{w, h}] in points}}. With a pdf, the note has that PDF's pages as
   * its pages (curves are then in canvas units, see pdfBands) instead of blank paper.
   */
  function buildNote(curves, opts) {
    const o = opts || {};
    const name = safeName(o.name);
    const when = o.when || new Date();
    if (!curves.length) throw new Error('There is nothing to put in the note.');
    const enc = new TextEncoder();
    const dir = name + '/';
    const png = (w, h) => thumbnail(curves, w, h);
    let pdf = null;
    if (o.pdf) {
      if (!o.pdf.pages || !o.pdf.pages.length) throw new Error('The PDF has no pages.');
      pdf = { fileName: pdfFileName(o.pdf.bytes, name), pageCount: o.pdf.pages.length };
    }
    return makeZip(
      [
        { name: dir + 'thumbnail', data: imagePlist(png(48, 63), 1) },
        { name: dir + 'Assets/' },
        { name: dir + 'Session.plist', data: sessionPlist(name, packCurves(curves), when, pdf) },
        ...(pdf ? [{ name: dir + 'PDFs/' }, { name: dir + 'PDFs/' + pdf.fileName, data: o.pdf.bytes }] : []),
        { name: dir + 'thumb3x.png', data: png(144, 189) },
        { name: dir + 'Recordings/library.plist', data: enc.encode(LIBRARY_PLIST) },
        { name: dir + 'Recordings/' },
        { name: dir + 'thumb2x.png', data: png(96, 126) },
        { name: dir + 'thumbnail2x', data: imagePlist(png(96, 126), 2) },
        { name: dir + 'metadata.plist', data: metadataPlist(name, when) },
        { name: dir + 'Images/' },
        { name: dir + 'thumb6x.png', data: png(288, 378) },
        { name: dir + 'thumb.png', data: png(48, 63) },
      ],
      when
    );
  }

  /**
   * The curves of a handwriting layout (synth.layout or math.layout), placed on the page: left and top are the distance from
   * the left of the drawable area and from the top of the page to the text's top left corner.
   * opts: {ink '#rrggbb', xhDoc (height of a lowercase letter in note units, default 8.8, which is 10 pt on a letter page),
   * pen (the line width in note units, default 1.05, a Notability pen at thickness 3), left (20), top (40), spacing (keep a point
   * about this far apart, default 1.2), fractions (a function (pointCount) -> the width fractions, one per end point, default all 1)}
   */
  function curvesFromLayout(layout, opts) {
    const o = opts || {};
    const K = (o.xhDoc || 8.8) / (layout.xh || 34);
    const left = o.left === undefined ? 20 : o.left;
    const top = o.top === undefined ? 40 : o.top;
    const color = hexToRgb(o.ink);
    const curves = [];
    for (const s of layout.strokes) {
      if (!s.pts || !s.pts.length) continue;
      const pts = toChain(thin(s.pts.map((p) => [left + p.x * K, top + p.y * K]), o.spacing === undefined ? 1.2 : o.spacing));
      const curve = { pts, width: o.pen || 1.05, color };
      if (o.fractions) curve.fractions = o.fractions(pts.length);
      curves.push(curve);
    }
    return curves;
  }

  /** A UUID-shaped name for the PDF inside the note, from the PDF's own bytes so the same file always gets the same one. */
  function pdfFileName(bytes) {
    let a = 0x811c9dc5;
    let b = 0x1b873593;
    for (let i = 0; i < bytes.length; i++) {
      a = Math.imul(a ^ bytes[i], 16777619) >>> 0;
      b = Math.imul(b + bytes[i], 2246822519) >>> 0;
    }
    const h = (n) => n.toString(16).toUpperCase().padStart(8, '0');
    const t = h(a) + h(b) + h(Math.imul(a, b) >>> 0) + h((a ^ b) >>> 0);
    return `${t.slice(0, 8)}-${t.slice(8, 12)}-4${t.slice(13, 16)}-A${t.slice(17, 20)}-${t.slice(20, 32)}.pdf`;
  }

  /**
   * Handwriting placed in boxes on the pages of a PDF, as curves in canvas units. items: [{box, placed}] as the Sheet tab and
   * sheet.layoutBox give them (box in points from the page's top left; the layout belongs at box.x - dx * K, box.y - dy * K).
   * pages: [{w, h}] in points. opts: {ink, pen (line width in note units, default 1.05), spacing, fractions}.
   */
  function curvesFromBoxes(items, pages, opts) {
    const o = opts || {};
    const bands = pdfBands(pages);
    const color = hexToRgb(o.ink);
    const curves = [];
    for (const { box, placed } of items) {
      if (!bands[box.page]) continue;
      const ox = box.x - placed.dx * placed.K;
      const oy = box.y - placed.dy * placed.K;
      for (const s of placed.layout.strokes) {
        if (!s.pts || !s.pts.length) continue;
        const raw = s.pts.map((p) => pdfPoint(bands, box.page, ox + p.x * placed.K, oy + p.y * placed.K));
        const pts = toChain(thin(raw, o.spacing === undefined ? 1.2 : o.spacing));
        const curve = { pts, width: o.pen || 1.05, color };
        if (o.fractions) curve.fractions = o.fractions(pts.length);
        curves.push(curve);
      }
    }
    return curves;
  }

  /** A note of a PDF with handwriting on its pages. items as for curvesFromBoxes; opts as there, plus {name, when}. */
  function noteFromBoxes(pdfBytes, pages, items, opts) {
    const o = opts || {};
    return buildNote(curvesFromBoxes(items, pages, o), { name: o.name, when: o.when, pdf: { bytes: pdfBytes, pages } });
  }

  // The calibration note: right on each page corner, a grey L on the PDF flush with the page edges, and over each of its two arms nine
  // pen lines in nine colours. The colour in the middle of the grey bar says how far the pen is from the PDF, the same way at
  // every corner: purple is furthest left (or up), pink furthest right (or down), black is not moved from where the page layout
  // puts it. The horizontal arm (along the top or bottom edge) shows up and down, in CAL_STEP_Y steps; the vertical arm (down the
  // left or right edge) shows left and right, in CAL_STEP_X steps and on a thicker bar.
  const CAL_COLORS = [
    { name: 'purple', rgb: '#7b2cbf' },
    { name: 'blue', rgb: '#1f4fff' },
    { name: 'cyan', rgb: '#00b8d9' },
    { name: 'green', rgb: '#1fa84f' },
    { name: 'black', rgb: '#000000' },
    { name: 'yellow', rgb: '#f2c200' },
    { name: 'orange', rgb: '#ff7f00' },
    { name: 'red', rgb: '#e00000' },
    { name: 'pink', rgb: '#ff4fa3' },
  ];
  const CAL_STEP_X = 2; // points
  const CAL_STEP_Y = 1;
  const CAL_THICK_X = 18; // the grey of the vertical arm; the pen lines move over +-8 points of it
  const CAL_THICK_Y = 10; // the grey of the horizontal arm; +-4
  const CAL_LEN = 60; // how far the arms go from the corner

  /**
   * The grey bars of the calibration note, as rectangles in points from the page's top left: {page, x, y, w, h}.
   * The horizontal bars are drawn clear of the vertical ones, so two ladders never cross.
   */
  function pdfCalibrationBars(pages) {
    const out = [];
    pages.forEach((p, page) => {
      for (const left of [true, false]) {
        for (const top of [true, false]) {
          out.push({ page, x: left ? 0 : p.w - CAL_LEN, y: top ? 0 : p.h - CAL_THICK_Y, w: CAL_LEN, h: CAL_THICK_Y });
          out.push({ page, x: left ? 0 : p.w - CAL_THICK_X, y: top ? 0 : p.h - CAL_LEN, w: CAL_THICK_X, h: CAL_LEN });
        }
      }
    });
    return out;
  }

  /** Strokes for the calibration note (see above); the grey bars are drawn on the PDF by scripts/make-calibration-pdf-note.js. */
  function pdfCalibrationCurves(pages) {
    const bands = pdfBands(pages);
    const curves = [];
    pages.forEach((p, page) => {
      const line = (a, b, color) => curves.push({ pts: toChain([pdfPoint(bands, page, a[0], a[1]), pdfPoint(bands, page, b[0], b[1])]), width: 0.8, color });
      for (const left of [true, false]) {
        for (const top of [true, false]) {
          const cy = top ? CAL_THICK_Y / 2 : p.h - CAL_THICK_Y / 2; // the middle of the horizontal bar
          const cx = left ? CAL_THICK_X / 2 : p.w - CAL_THICK_X / 2; // and of the vertical one
          // each line stays out of the other bar's corner square, so the colours of the two ladders do not mix
          const hx0 = left ? CAL_THICK_X + 2 : p.w - CAL_LEN;
          const hx1 = left ? CAL_LEN : p.w - CAL_THICK_X - 2;
          const vy0 = top ? CAL_THICK_Y + 2 : p.h - CAL_LEN;
          const vy1 = top ? CAL_LEN : p.h - CAL_THICK_Y - 2;
          CAL_COLORS.forEach((c, i) => {
            const color = hexToRgb(c.rgb);
            const dy = (i - 4) * CAL_STEP_Y;
            const dx = (i - 4) * CAL_STEP_X;
            line([hx0, cy + dy], [hx1, cy + dy], color);
            line([cx + dx, vy0], [cx + dx, vy1], color);
          });
        }
      }
    });
    return curves;
  }

  /** A note from a handwriting layout; opts as for curvesFromLayout, plus {name, when}. */
  function noteFromLayout(layout, opts) {
    const o = opts || {};
    return buildNote(curvesFromLayout(layout, o), { name: o.name, when: o.when });
  }

  /**
   * Strokes to tell what is wrong if a note does not look right: a frame around the drawable area (512 wide, the page tall), a
   * letter F near the top left (it shows which way is up and which is left) and a ruler 100 units long.
   */
  function calibrationCurves(ink) {
    const color = hexToRgb(ink);
    const line = (a, b) => ({ pts: toChain([a, b]), width: 1.05, color });
    const m = 2;
    const R = INNER_W - m;
    const B = PAGE_H - m;
    return [
      line([m, m], [R, m]),
      line([R, m], [R, B]),
      line([R, B], [m, B]),
      line([m, B], [m, m]),
      line([60, 60], [60, 160]), // the F: its stem, then the top arm and the middle arm
      line([60, 60], [100, 60]),
      line([60, 110], [90, 110]),
      line([60, 200], [160, 200]), // the ruler: 100 units
      line([60, 195], [60, 205]),
      line([160, 195], [160, 205]),
    ];
  }

  const api = { UID, Real, bplistWrite, bplistRead, makeZip, encodePng, crc32, packCurves, toChain, thin, buildNote, curvesFromLayout, noteFromLayout, curvesFromBoxes, noteFromBoxes, pdfCalibrationCurves, pdfCalibrationBars, PDF_PAGE_GAP, CAL_COLORS, CAL_STEP_X, CAL_STEP_Y, PDF_SHIFT_X, pdfBands, pdfPoint, calibrationCurves, safeName, PAGE_W, PAGE_H, INNER_W };
  root.HW = root.HW || {};
  root.HW.notability = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

},
"src/marks.js": function (module, exports, __req) {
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

  const G = typeof require !== 'undefined' ? __req("src/geometry.js") : root.HW.geometry;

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
    if (m.w < 2.2 * m.h) {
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
    const egg = (0.05 + 0.1 * rng()) * (m.w < 2.2 * m.h ? 1 : 0.3); // round a long phrase the bulge would be lines tall
    const eggAt = rng() * 2 * Math.PI;
    const hook = (0.08 + 0.17 * rng()) * (m.w < 2.2 * m.h ? 1 : 0.3);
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

},
"mcp/anchors.js": function (module, exports, __req) {
'use strict';
/*
 * Finding a piece of printed text on a page, so something can be put round it, under it or after it. Pure: it takes the
 * data inspect() in pdfinfo.js returns (no PDF library here, so the build without PDF support can include it).
 *
 *   findText(pages, {page, text, nth})  ->  {rect: {page, x, y, w, h}, matches, nth, line} | null   (see findText)
 *   closestLines(pages, page, text, limit)  ->  [the printed lines of that page most like `text`]
 *
 * pages: [{page: 1, items: [{str, x, y, w, h, baseline}], text: [{text, x, y, w, h}]}], positions in points from the top-left
 * corner of the page (y down), exactly as inspect() reports them. `page` is counted from 1, as everywhere in the tools. Only
 * the page's `items` are used by findText; `text` (the merged lines) is what closestLines lists.
 *
 * Matching is on one printed line (items on the same baseline that follow each other, joined as the lines of inspect_pdf are).
 * Exact text first; only when it occurs nowhere on the page, the same ignoring case and runs of whitespace. A phrase that is
 * split over two lines is not found. rect is the box of the text's own pixels as far as the PDF says: from the top of the
 * font's em box to the baseline (so descenders hang below it), over the x range of the characters matched.
 */

// Rough relative widths of characters in a proportional sans font. Used only to say where inside one text item a substring
// starts and ends: the item's own width is known, the split of it between characters is an estimate.
const NARROW = new Set("iljI.,:;!|'`()[]/\\ t".split(''));
const WIDE = new Set('mwMW@%'.split(''));
function weight(ch) {
  if (ch === ' ') return 0.5;
  if (NARROW.has(ch)) return 0.45;
  if (WIDE.has(ch)) return 1.5;
  if (/[A-Z0-9]/.test(ch)) return 1.1;
  return 1;
}

/** Items on one baseline that follow each other become lines (the rule pdfinfo.textLines uses), keeping the items. */
function buildLines(items) {
  const rows = [];
  for (const it of items || []) {
    if (!it.str || !it.str.trim()) continue;
    const row = rows.find((r) => Math.abs(r.base - it.baseline) < 2.5 && it.x >= r.right - 2 && it.x - r.right < 40);
    if (row) {
      row.items.push({ it, gap: it.x - row.right > 1.5 });
      row.right = it.x + it.w;
    } else rows.push({ base: it.baseline, right: it.x + it.w, items: [{ it, gap: false }] });
  }
  return rows
    .sort((a, b) => a.base - b.base || a.items[0].it.x - b.items[0].it.x)
    .map((r) => {
      // the line as one string, and for every character of it which item it came from (null for a space added between items)
      let s = '';
      const owner = [];
      r.items.forEach(({ it, gap }, k) => {
        if (gap) {
          s += ' ';
          owner.push(null);
        }
        for (let i = 0; i < it.str.length; i++) {
          s += it.str[i];
          owner.push({ k, i });
        }
      });
      return { s, owner, items: r.items.map((e) => e.it) };
    });
}

/** The same text with letters lower-cased and runs of whitespace as one space, and for each kept character the index it had before. */
function normalise(s) {
  let out = '';
  const from = [];
  let space = false;
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i])) {
      if (!space) {
        out += ' ';
        from.push(i);
      }
      space = true;
    } else {
      space = false;
      out += s[i].toLowerCase();
      from.push(i);
    }
  }
  return { s: out, from };
}

function occurrences(hay, needle) {
  const out = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/** The rectangle of characters [a, b) of a line: the union of the pieces of the items they come from. */
function rectOf(line, a, b, page) {
  const parts = new Map(); // item index -> [first char, last char + 1]
  for (let c = a; c < b; c++) {
    const o = line.owner[c];
    if (!o) continue;
    const p = parts.get(o.k);
    if (p) p[1] = o.i + 1;
    else parts.set(o.k, [o.i, o.i + 1]);
  }
  let x0 = Infinity;
  let x1 = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const [k, [i0, i1]] of parts) {
    const it = line.items[k];
    const ws = Array.from(it.str, weight);
    const total = ws.reduce((s, v) => s + v, 0) || 1;
    // an ESTIMATE: where the characters i0..i1 are inside the item, from their rough widths (the PDF only gives the item's whole width)
    const before = ws.slice(0, i0).reduce((s, v) => s + v, 0);
    const upto = ws.slice(0, i1).reduce((s, v) => s + v, 0);
    x0 = Math.min(x0, it.x + (it.w * before) / total);
    x1 = Math.max(x1, it.x + (it.w * upto) / total);
    top = Math.min(top, it.y);
    bottom = Math.max(bottom, it.baseline);
  }
  const r = (v) => Math.round(v * 10) / 10;
  return { page, x: r(x0), y: r(top), w: r(x1 - x0), h: r(bottom - top) };
}

/**
 * Where `text` is printed on page `page`.
 * nth: which match, counted from 1 in reading order (top to bottom, left to right); default 1.
 * Returns {rect, matches (how many there are on the page), nth (which one rect is), line (the whole printed line it is in)};
 * null when the text is not printed on that page at all; and {rect: null, matches, nth} when it is, but fewer than nth times.
 */
function findText(pages, q) {
  const all = matchesOf(pages, q);
  if (!all.length) return null;
  const nth = q.nth === undefined || q.nth === null ? 1 : Math.round(Number(q.nth));
  if (!(nth >= 1) || nth > all.length) return { rect: null, matches: all.length, nth, line: '' };
  const m = all[nth - 1];
  return { rect: rectOf(m.line, m.a, m.b, q.page), matches: all.length, nth, line: m.line.s };
}

/** How many times `text` is printed on the page (by the same rules as findText). */
function countText(pages, q) {
  return matchesOf(pages, q).length;
}

function matchesOf(pages, q) {
  const pg = (pages || []).find((p) => p.page === q.page);
  const text = String(q.text === undefined ? '' : q.text);
  if (!pg || !text.trim()) return [];
  const lines = buildLines(pg.items);
  const exact = [];
  for (const line of lines) for (const i of occurrences(line.s, text)) exact.push({ line, a: i, b: i + text.length });
  if (exact.length) return exact;
  const want = normalise(text.trim()).s;
  const loose = [];
  for (const line of lines) {
    const n = normalise(line.s);
    for (const i of occurrences(n.s, want)) loose.push({ line, a: n.from[i], b: n.from[i + want.length - 1] + 1 });
  }
  return loose;
}

/** Bigrams of a string, for judging how alike two strings are. */
function bigrams(s) {
  const t = normalise(s).s.trim();
  const m = new Map();
  for (let i = 0; i + 1 < t.length; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) || 0) + 1);
  return { m, n: Math.max(0, t.length - 1), t };
}

/** The printed lines on a page that look most like `text` (best first), at most `limit`; for an error message. */
function closestLines(pages, page, text, limit) {
  const pg = (pages || []).find((p) => p.page === page);
  if (!pg) return [];
  const want = bigrams(text);
  const lines = (pg.text || buildLines(pg.items).map((l) => ({ text: l.s }))).map((l) => l.text);
  const score = (line) => {
    const b = bigrams(line);
    if (b.t.includes(want.t) || want.t.includes(b.t)) return 1;
    let common = 0;
    for (const [k, v] of want.m) common += Math.min(v, b.m.get(k) || 0);
    return want.n + b.n ? (2 * common) / (want.n + b.n) : 0;
  };
  return lines
    .map((l, i) => ({ l, i, sc: score(l) }))
    .sort((a, b) => b.sc - a.sc || a.i - b.i)
    .slice(0, limit || 5)
    .map((e) => e.l);
}

module.exports = { findText, countText, closestLines };

},
"mcp/placing.js": function (module, exports, __req) {
'use strict';
/*
 * Placing answers on a worksheet without arithmetic: find the printed text an answer belongs to (after_text), the ruled line
 * or blank space next to it, the run of evenly spaced rules under it (so a wrapped answer lands on each rule), and say when
 * the writing ends up over printed text, over another answer, or off the page. Pure: it works on the data pdfinfo.inspect()
 * returns (pages: [{page, width, height, text, items, rules, boxes}]) and on layouts from sheet.layoutBox, so the build
 * without PDF support can carry it. Positions are points from the page's top-left corner, y down, as everywhere in the tools.
 */
const Anchors = __req("mcp/anchors.js");

const GAP = 4; // pt between printed text and an answer placed next to it
const MARGIN = 36; // the page margin an answer may not enter
const LIFT = 0.45; // x-heights an answer's baseline sits above its line (sheet.layoutBox does the same)
const TOUCH = 1.5; // pt of overlap that is not worth a warning
const PLACES = ['auto', 'line', 'right', 'below'];
const MIN_PITCH = 10;
const MAX_PITCH = 60;

const r1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 3) + '...' : s);

// ---- runs of evenly spaced rules --------------------------------------------------------------------

/**
 * Splits the rules of a page into runs: rules with the same x (within 3 pt) and about the same width, one under the other at a
 * regular spacing (equal within 1 pt, between 10 and 60 pt). Every rule is in exactly one run; a lone rule is a run of one.
 * Returns [{rules: [...], pitch}] (pitch is null for a run of one).
 */
function ruleRuns(rules) {
  const sorted = (rules || []).slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const used = new Set();
  const runs = [];
  for (const first of sorted) {
    if (used.has(first)) continue;
    used.add(first);
    const run = [first];
    let pitch = null;
    for (;;) {
      const cur = run[run.length - 1];
      const like = (c) => !used.has(c) && Math.abs(c.x - cur.x) <= 3 && Math.abs(c.w - cur.w) <= Math.max(3, 0.04 * cur.w);
      let next;
      if (pitch === null) {
        next = sorted.filter((c) => like(c) && c.y - cur.y >= MIN_PITCH && c.y - cur.y <= MAX_PITCH).sort((a, b) => a.y - b.y)[0];
        if (next) pitch = next.y - cur.y;
      } else next = sorted.find((c) => like(c) && Math.abs(c.y - cur.y - pitch) <= 1);
      if (!next) break;
      used.add(next);
      run.push(next);
    }
    runs.push({ rules: run, pitch: run.length > 1 ? (run[run.length - 1].y - run[0].y) / (run.length - 1) : null });
  }
  return runs;
}

/** The rules of a page's run that a rule is in, from that rule down: {count, pitch, index (from 0), total}, or null for a lone rule. */
function followFrom(pg, rule) {
  for (const run of ruleRuns(pg.rules)) {
    const index = run.rules.indexOf(rule);
    if (index < 0) continue;
    if (run.rules.length < 2) return null;
    return { count: run.rules.length - index, pitch: run.pitch, index, total: run.rules.length };
  }
  return null;
}

/** The printed rule an answer box sits on (its line_y within 1.5 pt, overlapping it sideways), or null. */
function ruleAt(pg, x, width, lineY) {
  let best = null;
  for (const r of (pg && pg.rules) || []) {
    if (Math.abs(r.y - lineY) > 1.5 || r.x > x + width + 2 || r.x + r.w < x - 2) continue;
    if (!best || Math.abs(r.y - lineY) < Math.abs(best.y - lineY)) best = r;
  }
  return best;
}

// ---- inspect_pdf: what a rule follows -----------------------------------------------------------------

/** For every rule of a page, text to append to its `line` row in inspect_pdf ('' when there is nothing to say). */
function ruleLabels(pg) {
  const runs = ruleRuns(pg.rules);
  return (pg.rules || []).map((rule) => {
    const bits = [];
    const row = (pg.text || []).filter((t) => rule.y >= t.y - 0.5 && rule.y <= t.baseline + 6 && t.x + t.w <= rule.x + 2).sort((a, b) => b.x + b.w - (a.x + a.w))[0];
    if (row) bits.push(`after "${row.text.length > 40 ? '...' + row.text.slice(-37) : row.text}"`);
    for (const run of runs) {
      const index = run.rules.indexOf(rule);
      if (index >= 0 && run.rules.length > 1) bits.push(`line ${index + 1} of ${run.rules.length}, ${Math.round(run.pitch * 10) / 10} pt apart`);
    }
    return bits.join(', ');
  });
}

// ---- after_text -------------------------------------------------------------------------------------------

/** The printed rule that belongs to the text at rect: on its row to the right, else the first one under it before other printed text. */
function findRule(pg, rect) {
  const rules = pg.rules || [];
  const base = rect.y + rect.h;
  const right = rect.x + rect.w;
  const row = rules.filter((r) => r.y >= rect.y - 0.5 && r.y <= base + 6 && r.x >= right - 2).sort((a, b) => a.x - b.x)[0];
  if (row) return { rule: row, below: false };
  const under = rules.filter((r) => r.y > base + 6 && r.x <= right + 40 && r.x + r.w >= rect.x).sort((a, b) => a.y - b.y);
  for (const r of under) {
    // printed text between the anchor and this rule means the rule belongs to that text, and so does every rule further down
    const between = (pg.text || []).some((t) => t.baseline > base + 2 && t.y < r.y - 1 && t.x < r.x + r.w && t.x + t.w > r.x);
    if (between) return null;
    return { rule: r, below: true };
  }
  return null;
}

/** The blank space to the right of the text at rect on its row: {x, width} from a small gap after the text to the next printed text or the margin. */
function rightSpace(pg, rect, size) {
  const base = rect.y + rect.h;
  let right = rect.x + rect.w;
  const onRow = (it) => it.y < base - 1 && it.baseline > rect.y + 0.5 * rect.h;
  // the rest of the item the match is inside ("3." of "3. Solve x") is still printed text: the space starts after it
  for (const it of pg.items || []) if (onRow(it) && it.x < right - 0.5 && it.x + it.w > rect.x) right = Math.max(right, it.x + it.w);
  let limit = size.w - MARGIN;
  for (const it of pg.items || []) if (onRow(it) && it.x >= right - 1 && it.x - GAP < limit) limit = it.x - GAP;
  const x = right + GAP;
  return { x, width: limit - x, baseline: base };
}

/** The blank space under the text at rect, from its left edge to the next printed text under it: {x, top, avail}. */
function belowSpace(pg, rect, size, width) {
  const base = rect.y + rect.h;
  const x = rect.x;
  const w = width > 0 ? width : size.w - MARGIN - x;
  const top = base + GAP;
  let limit = size.h - MARGIN;
  for (const it of pg.items || []) if (it.y > base + 1 && it.x < x + w && it.x + it.w > x && it.y - 3 < limit) limit = it.y - 3;
  return { x, top, avail: limit - top, width: w };
}

/**
 * Where an answer goes, from printed text. q: {page (from 1), text, nth, place, xh, size: {w, h}, width (explicit, optional), where}.
 * Throws an Error an assistant can act on when the text is not printed, or when `place` finds nothing.
 * Returns {mode: 'line'|'right'|'below', x, width, lineY (line and right) or top and avail (below), rule, ruleBelow, matches, nth, text}.
 */
function resolve(pages, q) {
  const where = q.where;
  const place = q.place === undefined || q.place === null || q.place === '' ? 'auto' : q.place;
  if (!PLACES.includes(place)) throw new Error(`${where}: place ${JSON.stringify(q.place)} is not one of ${PLACES.join(', ')}.`);
  const hit = Anchors.findText(pages, { page: q.page, text: q.text, nth: q.nth });
  if (!hit) {
    const near = Anchors.closestLines(pages, q.page, q.text, 5);
    throw new Error(`${where}: the text ${JSON.stringify(q.text)} is not printed on page ${q.page}. ${near.length ? 'The closest printed lines on that page are:\n' + near.map((l) => `  "${l.slice(0, 90)}"`).join('\n') : 'There is no printed text on that page.'}\nCheck the spelling against inspect_pdf, or place the answer with x, line_y (or y) and width instead of after_text.`);
  }
  if (!hit.rect) throw new Error(`${where}: nth is ${hit.nth} but ${JSON.stringify(q.text)} is printed only ${hit.matches} time${hit.matches === 1 ? '' : 's'} on page ${q.page}.`);
  const pg = pages.find((p) => p.page === q.page);
  const rect = hit.rect;
  const base = { rect, matches: hit.matches, nth: hit.nth, text: q.text };
  const line = () => {
    const f = findRule(pg, rect);
    return f && { mode: 'line', x: f.rule.x, width: f.rule.w, lineY: f.rule.y, rule: f.rule, ruleBelow: f.below };
  };
  const right = () => {
    const s = rightSpace(pg, rect, q.size);
    return { mode: 'right', x: s.x, width: s.width, lineY: s.baseline + LIFT * q.xh };
  };
  const below = () => {
    const s = belowSpace(pg, rect, q.size, q.width);
    return { mode: 'below', x: s.x, width: s.width, top: s.top, avail: s.avail };
  };
  let out;
  if (place === 'line') {
    out = line();
    if (!out) throw new Error(`${where}: place "line" found no printed ruled line for ${JSON.stringify(q.text)} on page ${q.page}: none on its row to the right of it, and none under it before the next printed text (inspect_pdf only lists rules of 36 pt or more; min_rule_pt lowers that). What to do: use place "right" (the blank space on its row) or "below", or give x, line_y and width yourself.`);
  } else if (place === 'right') {
    out = right();
    if (out.width < 20) throw new Error(`${where}: place "right" has no room: only ${r1(Math.max(0, out.width))} pt are free to the right of ${JSON.stringify(q.text)} before the next printed text or the margin. Use place "below" or give x, y and width yourself.`);
  } else if (place === 'below') {
    out = below();
    if (out.avail < 12) throw new Error(`${where}: place "below" has no room: only ${r1(Math.max(0, out.avail))} pt are free under ${JSON.stringify(q.text)} before the next printed text. Give x, y and width yourself.`);
  } else {
    out = line();
    if (!out) {
      const r = right();
      out = r.width >= 60 ? r : below();
      if (out.mode === 'below' && out.avail < 12) throw new Error(`${where}: no printed line, no room to the right (${r1(Math.max(0, r.width))} pt) and no room under ${JSON.stringify(q.text)} (${r1(Math.max(0, out.avail))} pt) before the next printed text. Give x, y and width yourself.`);
    }
  }
  return Object.assign(base, out);
}

/** The words that say what after_text resolved to, for the answer's report line. */
function describe(r, final) {
  const t = JSON.stringify(r.text);
  const more = r.matches > 1 ? (r.nthGiven ? ` (match ${r.nth} of ${r.matches})` : ` (first of ${r.matches} matches)`) : '';
  if (r.mode === 'line') return `placed on the printed line ${r.ruleBelow ? 'below' : 'after'} ${t} (x ${r1(final.x)}, line_y ${r1(final.lineY)}, width ${r1(final.width)})${more}`;
  if (r.mode === 'right') return `placed to the right of ${t} on its baseline (x ${r1(final.x)}, line_y ${r1(final.lineY)}, width ${r1(final.width)})${more}`;
  return `placed below ${t} (x ${r1(final.x)}, y ${r1(final.y)}, width ${r1(final.width)}, height ${r1(final.h)})${more}`;
}

// ---- warnings ---------------------------------------------------------------------------------------------

/**
 * The ink of a placed answer as boxes in page points, one per line of writing: [{x0, y0, x1, y1}]. A stroke belongs to the line
 * whose baseline is nearest its middle. Same mapping as sheet.writeInk: layout px -> box.x + (px - dx) * K.
 */
function inkBoxes(box, placed) {
  const lay = placed.layout;
  const bases = lay.baselines && lay.baselines.length ? lay.baselines : [0];
  const pen = 0.06 * placed.xhPt; // half the constant pen
  const boxes = bases.map(() => null);
  for (const st of lay.strokes) {
    if (!st.pts || !st.pts.length) continue;
    const mid = st.pts.reduce((s, p) => s + p.y, 0) / st.pts.length;
    let li = 0;
    for (let i = 1; i < bases.length; i++) if (Math.abs(bases[i] - mid) < Math.abs(bases[li] - mid)) li = i;
    let b = boxes[li];
    if (!b) b = boxes[li] = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const p of st.pts) {
      const X = box.x + (p.x - placed.dx) * placed.K;
      const Y = box.y + (p.y - placed.dy) * placed.K;
      if (X - pen < b.x0) b.x0 = X - pen;
      if (X + pen > b.x1) b.x1 = X + pen;
      if (Y - pen < b.y0) b.y0 = Y - pen;
      if (Y + pen > b.y1) b.y1 = Y + pen;
    }
  }
  return boxes.filter(Boolean);
}

const overlap = (a, b) => ({ dx: Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), dy: Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) });

/**
 * WARNING lines for what is wrong with the finished placement. answers: [{label, page (from 0), boxes: inkBoxes(...)}].
 * printed: inspect() data (or null: then only the other answers and the page edge are checked). sizes: [{w, h}] per page.
 * Quiet (an empty list) when nothing is wrong. The printed line boxes are shrunk by 1.5 pt and a touch under 1.5 pt is ignored,
 * so an answer on the line beside its label does not warn.
 */
function warnings(answers, printed, sizes) {
  const out = [];
  for (const a of answers) {
    const sz = sizes[a.page];
    const tot = a.boxes.reduce((t, b) => ({ x0: Math.min(t.x0, b.x0), y0: Math.min(t.y0, b.y0), x1: Math.max(t.x1, b.x1), y1: Math.max(t.y1, b.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    const off = [];
    if (tot.x0 < -0.5) off.push(`${r1(-tot.x0)} pt past the left edge`);
    if (tot.y0 < -0.5) off.push(`${r1(-tot.y0)} pt past the top edge`);
    if (sz && tot.x1 > sz.w + 0.5) off.push(`${r1(tot.x1 - sz.w)} pt past the right edge`);
    if (sz && tot.y1 > sz.h + 0.5) off.push(`${r1(tot.y1 - sz.h)} pt past the bottom edge`);
    if (off.length) out.push(`WARNING: ${a.label}: the writing leaves the page: ${off.join(', ')}. Move or narrow the box, or write less.`);
    const pg = printed && printed[a.page];
    if (pg) {
      for (const t of pg.text || []) {
        const tb = { x0: t.x + TOUCH, y0: t.y + TOUCH, x1: t.x + t.w - TOUCH, y1: t.y + t.h - TOUCH };
        let best = null;
        for (const b of a.boxes) {
          const o = overlap(b, tb);
          if (o.dx > TOUCH && o.dy > TOUCH && (!best || o.dx * o.dy > best.dx * best.dy)) best = o;
        }
        if (best) out.push(`WARNING: ${a.label}: the writing covers the printed text "${clip(t.text, 50)}" (x ${r1(t.x)}, y ${r1(t.y)}) by ${r1(best.dx)} x ${r1(best.dy)} pt. Move the answer, or use after_text to place it.`);
      }
    }
  }
  for (let i = 0; i < answers.length; i++) {
    for (let j = i + 1; j < answers.length; j++) {
      if (answers[i].page !== answers[j].page) continue;
      let best = null;
      for (const a of answers[i].boxes) for (const b of answers[j].boxes) {
        const o = overlap(a, b);
        if (o.dx > TOUCH && o.dy > TOUCH && (!best || o.dx * o.dy > best.dx * best.dy)) best = o;
      }
      if (best) out.push(`WARNING: ${answers[i].label} and ${answers[j].label} overlap by ${r1(best.dx)} x ${r1(best.dy)} pt. Move one of them.`);
    }
  }
  return out;
}

/**
 * WARNING lines for pen marks drawn through writing: a circle or line whose ink passes over the lines of an answer (the owner never
 * draws over their own answer). marks: [{label, page, pts: [{x, y}] in page points}]; answers as for warnings. A mark round an
 * answer is fine: only ink inside an answer's line boxes (inset 1 pt) counts, and a few points are forgiven.
 */
function markWarnings(marks, answers) {
  const out = [];
  for (const m of marks) {
    for (const a of answers) {
      if (a.page !== m.page) continue;
      const hits = m.pts.filter((p) => a.boxes.some((b) => p.x > b.x0 + 1 && p.x < b.x1 - 1 && p.y > b.y0 + 1 && p.y < b.y1 - 1)).length;
      if (hits >= 4) out.push(`WARNING: ${m.label} runs through the writing of ${a.label}. Move the mark (or the answer) so it goes round or beside it, not over it.`);
    }
  }
  return out;
}

module.exports = { ruleRuns, followFrom, ruleAt, ruleLabels, resolve, describe, inkBoxes, warnings, markWarnings, PLACES, LIFT, MIN_PITCH, MAX_PITCH };

},
"mcp/questions.js": function (module, exports, __req) {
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
const Anchors = __req("mcp/anchors.js");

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

},
};
const __cache = {};
function __req(id) {
  if (__cache[id]) return __cache[id].exports;
  if (!__defs[id]) throw new Error("This build of the server does not include " + id + ". Build it with --pdf for the PDF tools.");
  const m = (__cache[id] = { exports: {} });
  __defs[id].call(m.exports, m, m.exports, __req);
  return m.exports;
}
const __entry = { exports: {} };
__cache["mcp/server.js"] = __entry;
__req.main = __entry;
__defs["mcp/server.js"].call(__entry.exports, __entry, __entry.exports, __req);
