// Reads a screenshot of the agenda sheet without any AI service:
// 1. find the table's cell borders (dark thin lines) to get a grid,
// 2. read each cell with Tesseract OCR (runs locally, free),
// 3. return the table as rows of cells, ready for table.js to interpret.
import sharp from "sharp";
import { createWorker } from "tesseract.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engData = require("@tesseract.js-data/eng");

// ---------- OCR worker (created once, reused) ----------

let workerPromise;
let queue = Promise.resolve();

function getWorker() {
  workerPromise ??= (async () => {
    const w = await createWorker(engData.code, 1, {
      langPath: engData.langPath,
      gzip: engData.gzip,
      cacheMethod: "none",
    });
    await w.setParameters({ tessedit_pageseg_mode: "6", user_defined_dpi: "300" });
    return w;
  })().catch((e) => { workerPromise = undefined; throw e; });
  return workerPromise;
}

// ---------- grid detection ----------

const D = 3;       // how far either side a line must be darker than
const DROP = 25;   // how much darker than its surroundings a line pixel is

/** Fraction of each column / row made of thin dark line pixels. */
function lineScores(g, W, H) {
  const at = (x, y) => g[y * W + x];
  const v = new Float32Array(W), h = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    for (let x = D; x < W - D; x++) {
      const p = at(x, y);
      if (p < 200 && p < at(x - D, y) - DROP && p < at(x + D, y) - DROP) v[x]++;
    }
  }
  for (let y = D; y < H - D; y++) {
    for (let x = 0; x < W; x++) {
      const p = at(x, y);
      if (p < 200 && p < at(x, y - D) - DROP && p < at(x, y + D) - DROP) h[y]++;
    }
  }
  for (let x = 0; x < W; x++) v[x] /= H;
  for (let y = 0; y < H; y++) h[y] /= W;
  return { v, h };
}

/**
 * Column borders drawn as a wide coloured strip or just a change of fill (the rota's light blue
 * names column next to the white days) have no thin dark line. They show as a sharp step in
 * brightness at the same x down most of the image, flat on both sides (text never lines up
 * like that). Returns those steps as line positions, steps a few pixels apart (both sides of
 * a strip) as one.
 */
function stepLines(g, W, H, vLines) {
  const s = new Float32Array(W);
  for (let y = 0; y < H; y++) {
    const r = y * W;
    for (let x = 4; x < W - 4; x++) {
      const l = g[r + x - 2], rt = g[r + x + 2];
      if (Math.abs(l - rt) > 20 && Math.abs(l - g[r + x - 4]) < 8 && Math.abs(rt - g[r + x + 4]) < 8) s[x]++;
    }
  }
  for (let x = 0; x < W; x++) s[x] /= H;
  const out = [];
  for (const p of peaks(s, 0.5)) {
    if (p.from < 12 || p.to > W - 12) continue;
    if (vLines.some((l) => l.to >= p.from - 12 && l.from <= p.to + 12)) continue;
    const last = out.at(-1);
    if (last && p.from - last.to < 12) last.to = p.to;
    else out.push({ ...p });
  }
  return out;
}

/** Group neighbouring positions over the threshold into single line positions. */
function peaks(scores, threshold) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= scores.length; i++) {
    const on = i < scores.length && scores[i] > threshold;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { out.push({ from: start, to: i - 1 }); start = -1; }
  }
  return out;
}

/** Bands between lines (including the image edges), skipping slivers. */
function bands(lines, size, minGap) {
  const out = [];
  let prev = 0;
  for (const l of [...lines, { from: size, to: size }]) {
    if (l.from - prev >= minGap) out.push({ a: prev, b: l.from });
    prev = l.to + 1;
  }
  return out;
}

/** Is there a vertical border at x between rows y0..y1 (to detect merged cells)? */
function hasVBorder(g, W, x, y0, y1) {
  let on = 0;
  const n = y1 - y0;
  if (n <= 0) return true;
  for (let y = y0; y < y1; y++) {
    let best = 255;
    for (let dx = -1; dx <= 1; dx++) best = Math.min(best, g[y * W + x + dx]);
    const side = Math.min(g[y * W + x - D - 1], g[y * W + x + D + 1]);
    if (best < 200 && best < side - DROP) on++;
  }
  return on / n > 0.5;
}

