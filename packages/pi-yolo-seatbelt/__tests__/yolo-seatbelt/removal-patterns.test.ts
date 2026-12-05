import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { classify } from '../../extensions/yolo-seatbelt/matcher.js';
import { RuleSeverity } from '../../extensions/yolo-seatbelt/rules.js';

const local = { rules: { 'rm-rf': RuleSeverity.ALLOW } };

describe('literal recursive-force removal patterns', () => {
  it.each([
    'rm -rf /',
    "rm -fr '/'",
    'rm -r -f "/"',
    'rm -Rf /',
    'rm --force --recursive /',
    'rm -rf /tmp/build /',
    'rm / -rf',
    'rm -rf -- /',
    'rm -rf /tmp/',
    'rm -rf /*',
    'rm -rf "/usr/*"',
    'rm -rf /private/tmp',
    'rm -rf /private/var/',
    'rm -rf /private/etc/*',
    'rm -rf /tmp/build; rm -fr /',
  ])('blocks a root or known alias spelling: %s', (command) => {
    expect(classify(command, local)).toMatchObject({
      decision: 'block',
      rule: { id: 'rm-rf-root' },
    });
  });

  it.each([
    `rm -rf ${homedir()}`,
    `rm -fr "${homedir()}/"`,
    `rm -rf /tmp/build ${homedir()}/*`,
    'rm -rf ~/',
    'rm -r -f "$HOME"',
    'rm --recursive --force ${HOME}',
  ])('keeps home matching under rm-rf-home: %s', (command) => {
    expect(classify(command, local)).toMatchObject({
      decision: 'block',
      rule: { id: 'rm-rf-home' },
    });
  });

  it.each([
    'rm -rf /tmp/build',
    'rm -rf "/private/tmp/build"',
    `rm -rf ${homedir()}/project/tmp`,
    'rm -rf "$HOME/project/tmp"',
    'rm -rf /Volumes/Backup',
  ])('leaves descendants and unlisted mounts to the generic rule: %s', (command) => {
    expect(classify(command)).toMatchObject({ decision: 'ask', rule: { id: 'rm-rf' } });
    expect(classify(command, local)).toMatchObject({ decision: 'allow', rule: { id: 'rm-rf' } });
  });

  it.each([
    ['cat .git/config', 'path.git', 'block'],
    ['cat .ssh/config', 'path.ssh', 'block'],
    ['git reset --hard', 'git.reset-hard', 'ask'],
    ['find . -delete', 'find-delete', 'ask'],
  ])('does not allow a later protected command: %s', (suffix, id, decision) => {
    expect(classify(`rm -rf /tmp/build; ${suffix}`, local)).toMatchObject({
      decision,
      rule: { id },
    });
  });

  it('preserves independent root and home override ownership', () => {
    const rootAllowed = {
      rules: { ...local.rules, 'rm-rf-root': RuleSeverity.ALLOW },
    };
    const homeAllowed = {
      rules: { ...local.rules, 'rm-rf-home': RuleSeverity.ALLOW },
    };
    expect(classify('rm -rf /', rootAllowed).decision).toBe('allow');
    expect(classify(`rm -rf ${homedir()}`, rootAllowed)).toMatchObject({
      decision: 'block',
      rule: { id: 'rm-rf-home' },
    });
    expect(classify(`rm -rf ${homedir()}`, homeAllowed).decision).toBe('allow');
    expect(classify('rm -rf /private/tmp', homeAllowed)).toMatchObject({
      decision: 'block',
      rule: { id: 'rm-rf-root' },
    });
    expect(
      classify(`rm -rf ${homedir()}`, {
        rules: { ...local.rules, 'rm-rf-home': RuleSeverity.ASK },
      }),
    ).toMatchObject({ decision: 'ask', rule: { id: 'rm-rf-home' } });
  });

  it.each(['echo rm; printf "/tmp/build"', "echo 'rm -rf /tmp/build'"])(
    'does not add a blanket block for an rm mention: %s',
    (command) => {
      expect(classify(command, local).decision).toBe('allow');
    },
  );
});
