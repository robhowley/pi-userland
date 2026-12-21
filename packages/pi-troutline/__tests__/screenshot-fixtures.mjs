import fs from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { rpcLauncher } from './harness.mjs';

// Two-by-two RGB pixels, generated offline with zlib (PNG) and cjpeg -progressive.
export const png = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC',
};
export const jpeg = {
  mimeType: 'image/jpeg',
  data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAAEBf/aAAwDAQACEAMQAAABowCZ/8QAFxAAAwEAAAAAAAAAAAAAAAAAAQIEA//aAAgBAQABBQKXNDJ//8QAFxEAAwEAAAAAAAAAAAAAAAAAAAECMv/aAAgBAwEBPwG9M//EABcRAAMBAAAAAAAAAAAAAAAAAAABAjL/2gAIAQIBAT8BrTP/xAAaEAACAgMAAAAAAAAAAAAAAAABAgADMkFh/9oACAEBAAY/AqSUXAa5P//EABYQAQEBAAAAAAAAAAAAAAAAAAEhAP/aAAgBAQABPyFIBXVFjf/aAAwDAQACAAMAAAAQD//EABYRAAMAAAAAAAAAAAAAAAAAAAABof/aAAgBAwEBPxC5n//EABYRAAMAAAAAAAAAAAAAAAAAAAABof/aAAgBAgEBPxCxn//EABYQAQEBAAAAAAAAAAAAAAAAAAERAP/aAAgBAQABPxB2L4Smis3/2Q==',
};

// Uncompressed scanlines produce an ordinary valid image with a >1 MiB RPC frame.
export function largePng() {
  const width = 640,
    height = 512;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const chunk = (name, data) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(name, 4);
    data.copy(bytes, 8);
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(4, -4)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, bytes.length - 4);
    return bytes;
  };
  return {
    mimeType: 'image/png',
    data: Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.alloc(height * (width * 3 + 1)), { level: 0 })),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64'),
  };
}

/** @param {Awaited<ReturnType<typeof import('./harness.mjs').setup>>} h */
export async function screenshotFixture(h) {
  const exe = path.join(h.root, 'worker');
  const gate = path.join(h.root, 'gate');
  const wire = path.join(h.root, 'wire');
  await fs.symlink(rpcLauncher, exe);
  await fs.writeFile(gate, 'ready');
  await fs.writeFile(wire, '');
  const configure = async (options = {}) => {
    const file = `${gate}.commands`;
    await fs.writeFile(
      `${file}.tmp`,
      JSON.stringify({ modelInput: ['text', 'image'], ...options }),
    );
    await fs.rename(`${file}.tmp`, file);
  };
  await configure();
  return {
    gate,
    wire,
    configure,
    options: {
      PI_TROUTLINE_PI: exe,
      TEST_RPC_GATE: gate,
      TEST_RPC_WIRE: wire,
      TEST_RPC_VERSION: '1.9.0',
    },
    records: async () =>
      (await fs.readFile(wire, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}
