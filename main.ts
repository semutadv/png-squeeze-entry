// png-squeeze: a lossless PNG re-encoder that hunts for the smallest legal encoding of each screenshot.
//
// For every input image the program decodes the pixels, studies them, and then races several lossless
// encodings against each other, keeping the smallest file:
//   * colour-model reduction when it is provably exact — an indexed palette when the image holds at
//     most 256 distinct RGBA colours, grey or grey+alpha when every pixel has r = g = b, plain RGB
//     when nothing is transparent, and RGB with a tRNS key when transparency is a single colour;
//   * a per-row filter search over all five PNG filters, scored by the signed-byte sum heuristic;
//   * zlib at level 9 under more than one strategy, the smallest stream winning.
// Only the chunks the reader accepts are emitted (IHDR, PLTE, tRNS, IDAT, IEND), each CRC correct, the
// IDAT data one zlib stream, bit depth always 8, never interlaced. The search effort is a pure function
// of the pixels, so two runs over the same set write byte-identical files.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: signature, chunk framing and CRC-32 (written from the spec).

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Frame one chunk: length, type, data, CRC over type+data. */
function frameChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** Assemble a whole PNG from [type, data] pairs. */
function assemblePng(chunks) {
  let total = SIG.length;
  const framed = chunks.map(([type, data]) => {
    const f = frameChunk(type, data);
    total += f.length;
    return f;
  });
  const out = new Uint8Array(total);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const f of framed) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth 8, always
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Input decoding. The contest's inputs are stored RGBA PNGs, but the decoder
// below reads any PNG of the accepted shapes and expands it to RGBA bytes,
// honouring tRNS exactly the way the PNG spec (and the contest's reader) do.

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG file's bytes to { width, height, rgba }, or null when unreadable. */
function decodeToRgba(bytes) {
  try {
    if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 8;
    let header = null;
    let palette = null;
    let trns = null;
    const idatParts = [];
    let ended = false;
    while (at < bytes.length && !ended) {
      if (at + 12 > bytes.length) return null;
      const len = view.getUint32(at);
      if (at + 12 + len > bytes.length) return null;
      const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
      const data = bytes.subarray(at + 8, at + 8 + len);
      at += 12 + len;
      if (type === 'IHDR') {
        header = {
          width: view.getUint32(at - len - 4),
          height: view.getUint32(at - len),
          depth: data[8],
          colourType: data[9],
          interlace: data[12],
        };
      } else if (type === 'PLTE') palette = data;
      else if (type === 'tRNS') trns = data;
      else if (type === 'IDAT') idatParts.push(data);
      else if (type === 'IEND') ended = true;
    }
    if (!header || !ended || idatParts.length === 0) return null;
    if (header.depth !== 8 || header.interlace !== 0 || !(header.colourType in CHANNELS)) return null;
    const { width, height, colourType } = header;
    const bpp = CHANNELS[colourType];
    const stride = width * bpp;
    const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), {
      maxOutputLength: height * (stride + 1) + 1,
    });
    if (raw.length !== height * (stride + 1)) return null;

    // Undo the per-row filters in place, top to bottom.
    const samples = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const ft = raw[y * (stride + 1)];
      const src = y * (stride + 1) + 1;
      const o = y * stride;
      const p = o - stride;
      if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
      else if (ft === 1) {
        for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      } else if (ft === 2) {
        for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      } else if (ft === 3) {
        for (let i = 0; i < stride; i++) {
          samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
        }
      } else if (ft === 4) {
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? samples[o + i - bpp] : 0;
          const b = y > 0 ? samples[p + i] : 0;
          const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
          samples[o + i] = raw[src + i] + paeth(a, b, c);
        }
      } else return null;
    }

    // Expand the samples to RGBA, applying tRNS where the format carries one.
    const n = width * height;
    const rgba = new Uint8Array(n * 4);
    if (colourType === 6) rgba.set(samples);
    else if (colourType === 4) {
      for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
        rgba[d + 3] = samples[s + 1];
      }
    } else if (colourType === 2) {
      const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
      for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
        rgba[d] = samples[s];
        rgba[d + 1] = samples[s + 1];
        rgba[d + 2] = samples[s + 2];
        rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
      }
    } else if (colourType === 0) {
      const key = trns ? trns[1] : -1;
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
        rgba[d + 3] = samples[i] === key ? 0 : 255;
      }
    } else {
      if (!palette) return null;
      const entries = palette.length / 3;
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        const e = samples[i];
        if (e >= entries) return null;
        rgba[d] = palette[e * 3];
        rgba[d + 1] = palette[e * 3 + 1];
        rgba[d + 2] = palette[e * 3 + 2];
        rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
      }
    }
    return { width, height, rgba };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pixel analysis: one pass that learns everything the reduction decisions
// need — whether alpha is uniformly opaque, whether transparency is binary,
// whether every pixel is grey, the distinct-colour census (kept only while a
// palette stays possible), and the colours that appear fully transparent.

