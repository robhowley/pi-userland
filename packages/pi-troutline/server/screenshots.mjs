/* global setTimeout, clearTimeout */
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { TextDecoder } from 'node:util';
import { inflateSync } from 'node:zlib';

export const SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const CAPTION_BYTES = 32 * 1024;
const BASE64_LIMIT = 4 * Math.ceil(SCREENSHOT_BYTES / 3);
const BODY_LIMIT = BASE64_LIMIT + 6 * CAPTION_BYTES + 1024;
const BODY_MS = 5000;

// Unlike ordinary text, stop reading on the first oversized chunk or at the
// wall-clock deadline. The caller closes the connection on an early response.
export function readScreenshotBody(req) {
  const declared = Number(req.headers['content-length'] ?? BODY_LIMIT);
  if (declared > BODY_LIMIT) return Promise.resolve(413);
  if (!Number.isSafeInteger(declared) || declared < 1) return Promise.resolve(400);
  return new Promise((resolve) => {
    const deadline = performance.now() + BODY_MS;
    let bytes;
    let length = 0;
    const timer = setTimeout(() => finish(408), BODY_MS);
    function finish(result) {
      clearTimeout(timer);
      req.pause();
      req.off('data', receive).off('end', end).off('close', abort);
      bytes = undefined;
      resolve(result);
    }
    function abort() {
      finish(400);
    }
    function receive(chunk) {
      if (performance.now() >= deadline) return finish(408);
      if (length + chunk.length > declared) return finish(413);
      bytes ??= Buffer.allocUnsafe(declared);
      chunk.copy(bytes, length);
      length += chunk.length;
    }
    function end() {
      if (performance.now() >= deadline) return finish(408);
      try {
        finish({
          body: JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(bytes?.subarray(0, length)),
          ),
        });
      } catch {
        finish(400);
      }
    }
    req.on('data', receive).once('end', end).once('close', abort).once('error', abort);
  });
}

export function parseScreenshot(image) {
  const { mimeType, data } = image ?? {};
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return;
  if (typeof data !== 'string' || !data.length || data.length > BASE64_LIMIT) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > SCREENSHOT_BYTES || bytes.toString('base64') !== data) return;
  if (mimeType === 'image/png' ? validPng(bytes) : validJpeg(bytes)) {
    return { type: /** @type {const} */ ('image'), mimeType, data };
  }
}

function dimensions(width, height) {
  return width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 12_000_000;
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// Node 20 does not have zlib.crc32.
const crcTable = Uint32Array.from({ length: 256 }, (_, c) => {
  for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  return c;
});
function crc32(bytes, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let width, height, depth, color, palette;
  let afterData = false;
  const compressed = [];
  for (let offset = 8, chunks = 0; offset + 12 <= bytes.length && chunks < 1024; chunks++) {
    const size = bytes.readUInt32BE(offset);
    const start = offset + 8;
    const end = start + size;
    if (end + 4 > bytes.length) return false;
    const name = bytes.toString('latin1', offset + 4, start);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name)) return false;
    if (crc32(bytes, offset + 4, end) !== bytes.readUInt32BE(end)) return false;
    if (!chunks && name !== 'IHDR') return false;
    if (compressed.length && name !== 'IDAT') afterData = true;
    switch (name) {
      case 'IHDR':
        if (chunks || size !== 13) return false;
        width = bytes.readUInt32BE(start);
        height = bytes.readUInt32BE(start + 4);
        depth = bytes[start + 8];
        color = bytes[start + 9];
        if (
          !dimensions(width, height) ||
          !PNG_CHANNELS[color] ||
          !(color === 0 || color === 3 ? [1, 2, 4, 8] : [8]).includes(depth) ||
          bytes[start + 10] ||
          bytes[start + 11] ||
          bytes[start + 12]
        )
          return false;
        break;
      case 'PLTE':
        if (
          palette ||
          compressed.length ||
          color === 0 ||
          color === 4 ||
          !size ||
          size % 3 ||
          size / 3 > (color === 3 ? 2 ** depth : 256)
        )
          return false;
        palette = true;
        break;
      case 'IDAT':
        if (afterData || (color === 3 && !palette)) return false;
        compressed.push(bytes.subarray(start, end));
        break;
      case 'IEND': {
        if (size || end + 4 !== bytes.length || !compressed.length) return false;
        // Check the bounded scanline stream, not just dimensions or a magic number.
        const row = 1 + Math.ceil((width * depth * PNG_CHANNELS[color]) / 8);
        const length = row * height;
        const input = Buffer.concat(compressed);
        try {
          const { buffer, engine } = inflateSync(input, { maxOutputLength: length, info: true });
          if (engine.bytesWritten !== input.length || buffer.length !== length) return false;
          for (let i = 0; i < length; i += row) if (buffer[i] > 4) return false;
          return true;
        } catch {
          return false;
        }
      }
      default:
        // Unknown critical chunks and animation are not still screenshots.
        if (name[0] < 'a' || ['acTL', 'fcTL', 'fdAT'].includes(name)) return false;
    }
    offset = end + 4;
  }
  return false;
}

