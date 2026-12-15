#!/usr/bin/env node
/* global process, console */

const args = process.argv.slice(2);
const usage = 'Usage: troutline [--help|-h]\nStart the troutline board in the current directory.';

if (args.length === 0) {
  await import(process.env.PI_TROUTLINE_HOT_RELOAD === '1' ? './board-watch.mjs' : './board.mjs');
} else if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(usage);
} else {
  console.error(`troutline: unexpected arguments\n${usage}`);
  process.exitCode = 2;
}