/**
 * Looks inside a cell for "ink" (pixels clearly different from the cell's background).
 * Returns null for an empty cell, otherwise the tight box around the ink and whether the
 * text is light on a dark background (e.g. the blue header row).
 */
/**
 * From a row/column ink profile, the span that holds the text: drops thin strips that touch
 * the cell edge (left-over borders, shading) and lines that are almost solid: borders and link
 * underlines, 1-2 pixels thick. A thicker band of dense lines is bold text (~80% filled), kept.
 */
function textSpan(profile, across) {
  const dense = (i) => profile[i] >= across * 0.6;
  const solid = (i) => profile[i] >= across * 0.9 ||
    (dense(i) && !(dense(i - 1) && dense(i - 2)) && !(dense(i + 1) && dense(i + 2)) && !(dense(i - 1) && dense(i + 1)));
  const runs = [];
  for (let i = 0; i < profile.length; i++) {
    const on = profile[i] > 0 && !solid(i);
    if (on && (!runs.length || runs.at(-1).end !== i - 1)) runs.push({ start: i, end: i });
    else if (on) runs.at(-1).end = i;
  }
  const keep = runs.filter((r) => !((r.start === 0 || r.end === profile.length - 1) && r.end - r.start < 4));
  if (!keep.length) return null;
  return [keep[0].start, keep.at(-1).end];
}

const INK = 45; // grey levels away from the background that count as text

function findInk(g, W, x0, y0, x1, y1) {
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  const hist = new Uint32Array(256);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) hist[g[y * W + x]]++;
  const total = (x1 - x0) * (y1 - y0);
  let acc = 0, bg = 0;
  for (; bg < 256; bg++) { acc += hist[bg]; if (acc >= total / 2) break; }
  const cw = x1 - x0, ch = y1 - y0;
  const rowInk = new Uint32Array(ch), colInk = new Uint32Array(cw);
  let dark = 0, light = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const d = g[y * W + x] - bg;
      if (d < -INK) dark++; else if (d > INK) light++; else continue;
      rowInk[y - y0]++; colInk[x - x0]++;
    }
  }
  const ys = textSpan(rowInk, cw), xs = textSpan(colInk, ch);
  if (!ys || !xs) return null;
  if (dark + light < 6) return null;
  return { x0: x0 + xs[0], y0: y0 + ys[0], x1: x0 + xs[1] + 1, y1: y0 + ys[1] + 1, invert: light > dark, bg };
}

// ---------- OCR ----------

async function ocrCell(img, W, H, ink) {
  const m = 4;
  // in a thin row the margin stays inside the cell: it would otherwise take in the table lines
  // above and below, and those turn the text into nonsense ("27-C12" read as "prisons")
  const clip = ink.clip || { x0: 0, y0: 0, x1: W, y1: H };
  const left = Math.max(0, clip.x0, ink.x0 - m), top = Math.max(0, clip.y0, ink.y0 - m);
  const width = Math.min(W, clip.x1, ink.x1 + m) - left, height = Math.min(H, clip.y1, ink.y1 + m) - top;
  // small text is scaled up more: Tesseract likes letters ~30px tall
  const scale = Math.min(6, Math.max(3, Math.round(40 / Math.min(height, 14))));
  const text = await ocrAt(img, ink, left, top, width, height, scale);
  // Tiny text can lose its first character at 3x ("30" read as "0", "TCW" as "cw"). A short
  // read is tried once more, bigger, and the bigger read is kept only if it contains the first.
  // (Reading everything bigger was tried: it fixed these but broke other cells.)
  const shortRead = /^\d{1,2}$/.test(text) || (/^[a-z]{2,3}$/i.test(text) && !/^(no|na|yes)$/i.test(text));
  if (!shortRead || scale > 3 || ink.y1 - ink.y0 > 10) return text;
  const bigger = await ocrAt(img, ink, left, top, width, height, 4);
  const a = text.toLowerCase(), b = bigger.toLowerCase();
  return /^[a-z0-9]+$/i.test(bigger) && b.length > a.length && b.length <= a.length + 2 && b.includes(a) ? bigger : text;
}