function analyse(rgba) {
  const info = {
    opaque: true, // every alpha is 255
    binaryAlpha: true, // every alpha is 0 or 255
    grey: true, // every pixel has r = g = b
    colours: new Map(), // packed RGBA -> count, only while <= 256 distinct
    palettePossible: true,
    transparentRgb: new Set(), // packed RGB seen with alpha 0
    transparentKey: -1, // the single RGB usable as a tRNS key, when there is one
  };
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) {
      info.opaque = false;
      if (a !== 0) info.binaryAlpha = false;
    }
    if (r !== g || g !== b) info.grey = false;
    if (info.palettePossible) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = info.colours.get(key);
      if (seen === undefined) {
        if (info.colours.size >= 256) info.palettePossible = false;
        else info.colours.set(key, 1);
      } else info.colours.set(key, seen + 1);
    }
    if (a === 0) info.transparentRgb.add((r << 16) | (g << 8) | b);
  }
  // A tRNS key for RGB is exact only when transparency is binary, every
  // transparent pixel shares one RGB, and that RGB never shows while opaque.
  if (!info.opaque && info.binaryAlpha && info.transparentRgb.size === 1) {
    const [only] = info.transparentRgb;
    let clashes = false;
    for (let i = 0; i < rgba.length && !clashes; i += 4) {
      if (rgba[i + 3] === 255 && ((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) === only) clashes = true;
    }
    if (!clashes) info.transparentKey = only;
  }
  return info;
}

// ---------------------------------------------------------------------------
// Candidate forms. A form is the image re-expressed in one colour model, with
// the extra chunks that model needs and the filter choices worth screening
// for it. Every form is a faithful, lossless re-expression of the pixels —
// the analysis above proves it case by case. Screenshots reward restraint:
// rows often repeat verbatim across the screen, so unfiltered data (which
// keeps those repeats exact for the compressor) is always among the choices.

