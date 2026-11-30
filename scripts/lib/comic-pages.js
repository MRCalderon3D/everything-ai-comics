'use strict';
/**
 * The pages of a finished comic, from the files a person has: a PDF, a CBZ
 * (or any ZIP of images), or the page images themselves. Zero dependencies.
 *
 * extractPages(buffer, name) returns the page images in reading order, each
 * as { format: 'png'|'jpeg'|'webp', data: Buffer, width, height, source }.
 *
 * - PDF: one image per page, the largest image the page draws (a comic PDF
 *   is a picture per page). It reads the page tree, so the order is the
 *   PDF's. Supported image encodings: DCTDecode (the JPEG is kept as it is),
 *   FlateDecode with or without a PNG predictor, ASCII85Decode and
 *   ASCIIHexDecode in front of either, 8-bit DeviceRGB, DeviceGray, ICCBased
 *   and Indexed colour. A PDF that keeps its objects in compressed object
 *   streams, or draws its pages as vector art or scanned bilevel images
 *   (JBIG2, CCITT), is refused with a message that asks for images or a CBZ.
 * - CBZ / ZIP: every PNG, JPEG or WebP entry, in natural name order
 *   (2.png before 10.png), skipping folders and macOS metadata.
 * - An image file: itself.
 *
 * cropImage(page, box) cuts a region out of a PNG page (box in fractions of
 * the page, from the top-left corner) and returns a PNG. JPEG and WebP pages
 * return null: there is no decoder for them here, and the caller keeps the
 * whole page instead.
 */

const zlib = require('zlib');
const path = require('path');
const png = require('./png');
const { readZip } = require('./zip');
const { imageInfo } = require('./image-info');

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp'];

function importError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// --- natural order ----------------------------------------------------------------------

