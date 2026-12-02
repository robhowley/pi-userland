import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./structured-return-changed.sh', import.meta.url));

test('native path detection across PR and push history', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'native-ci-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const detect = (event, base, head) =>
    execFileSync('bash', [script], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, EVENT_NAME: event, BASE: base, HEAD: head },
    }).trim();
  const commit = (file, content) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
    git('add', '.');
    git('commit', '-qm', content);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q');
    git('config', 'user.name', 'CI Test');
    git('config', 'user.email', 'ci@example.invalid');
    const base = commit('README.md', 'base');
    const unrelated = commit('packages/other/index.ts', 'unrelated');
    const native = commit('packages/pi-structured-return/native/source.rs', 'native');
    const final = commit('README.md', 'later');
    for (const event of ['push', 'pull_request']) {
      assert.equal(detect(event, base, unrelated), 'native=false');
      assert.equal(detect(event, base, final), 'native=true');
      assert.equal(detect(event, native, final), 'native=false');
      assert.equal(detect(event, '0'.repeat(40), final), 'native=true');
      assert.equal(detect(event, 'missing', final), 'native=true');
    }
    // Base-branch-only native changes must not count as PR changes.
    git('checkout', '-q', '-b', 'pr', unrelated);
    const head = commit('README.md', 'pr');
    assert.equal(detect('pull_request', final, head), 'native=false');
    assert.equal(detect('push', final, head), 'native=true');
    // Deletions count too.
    git('checkout', '-q', '--detach', native);
    git('rm', 'packages/pi-structured-return/native/source.rs');
    git('commit', '-qm', 'delete');
    assert.equal(detect('push', native, git('rev-parse', 'HEAD')), 'native=true');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