function buildForms(rgba, width, height, info) {
  const n = width * height;
  const forms = [];
  const lum = (r, g, b) => r * 299 + g * 587 + b * 114;

  if (info.palettePossible) {
    // Two palette orders race: opaque entries by frequency, and everything by
    // luminance. Translucent entries always lead, so tRNS stops right after
    // the last of them and stays short.
    const base = [...info.colours.entries()].map(([key, count]) => ({
      r: key >>> 24,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      count,
    }));
    const orders = [
      (x, y) => y.count - x.count || lum(x.r, x.g, x.b) - lum(y.r, y.g, y.b) || x.r - y.r || x.g - y.g || x.b - y.b,
      (x, y) => lum(x.r, x.g, x.b) - lum(y.r, y.g, y.b) || x.r - y.r || x.g - y.g || x.b - y.b,
    ];
    for (const order of orders) {
      const entries = [...base].sort((x, y) => {
        const xg = x.a < 255 ? 0 : 1;
        const yg = y.a < 255 ? 0 : 1;
        if (xg !== yg) return xg - yg;
        if (xg === 0 && x.a !== y.a) return x.a - y.a;
        return order(x, y);
      });
      const indexOf = new Map(entries.map((e, i) => [((e.r << 24) | (e.g << 16) | (e.b << 8) | e.a) >>> 0, i]));
      const samples = new Uint8Array(n);
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        samples[i] = indexOf.get(((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0);
      }
      const plte = new Uint8Array(entries.length * 3);
      entries.forEach((e, i) => {
        plte[i * 3] = e.r;
        plte[i * 3 + 1] = e.g;
        plte[i * 3 + 2] = e.b;
      });
      let trns = null;
      let lastAlpha = -1;
      entries.forEach((e, i) => {
        if (e.a < 255) lastAlpha = i;
      });
      if (lastAlpha >= 0) {
        trns = new Uint8Array(lastAlpha + 1);
        entries.forEach((e, i) => {
          if (i <= lastAlpha) trns[i] = e.a;
        });
      }
      forms.push({ colourType: 3, bpp: 1, samples, plte, trns, filters: [0, 'minsum', 'pairs'] });
    }
  }

  if (info.grey) {
    if (info.opaque || info.transparentKey >= 0) {
      const samples = new Uint8Array(n);
      for (let i = 0, p = 0; i < n; i++, p += 4) samples[i] = rgba[p];
      let trns = null;
      if (info.transparentKey >= 0) {
        trns = new Uint8Array(2);
        new DataView(trns.buffer).setUint16(0, info.transparentKey >> 16);
      }
      forms.push({ colourType: 0, bpp: 1, samples, plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
    } else {
      const samples = new Uint8Array(n * 2);
      for (let i = 0, p = 0, s = 0; i < n; i++, p += 4, s += 2) {
        samples[s] = rgba[p];
        samples[s + 1] = rgba[p + 3];
      }
      forms.push({ colourType: 4, bpp: 2, samples, plte: null, trns: null, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
    }
  } else if (info.opaque || info.transparentKey >= 0) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, p = 0, s = 0; i < n; i++, p += 4, s += 3) {
      samples[s] = rgba[p];
      samples[s + 1] = rgba[p + 1];
      samples[s + 2] = rgba[p + 2];
    }
    let trns = null;
    if (info.transparentKey >= 0) {
      trns = new Uint8Array(6);
      const v = new DataView(trns.buffer);
      v.setUint16(0, (info.transparentKey >> 16) & 0xff);
      v.setUint16(2, (info.transparentKey >> 8) & 0xff);
      v.setUint16(4, info.transparentKey & 0xff);
    }
    forms.push({ colourType: 2, bpp: 3, samples, plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
  } else {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
  }
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering. Rows are filtered with the five standard predictors; the choice
// per form is one fixed filter for every row, or an adaptive rule that picks
// per row: 'minsum', the least signed absolute sum of the filtered bytes (the
// heuristic the PNG spec suggests), or 'pairs', the fewest distinct adjacent
// byte pairs — a row of few distinct pairs is a row a dictionary compressor
// finds cheap, even when its bytes are not small.

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filter a whole image with one fixed filter type for every row. */
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRowInto(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

/**
 * Filter a whole image both adaptive ways in one pass: each row is run
 * through all five predictors once, and the two heuristics — least signed
 * sum, fewest distinct byte pairs — each pick their winner from the same
 * trials, so the pair of adaptive encodings costs one filtering, not two.
 */
function filterAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const byMinsum = new Uint8Array(height * (stride + 1));
  const byPairs = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const pairSeen = new Uint32Array(65536);
  let pairStamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestSum = Infinity;
    let sumType = 0;
    let bestPairs = Infinity;
    let pairType = 0;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      const s = signedSum(trials[t]);
      if (s < bestSum) {
        bestSum = s;
        sumType = t;
      }
      pairStamp++;
      let pairs = 0;
      const row = trials[t];
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (pairSeen[pair] !== pairStamp) {
          pairSeen[pair] = pairStamp;
          pairs++;
        }
      }
      if (pairs < bestPairs) {
        bestPairs = pairs;
        pairType = t;
      }
    }
    byMinsum.set(trials[sumType], y * (stride + 1) + 1);
    byMinsum[y * (stride + 1)] = sumType;
    byPairs.set(trials[pairType], y * (stride + 1) + 1);
    byPairs[y * (stride + 1)] = pairType;
  }
  return { minsum: byMinsum, pairs: byPairs };
}

// ---------------------------------------------------------------------------
// The race, in two stages. Screening: every (form, filter choice) is weighed
// by a fast zlib pass at level 6, PLTE and tRNS chunks counted in, the
// smallest first. Finals: the screen's winner — and its runner-up, when the
// screen was close, since a level-6 ranking can flip at level 9 — is written
// at level 9 under zlib's default strategy and, for filtered data, the
// filtered-data strategy too. The smallest whole file wins; the screen's own
// stream is also a finalist, so the result never loses to the screen.

function encodeSmallest(rgba, width, height) {
  const info = analyse(rgba);
  const forms = buildForms(rgba, width, height, info);
  const overhead = (form) =>
    8 + 25 + 12 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  // signature + IHDR chunk + IEND chunk, plus PLTE/tRNS chunks when present

  const screened = [];
  for (const form of forms) {
    const weigh = (choice, raw) => {
      const stream = deflateSync(raw, { level: 6, memLevel: 8, strategy: 0 });
      screened.push({ form, choice, raw, stream: new Uint8Array(stream), weight: stream.length + overhead(form) });
    };
    let adaptive = null;
    for (const choice of form.filters) {
      if (typeof choice === 'number') weigh(choice, filterFixed(form.samples, width, height, form.bpp, choice));
      else {
        if (adaptive === null) adaptive = filterAdaptive(form.samples, width, height, form.bpp);
        weigh(choice, adaptive[choice]);
      }
    }
  }
  screened.sort((x, y) => x.weight - y.weight);

  const build = (form, stream) => {
    const chunks = [['IHDR', ihdrData(width, height, form.colourType)]];
    if (form.plte) chunks.push(['PLTE', form.plte]);
    if (form.trns) chunks.push(['tRNS', form.trns]);
    chunks.push(['IDAT', stream]);
    chunks.push(['IEND', new Uint8Array(0)]);
    return assemblePng(chunks);
  };

  let best = build(screened[0].form, screened[0].stream);
  const finalists = [screened[0]];
  if (screened.length > 1 && screened[1].weight <= screened[0].weight * 1.02 + 64) finalists.push(screened[1]);
  for (const f of finalists) {
    for (const strategy of f.choice === 0 ? [0] : [0, 1]) {
      const stream = deflateSync(f.raw, { level: 9, strategy });
      const file = build(f.form, new Uint8Array(stream));
      if (file.length < best.length) best = file;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const source = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  const image = decodeToRgba(source);
  // An input this program cannot read is copied verbatim: the stored input is
  // itself a readable PNG, so the instance stays answered, if uncompressed.
  const answer = image === null ? source : encodeSmallest(image.rgba, image.width, image.height);
  writeFileSync(join(O, id, 'image.png'), answer);
}
