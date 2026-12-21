#!/usr/bin/env node
// Real, short-lived Pi stand-in. Every process also has a safety exit deadline.
const fs = require('node:fs');
const { spawn } = require('node:child_process');

if (process.argv[2] === '--descendant') {
  const [, , , path, behavior] = process.argv;
  process.on('SIGTERM', () => {
    fs.writeFileSync(path + '.descendant.term', 'TERM');
    if (behavior !== 'ignore') process.exit(0);
  });
  fs.writeFileSync(path + '.descendant.ready', String(process.pid));
  setInterval(() => {
    if (fs.existsSync(path + '.release')) process.exit(0);
  }, 10);
  setTimeout(() => process.exit(0), 20000);
} else {
  const {
    path,
    behavior,
    descendant,
    detached = false,
    exitCode = 0,
  } = JSON.parse(fs.readFileSync(0, 'utf8'));
  process.on('SIGTERM', () => {
    fs.writeFileSync(path + '.term', 'TERM');
    if (behavior !== 'ignore') process.exit(0);
  });
  let child;
  if (descendant) {
    child = spawn(process.execPath, [__filename, '--descendant', path, descendant], {
      stdio: 'ignore',
      detached,
    });
    child.unref();
  }
  const ready = setInterval(() => {
    if (child && !fs.existsSync(path + '.descendant.ready')) return;
    clearInterval(ready);
    fs.writeSync(1, 'worker ready\n');
    fs.writeFileSync(path + '.ready.tmp', JSON.stringify({ pid: process.pid, child: child?.pid }));
    fs.renameSync(path + '.ready.tmp', path + '.ready');
  }, 10);
  setInterval(() => {
    if (fs.existsSync(path + '.release')) process.exit(exitCode);
  }, 10);
  setTimeout(() => process.exit(0), 20000);
}
