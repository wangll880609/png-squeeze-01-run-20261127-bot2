// png-squeeze-01: lossless PNG re-encoder. Node 22, built-ins only (fs, path, zlib).
// Strategy: decode the stored RGBA PNG, analyse (palette <=256 colours, grey, single
// transparent key), screen colour-type forms x per-row filter choices at zlib level 6,
// then re-compress the best candidates at level 9 (memLevel 9, default + filtered
// strategies) and keep the smallest file. Deterministic: fixed candidate order, no clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, createDeflate, constants } from 'node:zlib';

const W = 1280, H = 720;
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(b, s = 0, e = b.length) { let c = -1; for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(buf) {
  if (buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) throw new Error('bad signature');
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let plte = null, trns = null;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported png');
  const raw = inflateSync(Buffer.concat(idat));
  return { rgba: decodeRows(raw, width, height, colorType, plte, trns), width, height };
}

// Full decode with raw previous-row tracking (handles any colour type, bit depth 8).
function decodeRows(raw, width, height, ct, plte, trns) {
  const bpp = CHANNELS[ct];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  let prevRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const v = row[x];
      const l = x >= bpp ? cur[x - bpp] : 0;
      const u = prevRow[x];
      const ul = x >= bpp ? prevRow[x - bpp] : 0;
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = (v + l) & 255;
      else if (f === 2) r = (v + u) & 255;
      else if (f === 3) r = (v + ((l + u) >> 1)) & 255;
      else { const pa = l + u - ul, paa = Math.abs(pa - l), pbb = Math.abs(pa - u), pcc = Math.abs(pa - ul); r = (v + (paa <= pbb && paa <= pcc ? l : pbb <= pcc ? u : ul)) & 255; }
      cur[x] = r;
    }
    prevRow = cur;
    const o = y * width * 4;
    if (ct === 6) { rgba.set(cur, o); }
    else if (ct === 2) { for (let i = 0, d = o; i < width; i++, d += 4) { rgba[d] = cur[i * 3]; rgba[d + 1] = cur[i * 3 + 1]; rgba[d + 2] = cur[i * 3 + 2]; rgba[d + 3] = 255; } }
    else if (ct === 0) { for (let i = 0, d = o; i < width; i++, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[i]; rgba[d + 3] = 255; } }
    else if (ct === 4) { for (let i = 0, d = o; i < width; i++, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[i * 2]; rgba[d + 3] = cur[i * 2 + 1]; } }
    else if (ct === 3) {
      for (let i = 0, d = o; i < width; i++, d += 4) {
        const idx = cur[i];
        rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return rgba;
}

function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const v = cur[x];
    const l = x >= bpp ? cur[x - bpp] : 0;
    const u = prev ? prev[x] : 0;
    const ul = prev && x >= bpp ? prev[x - bpp] : 0;
    let r;
    if (t === 1) r = v - l;
    else if (t === 2) r = v - u;
    else if (t === 3) r = v - ((l + u) >> 1);
    else { const pa = l + u - ul, paa = Math.abs(pa - l), pbb = Math.abs(pa - u), pcc = Math.abs(pa - ul); r = v - (paa <= pbb && paa <= pcc ? l : pbb <= pcc ? u : ul); }
    out[x] = r & 255;
  }
}
function signedSum(row) { let s = 0; for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; } return s; }

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'pairs'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'pairs'] });
  return forms;
}

const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => { const r = new Uint8Array(stride + 1); r[0] = t; return r; });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        let n = 0; const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) { const pair = (row[i - 1] << 8) | row[i]; if (seen[pair] !== stamp + 1) { seen[pair] = stamp + 1; n++; } }
        stamp++;
        cost = n;
      } else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  b[8] = 8; b[9] = ct; b[10] = 0; b[11] = 0; b[12] = 0;
  return b;
}

// Compress with Z_SYNC_FLUSH every `rows` rows, forcing a fresh Huffman block per
// segment (block-splitting gain on heterogeneous screenshots, dictionary kept).
function flushCompress(data, rows, stride) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9 });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    const bounds = [];
    for (let y = rows; y < heightOf(data, stride); y += rows) bounds.push(y * stride);
    bounds.push(data.length);
    let i = 0, prev = 0;
    const step = () => {
      if (i >= bounds.length) { d.end(); return; }
      const end = bounds[i++];
      d.write(data.subarray(prev, end));
      prev = end;
      if (i < bounds.length) d.flush(constants.Z_SYNC_FLUSH, step);
      else d.end();
    };
    step();
  });
}
function heightOf(data, stride) { return data.length / stride; }

async function encodeOne(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every (form, filter) at zlib level 6, keep the best two distinct forms.
  const screened = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
      screened.push({ form, choice, data, z6: z, bytes: z.length + chunkBytes(form) });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  const finalists = [];
  for (const c of screened) {
    if (finalists.length >= 2) break;
    if (finalists.some((f) => f.form === c.form)) continue;
    finalists.push(c);
  }
  // Final: level 9, default + filtered strategies; the screened level-6 stream as a
  // floor (zlib level 9 can occasionally beat level 6 on nothing); brute filters for
  // the winning form; sync-flush block splits on large images.
  let best = null;
  const consider = (form, data, z) => {
    const bytes = z.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) best = { form, data, zlib: z, bytes };
  };
  for (let fi = 0; fi < finalists.length; fi++) {
    const c = finalists[fi];
    consider(c.form, c.data, c.z6);
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      consider(c.form, c.data, deflateSync(c.data, { level: 9, memLevel: 9, strategy }));
    }
    if (fi === 0 && c.form.colourType !== 3) {
      // Brute-force per-row filters, once, for the winning channel form only
      // (it never wins on palette forms).
      const bdata = filtered(c.form.samples, width, height, c.form.bpp, 'brute');
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        consider(c.form, bdata, deflateSync(bdata, { level: 9, memLevel: 9, strategy }));
      }
      if (c.data.length > 1000000) {
        const stride = width * c.form.bpp + 1;
        for (const rows of [64, 128]) consider(c.form, c.data, await flushCompress(c.data, rows, stride));
      }
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
async function main() {
  for (const id of readdirSync(I).sort()) {
    const { rgba, width, height } = decodePng(readFileSync(join(I, id, 'image.png')));
    if (width !== W || height !== H) throw new Error(`${id}: ${width}x${height}`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), await encodeOne(rgba, width, height));
  }
}
await main();