function naturalCompare(a, b) {
  const re = /(\d+)|(\D+)/g;
  const pa = String(a).toLowerCase().match(re) || [];
  const pb = String(b).toLowerCase().match(re) || [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y) || x.length - y.length;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

// --- images -----------------------------------------------------------------------------

function pageOf(data, source) {
  const info = imageInfo(data);
  return { format: info.format, data, width: info.width, height: info.height, source };
}

// --- ZIP / CBZ --------------------------------------------------------------------------

function zipPages(buffer, name) {
  let entries;
  try {
    entries = readZip(buffer);
  } catch (err) {
    throw importError('archive_unreadable', `${name} could not be read as a CBZ or ZIP archive: ${err.message}`);
  }
  const images = entries
    .filter((e) => !e.name.endsWith('/'))
    .filter((e) => !/(^|\/)(__MACOSX|\.)/.test(e.name))
    .filter((e) => IMAGE_EXT.includes(path.posix.extname(e.name).toLowerCase()))
    .sort((a, b) => naturalCompare(a.name, b.name));
  if (!images.length) throw importError('no_pages_found', `${name} holds no PNG, JPEG or WebP pages.`);
  return images.map((e) => {
    try {
      return pageOf(e.data, `${name}:${e.name}`);
    } catch (err) {
      throw importError('page_unreadable', `${name}: ${e.name} is not a readable image (${err.message}).`);
    }
  });
}

// --- PDF --------------------------------------------------------------------------------

/** A small reader for PDF objects: dictionaries, arrays, names, numbers, strings, references. */
class PdfParser {
  constructor(text, pos = 0) {
    this.s = text;
    this.i = pos;
  }

  skip() {
    const s = this.s;
    for (;;) {
      while (this.i < s.length && /[\0\t\n\f\r ]/.test(s[this.i])) this.i++;
      if (s[this.i] === '%') {
        while (this.i < s.length && s[this.i] !== '\n' && s[this.i] !== '\r') this.i++;
        continue;
      }
      return;
    }
  }

  value() {
    this.skip();
    const s = this.s;
    const c = s[this.i];
    if (c === '<' && s[this.i + 1] === '<') return this.dict();
    if (c === '<') {
      const end = s.indexOf('>', this.i);
      const hex = s.slice(this.i + 1, end);
      this.i = end + 1;
      return { str: Buffer.from(hex.replace(/\s+/g, ''), 'hex').toString('latin1') };
    }
    if (c === '[') {
      this.i++;
      const out = [];
      for (;;) {
        this.skip();
        if (s[this.i] === ']') {
          this.i++;
          return out;
        }
        if (this.i >= s.length) throw new Error('unterminated array');
        out.push(this.value());
      }
    }
    if (c === '(') return { str: this.literal() };
    if (c === '/') {
      this.i++;
      const m = /^[^\0\t\n\f\r ()<>[\]{}/%]*/.exec(s.slice(this.i, this.i + 256));
      this.i += m[0].length;
      return { name: m[0].replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    const num = /^[+-]?(\d+\.?\d*|\.\d+)/.exec(s.slice(this.i, this.i + 64));
    if (num) {
      this.i += num[0].length;
      // "n g R" is a reference.
      const ref = /^\s+(\d+)\s+R(?![A-Za-z])/.exec(s.slice(this.i, this.i + 32));
      if (ref && /^\d+$/.test(num[0])) {
        this.i += ref[0].length;
        return { ref: Number(num[0]) };
      }
      return Number(num[0]);
    }
    const word = /^[A-Za-z]+/.exec(s.slice(this.i, this.i + 16));
    if (word) {
      this.i += word[0].length;
      if (word[0] === 'true') return true;
      if (word[0] === 'false') return false;
      return null;
    }
    throw new Error(`unexpected "${c}" at ${this.i}`);
  }

  literal() {
    const s = this.s;
    let depth = 0;
    let out = '';
    this.i++;
    for (; this.i < s.length; this.i++) {
      const c = s[this.i];
      if (c === '\\') {
        out += s[++this.i];
        continue;
      }
      if (c === '(') depth++;
      if (c === ')') {
        if (depth === 0) {
          this.i++;
          return out;
        }
        depth--;
      }
      out += c;
    }
    throw new Error('unterminated string');
  }

  dict() {
    const s = this.s;
    this.i += 2;
    const out = {};
    for (;;) {
      this.skip();
      if (s[this.i] === '>' && s[this.i + 1] === '>') {
        this.i += 2;
        return out;
      }
      if (this.i >= s.length) throw new Error('unterminated dictionary');
      const key = this.value();
      if (!key || typeof key.name !== 'string') throw new Error(`dictionary key expected at ${this.i}`);
      out[key.name] = this.value();
    }
  }
}

/** Every "n g obj" in the file: its value, and its stream bytes when it has one. */
function pdfObjects(buffer) {
  const text = buffer.toString('latin1');
  const objects = new Map();
  const re = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(text))) {
    const num = Number(m[1]);
    const parser = new PdfParser(text, m.index + m[0].length);
    let value;
    try {
      value = parser.value();
    } catch (err) {
      continue;
    }
    const entry = { value, stream: null };
    parser.skip();
    if (text.startsWith('stream', parser.i)) {
      let start = parser.i + 6;
      if (text[start] === '\r') start++;
      if (text[start] === '\n') start++;
      entry.streamStart = start;
    }
    objects.set(num, entry); // a later definition (incremental update) wins
    re.lastIndex = parser.i;
  }
  const resolve = (v) => {
    let guard = 0;
    while (v && typeof v === 'object' && typeof v.ref === 'number' && guard++ < 32) {
      const entry = objects.get(v.ref);
      v = entry ? entry.value : null;
    }
    return v;
  };
  const streamOf = (num) => {
    const entry = objects.get(num);
    if (!entry || entry.streamStart == null) return null;
    if (!entry.stream) {
      const length = resolve(entry.value.Length);
      let end = typeof length === 'number' ? entry.streamStart + length : -1;
      if (end < 0 || end > buffer.length || !text.startsWith('endstream', skipWs(text, end))) {
        end = text.indexOf('endstream', entry.streamStart);
        while (end > entry.streamStart && /[\r\n]/.test(text[end - 1])) end--;
      }
      entry.stream = buffer.subarray(entry.streamStart, end);
    }
    return entry.stream;
  };
  return { objects, resolve, streamOf, text };
}

function skipWs(text, i) {
  while (i < text.length && /[\0\t\n\f\r ]/.test(text[i])) i++;
  return i;
}

function ascii85(data) {
  const s = data.toString('latin1').replace(/\s+/g, '').replace(/^<~/, '');
  const end = s.indexOf('~>');
  const body = end === -1 ? s : s.slice(0, end);
  const out = [];
  let group = [];
  for (const ch of body) {
    if (ch === 'z' && !group.length) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      let v = 0;
      for (const d of group) v = v * 85 + d;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const d of group) v = v * 85 + d;
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n - 1));
  }
  return Buffer.from(out);
}