async function ocrAt(img, ink, left, top, width, height, scale) {
  const { data, info } = await sharp(img)
    .extract({ left, top, width, height })
    .greyscale()
    .resize({ width: width * scale, height: height * scale, kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  // Turn any colour scheme (dark on white, white on blue...) into dark text on white:
  // each pixel becomes "how far is it from the background colour".
  const bg = ink.bg;
  let maxDiff = 1;
  for (const p of data) maxDiff = Math.max(maxDiff, Math.abs(p - bg));
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = 255 - Math.min(255, Math.round((Math.abs(data[i] - bg) * 255) / maxDiff));
  const png = await sharp(out, { raw: { width: info.width, height: info.height, channels: 1 } })
    .extend({ top: 24, bottom: 24, left: 24, right: 24, background: "#ffffff" })
    .png()
    .toBuffer();
  // one line of text reads better as a "single line" than as a block
  let text = cleanOcr(await recognize(png, height < 26 ? "7" : "6"));
  // a lone letter like "N" or "Y" is often missed; retry as a single character
  if (!text && width < 24 && height < 26) text = cleanOcr(await recognize(png, "10"));
  return text;
}

async function recognize(png, psm) {
  const worker = await getWorker();
  const job = queue.then(async () => {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    return worker.recognize(png);
  });
  queue = job.catch(() => {});
  const { data } = await job;
  return data.text;
}

function cleanOcr(t) {
  return String(t || "")
    .split("\n")
    .map((l) => l.replace(/[|_~—]+/g, " ").replace(/\s+/g, " ").trim())
    .filter((l) => l && /[A-Za-z0-9]/.test(l))
    .join("\n");
}

/**
 * Reads a screenshot into a table: an array of rows, each an array of cells indexed by
 * column ({ text, span }; a merged cell sits in its first column). Also says whether the
 * last row looks cut off by the bottom of the image.
 */
export async function readScreenshot(buffer) {
  const grid = await readGrid(buffer);
  const table = grid.rows.map((r) => {
    const cells = new Array(grid.columns.length).fill(null).map(() => ({ text: "" }));
    for (const c of r.cells) cells[c.col] = { text: c.text || "", span: c.span };
    return cells;
  });
  return { table, lastRowCut: grid.lastRowCut };
}

/**
 * The lines of text inside an ink box, split at blank pixel rows (at least 2 rows of gap, and
 * each line at least 5 pixels tall). Returns [ink] when there's only one line.
 */
function textLines(g, W, ink) {
  const rowsOn = [];
  for (let y = ink.y0; y < ink.y1; y++) {
    let on = false;
    for (let x = ink.x0; x < ink.x1 && !on; x++) if (Math.abs(g[y * W + x] - ink.bg) > INK) on = true;
    rowsOn.push(on);
  }
  let lines = [];
  for (let i = 0; i < rowsOn.length; i++) {
    if (!rowsOn[i]) continue;
    if (lines.length && lines.at(-1)[1] === i) lines.at(-1)[1] = i + 1;
    else lines.push([i, i + 1]);
  }
  // slivers (the dot of an "i", a comma's tail) belong to the line next to them
  for (let k = 0; k < lines.length && lines.length > 1; ) {
    const [a, b] = lines[k];
    if (b - a >= 5) { k++; continue; }
    const prevGap = k > 0 ? a - lines[k - 1][1] : Infinity, nextGap = k < lines.length - 1 ? lines[k + 1][0] - b : Infinity;
    if (prevGap <= nextGap) lines[k - 1][1] = b; else lines[k + 1][0] = a;
    lines.splice(k, 1);
    k = 0;
  }
  lines = lines.filter(([a, b]) => b - a >= 5);
  if (lines.length < 2) return [ink];
  return lines.map(([a, b]) => {
    const y0 = ink.y0 + a, y1 = ink.y0 + b;
    let x0 = ink.x1, x1 = ink.x0;
    for (let y = y0; y < y1; y++) for (let x = ink.x0; x < ink.x1; x++) {
      if (Math.abs(g[y * W + x] - ink.bg) > INK) { if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; }
    }
    return { ...ink, x0, x1, y0, y1 };
  });
}

/** Is there text ink on the vertical line x, within the rows of an ink box? */
function inkAt(g, W, x, ink) {
  for (let y = ink.y0; y < ink.y1; y++) {
    for (let dx = -1; dx <= 1; dx++) if (Math.abs(g[y * W + x + dx] - ink.bg) > INK) return true;
  }
  return false;
}

/** Median grey level inside a box (a black-filled rota cell is very dark). */
function median(g, W, x0, y0, x1, y1) {
  const hist = new Uint32Array(256);
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { hist[g[y * W + x]]++; n++; }
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n / 2) return v; }
  return 255;
}

