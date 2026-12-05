import { describe, expect, it } from 'vitest';
import { evaluate, RuleSeverity } from '../../extensions/yolo-seatbelt/evaluate.js';

const search = 'grep -RIn --exclude-dir=.git smoke . | head -100';

describe('pattern-based Git exclusions', () => {
  it.each([
    search,
    "grep -R -n -E 'node-version:|engines|@napi-rs/lzma' --exclude-dir=.git --exclude-dir=node_modules .",
    'grep -R --exclude-dir ".git" smoke .',
    'rg -l "l3m_label_horizon_days|label_horizon|horizon_days" --glob \'!**/.git/**\' | sort',
    'rg -n "preserve_production_history_on_rebuild|production_history|rebuild" . --glob \'!**/.git/**\'',
    "rg -n smoke -g '!.git' .",
    "pwd; find . -type f -not -path './.git/*' | sort",
    "find . -maxdepth 3 -type f ! -path '*/.git/*' -print0",
    "find . -path './.git' -prune -o -type f -print | sort",
  ])('relieves common exclusion searches: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
  });

  it.each([
    'cat .git/config',
    'ls /repo/.git/refs',
    'printf x > .git/hooks/pre-commit',
    'rm -f .git/index.lock',
    'grep --exclude-dir=.git smoke .git/config',
    'rg -n "one|two" -g \'!**/.git/**\' .git/config',
    `${search}; cat .git/config`,
    `${search}; printf x >> .git/info/exclude`,
    'grep --exclude-dir=.git smoke . > .git/hooks/pre-commit',
    "find .git -type f -not -path './.git/*'",
    "find . -not -path './.git/*' -path './.git/config'",
  ])('retains direct metadata matching: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it.each([
    "find . -type f -not -path './.git/*' -exec wc -c {} \\; | sort -n",
    "find . -maxdepth 3 \\( -path './.git' -o -path './node_modules' \\) -prune -o -type f",
    "rg --pre cat -g '!**/.git/**' smoke .",
  ])('leaves unrecognized exclusions blocked: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it.each([
    ['git reset --hard', 'git.reset-hard', 'ask'],
    ['git push --force', 'git.push-force', 'ask'],
    ['cat .ssh/config', 'path.ssh', 'block'],
    ['cat .npmrc', 'path.npmrc', 'block'],
    ['rm -rf .git', 'rm-rf-git', 'block'],
    ['rm -rf /', 'rm-rf-root', 'block'],
  ])('does not allow a later protected command: %s', (suffix, matchedRule, decision) => {
    expect(evaluate(`${search}; ${suffix}`)).toMatchObject({ decision, matchedRule });
  });

  it('keeps other rules on the original source', () => {
    expect(evaluate('grep --exclude-dir=.git sudo .')).toMatchObject({
      decision: 'ask',
      matchedRule: 'sudo',
    });
    expect(evaluate(`${search}; find . -delete`)).toMatchObject({
      decision: 'block',
      matchedRule: 'path.git',
    });
  });

  it.each([RuleSeverity.BLOCK, RuleSeverity.ASK, RuleSeverity.ALLOW])(
    'preserves severity override %s without a command-wide allow',
    (severity) => {
      const config = { rules: { 'path.git': severity } };
      expect(evaluate('cat .git/config', config)).toMatchObject({
        decision: severity,
        matchedRule: 'path.git',
      });
      expect(evaluate(search, config)).toMatchObject({
        decision: 'allow',
        matchedRule: 'allow-default',
      });
      expect(evaluate(`${search}; git reset --hard`, config)).toMatchObject({
        decision: 'ask',
        matchedRule: 'git.reset-hard',
      });
    },
  );

  it('orders by effective severity, preserving stable ties', () => {
    expect(
      evaluate('cat .git/config; git reset --hard', {
        rules: { 'path.git': RuleSeverity.ALLOW },
      }),
    ).toMatchObject({ decision: 'ask', matchedRule: 'git.reset-hard' });
    expect(
      evaluate(`${search}; git reset --hard`, {
        rules: { 'git.reset-hard': RuleSeverity.BLOCK },
      }),
    ).toMatchObject({ decision: 'block', matchedRule: 'git.reset-hard' });
    expect(
      evaluate('cat .git/config; git reset --hard', {
        rules: { 'path.git': RuleSeverity.ASK },
      }),
    ).toMatchObject({ decision: 'ask', matchedRule: 'path.git' });
  });
});