function asciiHex(data) {
  const s = data.toString('latin1').replace(/\s+/g, '');
  const end = s.indexOf('>');
  let hex = end === -1 ? s : s.slice(0, end);
  if (hex.length % 2) hex += '0';
  return Buffer.from(hex, 'hex');
}

function asList(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Channels and, for Indexed, the palette of an image's colour space. */
function colorSpaceOf(pdf, cs) {
  cs = pdf.resolve(cs);
  const name = cs && cs.name ? cs.name : Array.isArray(cs) && cs[0] && cs[0].name;
  if (name === 'DeviceRGB' || name === 'CalRGB') return { channels: 3 };
  if (name === 'DeviceGray' || name === 'CalGray') return { channels: 1 };
  if (name === 'DeviceCMYK') return { channels: 4 };
  if (name === 'ICCBased') {
    const ref = cs[1];
    const dict = pdf.resolve(ref) || {};
    const n = pdf.resolve(dict.N);
    return { channels: n === 1 || n === 3 || n === 4 ? n : 3 };
  }
  if (name === 'Indexed') {
    const base = colorSpaceOf(pdf, cs[1]);
    const lookup = cs[3];
    let table;
    if (lookup && lookup.str !== undefined) table = Buffer.from(lookup.str, 'latin1');
    else if (lookup && typeof lookup.ref === 'number') table = decodeStream(pdf, lookup.ref, true).data;
    if (!table || base.channels !== 3) return null;
    const palette = [];
    for (let k = 0; k + 2 < table.length; k += 3) palette.push([table[k], table[k + 1], table[k + 2]]);
    return { channels: 1, palette };
  }
  return null;
}

/**
 * The bytes of a stream object after its filters. A stream that ends in
 * DCTDecode returns its JPEG bytes ({ jpeg: true }); one with a PNG
 * predictor returns the still-compressed data ({ predicted }) so it can be
 * wrapped as a PNG without decoding.
 */
function decodeStream(pdf, num, fully) {
  const entry = pdf.objects.get(num);
  const dict = entry.value || {};
  let data = pdf.streamOf(num);
  const filters = asList(pdf.resolve(dict.Filter)).map((f) => f && f.name);
  const params = asList(pdf.resolve(dict.DecodeParms)).map((p) => pdf.resolve(p));
  for (let k = 0; k < filters.length; k++) {
    const f = filters[k];
    if (f === 'ASCII85Decode' || f === 'A85') data = ascii85(data);
    else if (f === 'ASCIIHexDecode' || f === 'AHx') data = asciiHex(data);
    else if (f === 'FlateDecode' || f === 'Fl') {
      const p = params[k] || {};
      const predictor = pdf.resolve(p.Predictor) || 1;
      if (predictor >= 10 && !fully && k === filters.length - 1) return { data, predicted: p };
      data = zlib.inflateSync(data);
      if (predictor >= 10) data = unpredict(data, p, pdf);
      else if (predictor !== 1) throw importError('pdf_unsupported', `a TIFF predictor (${predictor}) is not supported`);
    } else if (f === 'DCTDecode' || f === 'DCT') {
      if (k !== filters.length - 1) throw importError('pdf_unsupported', 'DCTDecode followed by another filter is not supported');
      return { data, jpeg: true };
    } else {
      throw importError('pdf_unsupported', `the ${f} image encoding is not supported`);
    }
  }
  return { data };
}

/** Undo PNG row predictors (Predictor 10 to 15). */
function unpredict(data, p, pdf) {
  const colors = pdf.resolve(p.Colors) || 1;
  const bpc = pdf.resolve(p.BitsPerComponent) || 8;
  const columns = pdf.resolve(p.Columns) || 1;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBytes = Math.ceil((colors * bpc * columns) / 8);
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = Buffer.alloc(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowBytes + 1)];
    const src = r * (rowBytes + 1) + 1;
    const dst = r * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = data[src + x];
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = r ? out[dst - rowBytes + x] : 0;
      const c = r && x >= bpp ? out[dst - rowBytes + x - bpp] : 0;
      let v;
      if (type === 0) v = raw;
      else if (type === 1) v = raw + a;
      else if (type === 2) v = raw + b;
      else if (type === 3) v = raw + ((a + b) >> 1);
      else {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[dst + x] = v & 255;
    }
  }
  return out;
}

