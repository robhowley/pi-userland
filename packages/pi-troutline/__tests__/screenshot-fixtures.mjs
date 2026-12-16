import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Two-by-two RGB pixels, generated offline with zlib (PNG) and cjpeg -progressive.
export const png = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC',
};
export const jpeg = {
  mimeType: 'image/jpeg',
  data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAAEBf/aAAwDAQACEAMQAAABowCZ/8QAFxAAAwEAAAAAAAAAAAAAAAAAAQIEA//aAAgBAQABBQKXNDJ//8QAFxEAAwEAAAAAAAAAAAAAAAAAAAECMv/aAAgBAwEBPwG9M//EABcRAAMBAAAAAAAAAAAAAAAAAAABAjL/2gAIAQIBAT8BrTP/xAAaEAACAgMAAAAAAAAAAAAAAAABAgADMkFh/9oACAEBAAY/AqSUXAa5P//EABYQAQEBAAAAAAAAAAAAAAAAAAEhAP/aAAgBAQABPyFIBXVFjf/aAAwDAQACAAMAAAAQD//EABYRAAMAAAAAAAAAAAAAAAAAAAABof/aAAgBAwEBPxC5n//EABYRAAMAAAAAAAAAAAAAAAAAAAABof/aAAgBAgEBPxCxn//EABYQAQEBAAAAAAAAAAAAAAAAAAERAP/aAAgBAQABPxB2L4Smis3/2Q==',
};

/** @param {Awaited<ReturnType<typeof import('./harness.mjs').setup>>} h */
export async function screenshotFixture(h) {
  const exe = path.join(h.root, 'worker');
  const gate = path.join(h.root, 'gate');
  const wire = path.join(h.root, 'wire');
  const fixture = fileURLToPath(new URL('./rpc-fixture.mjs', import.meta.url));
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await fs.writeFile(gate, 'ready');
  await fs.writeFile(wire, '');
  const configure = (options = {}) =>
    fs.writeFile(`${gate}.commands`, JSON.stringify({ modelInput: ['text', 'image'], ...options }));
  await configure();
  return {
    gate,
    wire,
    configure,
    options: {
      PI_TROUTLINE_SCREENSHOTS: '1',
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
