import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { guardBoardFetch } from './board-fetch.cjs';
import { alive, cliScript, harness, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';

test.each([
  { file: 'server/board.mjs', ephemeral: false },
  { file: 'web/main.js', ephemeral: true },
])(
  '--hot-reload restarts after editing $file and keeps its port and store',
  async ({ file, ephemeral }) => {
    await setupBoard(cliScript);
    const pkg = path.dirname(path.dirname(cliScript));
    await fs.symlink(path.join(pkg, 'node_modules'), path.join(harness.root, 'node_modules'));
    for (const dir of ['server', 'web'])
      await fs.cp(path.join(pkg, dir), path.join(harness.root, dir), { recursive: true });

    await harness.releasePort();
    const proc = harness.launch(
      process.execPath,
      [path.join(harness.root, 'server/cli.mjs'), '--hot-reload'],
      {
        TEST_BOARD_SCRIPT: path.join(harness.root, 'server/board-watch.mjs'),
        PI_TROUTLINE_PORT: ephemeral ? '0' : harness.env.PI_TROUTLINE_PORT,
      },
    );
    let stdout = '';
    proc.child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    const invite = (generation: number) =>
      waitFor(
        () => {
          if (proc.child.exitCode !== null) throw Error('Board exited: ' + proc.stderr());
          const links = stdout.matchAll(
            /^Troutline: (http:\/\/127\.0\.0\.1:\d+\/_chord\/invite#\S+)/gm,
          );
          const link = [...links][generation - 1]?.[1];
          return link && new URL(link);
        },
        'board sign-in ' + generation,
        7000,
      );
    const pid = async () => Number(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8'));
    try {
      const first = await invite(1);
      if (!ephemeral) expect(first.origin).toBe(harness.url);
      const oldPid = await pid();
      expect(oldPid).not.toBe(proc.child.pid);
      const ownerTokenFile = path.join(harness.env.PI_TROUTLINE_DIR, 'owner-token');
      const owner = await fs.readFile(ownerTokenFile, 'utf8');
      const home = new URL('/', first);
      const fetchBoard = guardBoardFetch(first.origin, harness.env.TEST_BOARD_TOKEN);
      const fetchText = async (url: URL) => {
        const res = await fetchBoard(url, {
          headers: { Authorization: 'Bearer ' + owner.trim() },
          signal: AbortSignal.timeout(2000),
        });
        const text = await res.text();
        expect(res.status).toBe(200);
        return text;
      };
      const base = (page: string) => {
        const script = /src="([^"]+\/base\.[a-f\d]+\.js)"/.exec(page)?.[1];
        expect(script).toBeTruthy();
        return new URL(script!, home);
      };
      const before = await fetchText(home);
      const target = path.join(harness.root, file);
      const script = await fs.readFile(target, 'utf8');
      const marker = 'troutline-watch-rebuilt-from-edited-source';
      await fs.writeFile(
        target + '.save',
        file === 'web/main.js'
          ? script + `\nglobalThis.troutlineWatchMarker = '${marker}';\n`
          : script.replace('<title>troutline', '<title>reloaded'),
      );
      await fs.rename(target + '.save', target);

      const next = await invite(2);
      const nextPid = await pid();
      expect(nextPid).not.toBe(oldPid);
      expect(alive(oldPid)).toBe(false);
      expect(next.origin).toBe(first.origin);
      expect(await fs.readFile(ownerTokenFile, 'utf8')).toBe(owner);
      const after = await fetchText(home);
      if (file === 'web/main.js') {
        expect(base(after).href).not.toBe(base(before).href);
        expect(await fetchText(base(after))).toContain(marker);
      } else {
        expect(before).toContain('<title>troutline</title>');
        expect(after).toContain('<title>reloaded</title>');
      }
      await fs.writeFile(path.join(harness.env.PI_TROUTLINE_DIR, 'owned-data.json'), '{}');
      await delay(650);
      expect(await pid()).toBe(nextPid);
      expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
        `127.0.0.1:${ephemeral ? '0' : first.port}\n127.0.0.1:${first.port}\n`,
      );
      proc.child.kill('SIGTERM');
      expect(await proc.closed, proc.stderr()).toBe(0);
      expect(alive(nextPid)).toBe(false);
      await expect(fetchBoard(home, { signal: AbortSignal.timeout(2000) })).rejects.toMatchObject({
        code: 'ECONNREFUSED',
      });
    } finally {
      proc.child.kill('SIGTERM');
      await proc.closed;
    }
  },
  14000,
);