// Walk both baseline and progressive JPEGs through EOI, including stuffed
// bytes and restart markers inside scans. This is not a JPEG pixel decoder.
function validJpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const components = new Map();
  const quant = new Set(),
    huffman = new Set(),
    seen = new Set();
  let frame,
    restart = false;
  for (let offset = 2, markers = 0; offset + 2 <= bytes.length && markers < 1024; markers++) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9)
      return offset === bytes.length && seen.size > 0 && seen.size === components.size;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    const start = offset + 2;
    const end = offset + length;
    if (length < 2 || end > bytes.length) return false;
    offset = end;
    if (marker === 0xc0 || marker === 0xc2) {
      const count = bytes[start + 5];
      if (
        frame ||
        ![1, 3].includes(count) ||
        length !== 8 + 3 * count ||
        bytes[start] !== 8 ||
        !dimensions(bytes.readUInt16BE(start + 3), bytes.readUInt16BE(start + 1))
      )
        return false;
      for (let i = start + 6; i < end; i += 3) {
        const h = bytes[i + 1] >> 4;
        const v = bytes[i + 1] & 15;
        if (components.has(bytes[i]) || h < 1 || h > 4 || v < 1 || v > 4 || bytes[i + 2] > 3)
          return false;
        components.set(bytes[i], bytes[i + 2]);
      }
      frame = marker;
    } else if (marker === 0xdb) {
      if (start === end) return false;
      for (let i = start; i < end; ) {
        const table = bytes[i++];
        const precision = table >> 4;
        if ((table & 15) > 3 || precision > 1 || i + (64 << precision) > end) return false;
        quant.add(table & 15);
        i += 64 << precision;
      }
    } else if (marker === 0xc4) {
      if (start === end) return false;
      for (let i = start; i < end; ) {
        const table = bytes[i++];
        if (table >> 4 > 1 || (table & 15) > 3 || i + 16 > end) return false;
        let symbols = 0,
          codes = 1;
        for (let n = 0; n < 16; n++) {
          const count = bytes[i++];
          symbols += count;
          codes = 2 * codes - count;
          if (codes <= 0) return false;
        }
        if (!symbols || symbols > 256 || i + symbols > end) return false;
        huffman.add(table);
        i += symbols;
      }
    } else if (marker === 0xdd) {
      if (length !== 4) return false;
      restart = bytes.readUInt16BE(start) > 0;
    } else if (marker === 0xda) {
      const count = bytes[start];
      if (!frame || !count || count > components.size || length !== 6 + 2 * count) return false;
      const ss = bytes[end - 3],
        se = bytes[end - 2];
      const ah = bytes[end - 1] >> 4,
        al = bytes[end - 1] & 15;
      if (
        frame === 0xc0
          ? ss !== 0 || se !== 63 || ah || al
          : ss > se ||
            se > 63 ||
            (ss === 0 ? se !== 0 : count !== 1) ||
            ah > 13 ||
            al > 13 ||
            (ah && ah !== al + 1)
      )
        return false;
      const scan = new Set();
      for (let i = start + 1; i < end - 3; i += 2) {
        const id = bytes[i];
        const dc = bytes[i + 1] >> 4,
          ac = bytes[i + 1] & 15;
        if (
          scan.has(id) ||
          !quant.has(components.get(id)) ||
          dc > 3 ||
          ac > 3 ||
          (ss === 0 && !ah && !huffman.has(dc)) ||
          (se > 0 && !huffman.has(16 + ac))
        )
          return false;
        scan.add(id);
        if (ss === 0 && !ah) seen.add(id);
      }
      let data = false;
      for (; offset < bytes.length; offset++) {
        if (bytes[offset] !== 0xff) {
          data = true;
          continue;
        }
        let next = offset + 1;
        while (bytes[next] === 0xff) next++;
        if (bytes[next] === 0 && next === offset + 1) data = true;
        else if (!(restart && bytes[next] >= 0xd0 && bytes[next] <= 0xd7)) break;
        offset = next;
      }
      if (!data) return false;
    } else if (marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) return false;
  }
  return false;
}
