/* global process */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default function terminalAbortProof(pi) {
  pi.on('message_update', ({ assistantMessageEvent: event }, ctx) => {
    if (event.type !== 'text_delta' || event.delta !== 'review:') return;
    ctx.signal.addEventListener(
      'abort',
      () => writeFileSync(join(process.env.TMPDIR, 'terminal-aborted'), ''),
      { once: true },
    );
    writeFileSync(join(process.env.TMPDIR, 'terminal-streaming'), '');
  });
}