/**
 * opts.merge (default true): join cells that have no border between them. The rota turns
 * this off - its coloured rows hide some borders, and every day must be read on its own.
 * opts.minColumns: how many columns a table needs before we believe it's the grid.
 * opts.steps: also split columns where the fill changes sharply with no line (see stepLines).
 */
export async function readGrid(buffer, { merge = true, minColumns = 8, steps = false } = {}) {
  const img = await sharp(buffer).rotate().toBuffer();
  const { data: g, info } = await sharp(img).greyscale().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  if (W < 300 || H < 60) throw new Error("This image is too small to read.");

  const { v, h } = lineScores(g, W, H);
  let vLines = peaks(v, 0.3);
  if (steps) vLines = [...vLines, ...stepLines(g, W, H, vLines)].sort((a, b) => a.from - b.from);
  const hLines = peaks(h, 0.3);
  const columns = bands(vLines, W, 12);
  const rowBands = bands(hLines, H, 12);
  if (columns.length < minColumns || rowBands.length < 2) {
    throw new Error("Couldn't find the table grid in this image. Make sure the screenshot shows the sheet with its cell borders.");
  }

  const rows = [];
  for (const rb of rowBands) {
    // merge neighbouring columns where this row has no border between them
    const cells = [];
    let cur = { c0: 0, c1: 0 };
    for (let c = 1; c < columns.length; c++) {
      const x = Math.round((columns[c - 1].b + columns[c].a) / 2);
      if (!merge || hasVBorder(g, W, x, rb.a + 2, rb.b - 2)) { cells.push(cur); cur = { c0: c, c1: c }; }
      else cur.c1 = c;
    }
    cells.push(cur);

    const out = [];
    const read = (c0, c1) => {
      const box = { x0: columns[c0].a, x1: columns[c1].b, y0: rb.a, y1: rb.b };
      const ink = findInk(g, W, box.x0 + 3, box.y0 + 3, box.x1 - 3, box.y1 - 3);
      if (ink && rb.b - rb.a < 20) ink.clip = { x0: box.x0 + 2, y0: box.y0 + 2, x1: box.x1 - 2, y1: box.y1 - 2 };
      const dark = median(g, W, box.x0 + 3, box.y0 + 3, box.x1 - 3, box.y1 - 3) < 70;
      return { col: c0, span: c1 - c0 + 1, box, ink, dark, text: ink ? null : "" };
    };
    for (const cell of cells) {
      const merged = read(cell.c0, cell.c1);
      if (merged.span === 1 || !merged.ink || cells.length <= 2) { out.push(merged); continue; }
      // In tall rows a faint border can be missed, which glues neighbouring cells together
      // ("Mona 27/11/2026", or the Agenda text landing in the Setup column). Text that really
      // runs across a column line is one cell; otherwise each column is read on its own.
      const crosses = [];
      for (let c = cell.c0 + 1; c <= cell.c1; c++) crosses.push(inkAt(g, W, Math.round((columns[c - 1].b + columns[c].a) / 2), merged.ink));
      if (crosses.some(Boolean)) { out.push(merged); continue; }
      for (let c = cell.c0; c <= cell.c1; c++) out.push(read(c, c));
    }
    rows.push({ band: rb, cells: out });
  }

  // OCR all non-empty cells (sequentially on one worker: keeps memory low)
  // A short cell with two lines of text ("Tom, Pablo, Jeet" over "Hospitality: Tom, Estefani")
  // is too short to be read as a block, and as a "single line" it comes out as gibberish: each
  // line is read on its own. Taller cells (paragraphs of notes) read better as a block.
  await Promise.all(rows.flatMap((r) => r.cells.filter((c) => c.text === null)
    .map(async (c) => {
      const short = c.ink.y1 - c.ink.y0 + 8 < 26; // what ocrCell would read as a single line
      const lines = short ? textLines(g, W, c.ink) : [c.ink];
      c.text = lines.length > 1
        ? (await Promise.all(lines.map((l) => ocrCell(img, W, H, l)))).filter(Boolean).join("\n")
        : await ocrCell(img, W, H, c.ink);
    })));

  const lastRowCut = H - rowBands.at(-1).b < 3 && hLines.length && hLines.at(-1).to < H - 4;
  return { columns, rows, width: W, height: H, lastRowCut };
}