/** The image XObjects a page (or a form it draws) uses, as object numbers. */
function pageImages(pdf, page, depth = 0) {
  const found = [];
  let res = pdf.resolve(page.Resources);
  let node = page;
  let guard = 0;
  while (!res && node && node.Parent && guard++ < 32) {
    node = pdf.resolve(node.Parent);
    res = node ? pdf.resolve(node.Resources) : null;
  }
  const xobjects = res ? pdf.resolve(res.XObject) : null;
  if (!xobjects) return found;
  for (const key of Object.keys(xobjects)) {
    const ref = xobjects[key];
    if (!ref || typeof ref.ref !== 'number') continue;
    const dict = pdf.resolve(ref) || {};
    const subtype = pdf.resolve(dict.Subtype);
    if (subtype && subtype.name === 'Image') found.push(ref.ref);
    else if (subtype && subtype.name === 'Form' && depth < 3) found.push(...pageImages(pdf, dict, depth + 1));
  }
  return found;
}

function imageFromObject(pdf, num, label) {
  const dict = pdf.objects.get(num).value;
  const width = pdf.resolve(dict.Width);
  const height = pdf.resolve(dict.Height);
  const bpc = pdf.resolve(dict.BitsPerComponent) || 8;
  const decoded = decodeStream(pdf, num, false);
  if (decoded.jpeg) return pageOf(Buffer.from(decoded.data), label);
  const cs = colorSpaceOf(pdf, dict.ColorSpace);
  if (!cs || cs.channels === 4) throw importError('pdf_unsupported', `${label}: its colour space is not supported`);
  if (bpc !== 8) throw importError('pdf_unsupported', `${label}: ${bpc}-bit images are not supported`);
  if (decoded.predicted && !cs.palette) {
    // The stream is already PNG image data: wrap it in a PNG file as it is.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = cs.channels === 3 ? 2 : 0;
    const { crc32 } = require('./crc32');
    const chunk = (type, data) => {
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(data.length, 0);
      const tail = Buffer.alloc(4);
      tail.writeUInt32BE(crc32(body), 0);
      return Buffer.concat([head, body, tail]);
    };
    const file = Buffer.concat([png.SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', Buffer.from(decoded.data)), chunk('IEND', Buffer.alloc(0))]);
    return pageOf(file, label);
  }
  let samples = decoded.predicted ? unpredict(zlib.inflateSync(decoded.data), decoded.predicted, pdf) : decoded.data;
  const expected = width * height * cs.channels;
  if (samples.length < expected) throw importError('pdf_unsupported', `${label}: the image data is shorter than its size says`);
  samples = samples.subarray(0, expected);
  const file = cs.palette
    ? png.encode({ width, height, data: samples, colorType: 'palette', palette: cs.palette, level: 6 })
    : png.encode({ width, height, data: samples, colorType: cs.channels === 3 ? 'rgb' : 'grey', level: 6 });
  return pageOf(file, label);
}

function pdfPages(buffer, name) {
  const pdf = pdfObjects(buffer);
  if (!pdf.objects.size) throw importError('pdf_unreadable', `${name} is not a PDF this importer can read.`);
  // The page tree, from the catalog. A PDF whose objects sit in object streams has no plain catalog here.
  let catalog = null;
  for (const entry of pdf.objects.values()) {
    const t = entry.value && entry.value.Type;
    if (t && t.name === 'Catalog') catalog = entry.value;
  }
  if (!catalog) {
    throw importError('pdf_unsupported', `${name} keeps its pages in compressed object streams, which this importer cannot read. Export the pages as images or a CBZ instead.`);
  }
  const pages = [];
  const walk = (node, depth) => {
    node = pdf.resolve(node);
    if (!node || depth > 64) return;
    const t = node.Type && node.Type.name;
    if (t === 'Pages' || Array.isArray(pdf.resolve(node.Kids))) {
      for (const kid of pdf.resolve(node.Kids) || []) walk(kid, depth + 1);
    } else {
      pages.push(node);
    }
  };
  walk(catalog.Pages, 0);
  if (!pages.length) throw importError('no_pages_found', `${name} has no pages.`);
  return pages.map((page, index) => {
    const label = `${name} page ${index + 1}`;
    const images = pageImages(pdf, page);
    if (!images.length) {
      throw importError('pdf_unsupported', `${label} draws no image (vector art or text only). Export the pages as images or a CBZ instead.`);
    }
    const area = (num) => {
      const d = pdf.objects.get(num).value;
      return (pdf.resolve(d.Width) || 0) * (pdf.resolve(d.Height) || 0);
    };
    const biggest = images.sort((a, b) => area(b) - area(a))[0];
    try {
      return imageFromObject(pdf, biggest, label);
    } catch (err) {
      if (err.code) throw err;
      throw importError('pdf_unsupported', `${label}: its image could not be read (${err.message}). Export the pages as images or a CBZ instead.`);
    }
  });
}

// --- public -----------------------------------------------------------------------------

/**
 * @param {Buffer} buffer the file
 * @param {string} name its file name (the extension decides how it is read)
 * @returns {Array<{format, data, width, height, source}>}
 */
function extractPages(buffer, name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.pdf' || buffer.subarray(0, 5).toString('latin1') === '%PDF-') return pdfPages(buffer, name);
  if (ext === '.cbz' || ext === '.zip') return zipPages(buffer, name);
  if (IMAGE_EXT.includes(ext)) return [pageOf(buffer, name)];
  throw importError('unsupported_file', `${name}: a comic is imported from a PDF, a CBZ or ZIP of images, or PNG, JPEG or WebP pages.`);
}

/**
 * Cut a region out of a PNG page.
 * @param {{format: string, data: Buffer}} page
 * @param {{x:number, y:number, w:number, h:number}} box fractions of the page
 * @returns {Buffer|null} a PNG, or null when the page is not a PNG or the box is empty
 */
function cropImage(page, box) {
  if (!page || page.format !== 'png' || !box) return null;
  const decoded = png.decode(page.data);
  const { width, height, channels } = decoded;
  const clamp = (v) => Math.min(1, Math.max(0, Number(v) || 0));
  const x0 = Math.floor(clamp(box.x) * width);
  const y0 = Math.floor(clamp(box.y) * height);
  const x1 = Math.ceil(clamp(clamp(box.x) + clamp(box.w)) * width);
  const y1 = Math.ceil(clamp(clamp(box.y) + clamp(box.h)) * height);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 8 || h < 8) return null;
  const out = Buffer.alloc(w * h * channels);
  for (let row = 0; row < h; row++) {
    const from = ((y0 + row) * width + x0) * channels;
    decoded.data.copy(out, row * w * channels, from, from + w * channels);
  }
  const colorType = { 1: 'grey', 2: 'grey-alpha', 3: 'rgb', 4: 'rgba' }[channels];
  return png.encode({ width: w, height: h, data: out, colorType, level: 6 });
}

module.exports = { extractPages, cropImage, naturalCompare, IMAGE_EXT };
