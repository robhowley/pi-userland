#!/usr/bin/env node
/* global process, console */
import { foreground } from './board.mjs';
import { connectBoard, openFromCli } from './host-client.mjs';
delete process.env.PI_TROUTLINE_CWD_SUGGESTIONS; // Only the terminal extension supplies an effective settings snapshot.
const args = process.argv.slice(2);
const usage = `Usage: troutline [--hot-reload] [--portless] | troutline open [name]
--hot-reload  Rebuild and restart the foreground board when server or web source changes.
--portless    Print a https://troutline.local sign-in and add a private Unix socket for your proxy.`;
const flags = new Set(args);
try {
  if (!args.length) await foreground();
  else if (
    flags.size === args.length &&
    args.every((arg) => ['--hot-reload', '--portless'].includes(arg))
  ) {
    const portless = flags.has('--portless');
    if (flags.has('--hot-reload')) await (await import('./board-watch.mjs')).watchBoard(portless);
    else await foreground({ portless });
  } else if (args.length === 1 && ['--help', '-h'].includes(args[0])) console.log(usage);
  else if (args[0] === 'open' && args.length <= 2 && !args[1]?.startsWith('-')) {
    const cwd = process.cwd(),
      client = await connectBoard(cwd);
    try {
      console.log(await openFromCli(client, cwd, args[1]));
    } finally {
      await client.close();
    }
  } else {
    console.error(usage);
    process.exitCode = 2;
  }
} catch (error) {
  console.error('troutline:', error.message ?? error);
  process.exitCode = 1;
}
