import { describe, expect, it } from 'vitest';
import { classify, classifyRule } from '../../extensions/yolo-seatbelt/matcher.js';
import { evaluate, RuleSeverity } from '../../extensions/yolo-seatbelt/evaluate.js';
import { withoutGitExclusions } from '../../extensions/yolo-seatbelt/git-exclusions.js';

const searches = [
  'grep -RIn --exclude-dir=.git smoke . | head -100',
  "grep -RIn --exclude-dir '.git' smoke .",
  'grep --exclude-dir ".git" -e smoke .',
  "rg -n smoke -g '!**/.git/**' . | head -100",
  "rg --hidden --glob '!**/.git/**' smoke .",
];

const findSearches = [
  "pwd; find . -type f -not -path './.git/*' | sort",
  "find . -maxdepth 3 -type f ! -path '*/.git/*' -print0",
  "find . -path './.git' -prune -o -type f -print | sort",
  "find . -path './node_modules' -prune -o -path './.git' -prune -o -type f -print | sort",
  "find . -path '*/.git' -prune -o -type f -name '*.ts' -print",
];

describe('search exclusions at the classifier boundary', () => {
  it.each([...searches, ...findSearches])('allows a supported search: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
    expect(classifyRule(command)).toBeUndefined();
  });

  it.each([';', '&&', '||', '\n'])('recognizes list operator %j', (operator) => {
    expect(evaluate(`pwd ${operator} ${searches[0]}`)).toMatchObject({
      decision: 'allow',
      matchedRule: 'allow-default',
    });
  });

  it('handles UTF-8 positions without removing a later protected reference', () => {
    expect(evaluate(`echo '🍀 café'; ${searches[0]}`)).toMatchObject({ decision: 'allow' });
    expect(evaluate(`echo '🍀 café'; ${searches[0]}; cat .git/config`)).toMatchObject({
      decision: 'block',
      matchedRule: 'path.git',
    });
  });

  it.each([
    'grep --exclude-dir=.git smoke .git/config',
    'grep --exclude-dir=.git --regexp .git .',
    "rg -g '!**/.git/**' --regexp .git .",
    'grep --exclude-dir=.git smoke .; cat .git/config',
    'grep --exclude-dir=.git smoke . > .git/hooks/pre-commit',
    'grep --exclude-dir=.git smoke . < .git/config',
    'grep --exclude-dir=.git smoke .; printf x >> .git/info/exclude',
    'grep --exclude-dir=.git smoke .; rm -f .git/index.lock',
    'grep --exclude-dir=.git smoke .; printf x > .git/rebase-merge/git-rebase-todo',
    "rg -g '!**/.git/**' smoke .git/config",
    "rg -g '!**/.git/**' -g '.git/config' smoke .",
    "find .git -type f -not -path './.git/*'",
    "find . -not -path './.git/*' -path './.git/config'",
    'cat .git/config',
    'ls /repo/.git/config',
    'printf x > .git/hooks/pre-commit',
    'printf x > .git/refs/heads/main',
    'grep --exclude-dir=.git smoke .; echo .git',
  ])('keeps other metadata references blocked: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it.each(['cat .gitignore', 'ls .github', 'git status', 'git diff', 'git log --oneline'])(
    'preserves ordinary commands: %s',
    (command) => {
      expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
    },
  );
});

describe('find root and path-pattern compatibility', () => {
  const roots = [
    ['.', true],
    ["'.'", true],
    ['./', false],
    ['./.', false],
    ['src', false],
    ['./src', false],
    ['src/', false],
    ['src//', false],
    ['src/..', false],
    ['../src', false],
    ['/repo', false],
    ['/', false],
    ['. src', false],
    ['src .', false],
    ['. .', false],
  ] as const;

  // find preserves root spelling in emitted paths. Only the single-dot root
  // qualifies for ./ patterns; the wildcard prefix also covers other roots.
  it.each(
    roots.flatMap(([root, dotRoot]) => [
      { root, expression: "-path '.git' -prune -o -type f -print", allowed: false },
      { root, expression: "-not -path '.git/*' -type f -print", allowed: false },
      { root, expression: "-path './.git' -prune -o -type f -print", allowed: dotRoot },
      { root, expression: "-not -path './.git/*' -type f -print", allowed: dotRoot },
      { root, expression: "-path '*/.git' -prune -o -type f -print", allowed: true },
      { root, expression: "-not -path '*/.git/*' -type f -print", allowed: true },
      { root, expression: "-path 'src/.git' -prune -o -type f -print", allowed: false },
      { root, expression: "-not -path 'src/.git/*' -type f -print", allowed: false },
    ]),
  )('find $root $expression', ({ root, expression, allowed }) => {
    expect(evaluate(`find ${root} ${expression}`)).toMatchObject({
      decision: allowed ? 'allow' : 'block',
      matchedRule: allowed ? 'allow-default' : 'path.git',
    });
  });

  it.each(['./.git', '*/.git'])('does not trust prune when mindepth skips it: %s', (pattern) => {
    expect(
      evaluate(`find . -path '${pattern}' -prune -o -mindepth 2 -type f -print`),
    ).toMatchObject({
      decision: 'block',
      matchedRule: 'path.git',
    });
  });

  it.each([
    "find . -path './.git' -prune -o -mindepth 0 -type f -print",
    "find . -not -path './.git/*' -mindepth 2 -type f -print",
    "find . -path './.git' -prune -o -name '-mindepth' -print",
  ])('preserves depth filtering and option-value ownership: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
  });

  it.each(['.git', './.git', 'src/.git', '/repo/.git', '.git src', 'src .git'])(
    'never exempts an explicit metadata root: %s',
    (root) => {
      for (const expression of [
        "-path '*/.git' -prune -o -type f -print",
        "-not -path '*/.git/*' -type f -print",
      ]) {
        expect(evaluate(`find ${root} ${expression}`)).toMatchObject({
          decision: 'block',
          matchedRule: 'path.git',
        });
      }
    },
  );

  it.each([
    "find '' -not -path '*/.git/*'",
    "find . '' -path '*/.git' -prune -o -print",
    "find . '(' -not -path '*/.git/*'",
    "find . ')' -not -path '*/.git/*'",
    "find . ',' -not -path '*/.git/*'",
    "find . '(' -not -path '*/.git/*' ')'",
    "find src -path './.git' -prune -o -path '*/.git' -prune -o -print",
    "find src -not -path './.git/*' -not -path '*/.git/*'",
  ])('retains raw matching for unsupported roots or patterns: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });
});

describe('ripgrep glob ordering', () => {
  it.each([
    "rg -g '!**/.git/**' -g '**' --hidden --no-ignore smoke .",
    "rg --glob '!**/.git/**' --glob '**' --hidden --no-ignore smoke .",
    "rg -g '!**/.git/**' '--glob=**' smoke .",
    "rg -g '!**/.git/**' -g '*.ts' smoke .",
    "rg -g '!**/.git/**' -g '!node_modules/**' -g '**' smoke .",
    "rg -g '!**/.git/**' -g '**' -g '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' -g '.git/config' smoke .",
    "rg -g '.git/config' -g '!**/.git/**' smoke .",
  ])('keeps conflicting or explicit Git globs blocked: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it.each([
    "rg -g '**' -g '!**/.git/**' --hidden --no-ignore smoke .",
    "rg --glob '**' --glob '!**/.git/**' smoke .",
    "rg -g '*.ts' -g '!node_modules/**' -g '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' -g '!node_modules/**' smoke .",
    "rg -g '!node_modules/**' -g '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' -g '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' -e '**' .",
    "rg -g '!**/.git/**' -- '**' .",
    "rg -g '!**/.git/**' smoke .; rg -g '**' smoke .",
  ])('preserves non-conflicting argument and command ordering: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
  });
});

describe('unsupported syntax keeps raw path matching', () => {
  it.each([
    'echo --exclude-dir=.git',
    'grep --exclude-dir=.git --unknown smoke .',
    'grep --exclude-dir=.git --pre program smoke .',
    'grep -- --exclude-dir=.git smoke .',
    'grep -e --exclude-dir=.git smoke .',
    'grep -f --exclude-dir=.git smoke .',
    'grep --file --exclude-dir=.git smoke .',
    'grep --exclude-dir=.git --regexp',
    "rg -- -g '!**/.git/**' smoke .",
    "rg -e --glob '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' --pre cat smoke .",
    "rg --pre=cat -g '!**/.git/**' smoke .",
    "rg -g '!**/.git/**' --glob",
    "rg -g '!**/.git/**' --unknown smoke .",
    "rg --glob='!**/.git/**' smoke .",
    "rg -g '!**/.git/**' -f patterns smoke . > output",
    'grep --exclude-dir=.git smoke . &',
    '! grep --exclude-dir=.git smoke .',
    '(grep --exclude-dir=.git smoke .)',
    '{ grep --exclude-dir=.git smoke .; }',
    'for x in a; do grep --exclude-dir=.git smoke .; done',
    'if true; then grep --exclude-dir=.git smoke .; fi',
    'f() { grep --exclude-dir=.git smoke .; }; f',
    'X=a grep --exclude-dir=.git smoke .',
    'env grep --exclude-dir=.git smoke .',
    'command grep --exclude-dir=.git smoke .',
    'bash -c "grep --exclude-dir=.git smoke ."',
    "'grep' --exclude-dir=.git smoke .",
    'grep --exclude-dir=.git "$PATTERN" .',
    'grep --exclude-dir=.git "$(echo smoke)" .',
    'grep --exclude-dir=.git `echo smoke` .',
    'grep --exclude-dir=.git smoke <(printf x)',
    'grep --exclude-dir=.git smoke *.ts',
    'grep --exclude-dir=.git smoke ~',
    'grep --exclude-dir=.git smoke . |& head',
    'grep --exclude-dir=.git smoke .; echo foo\\ bar',
    "grep --exclude-dir=.git smoke .; echo 'unterminated",
    'grep --exclude-dir=.git smoke .; cat <<EOF\nhello\nEOF',
    'python -c \'ignored = [".git"]\'',
    'grep --exclude-dir=.git smoke . # .git comment remains',
    'find . -name .git -print',
    "find . -path './.git' -print -o -type f",
    "find . -path './.git' -prune -o -print -o -print",
    "find . -not -path './.git/*' -o -print",
    "find . -not -path './.git/*' -delete",
    "find . -not -path './.git/*' -exec echo '{}' ';'",
    "find . -not -path './.git/*' -execdir echo '{}' ';'",
    "find . -not -path './.git/*' -ok echo '{}' ';'",
    "find . -not -path './.git/*' -fprint output",
    "find . -not -path './.git/*' -fprintf output '%p'",
    "find . -not -path './.git/*' -fls output",
    "find . -not -path './.git/*' -maxdepth nope",
    "find . -path './.git' -prune -o",
    "find . -path './.git' -prune -o -a -print",
    "find . -a -not -path './.git/*'",
    "find . -not -path './.git/*' -a",
    "find . -not -path './.git/*' -a -a -print",
    "find . -not -path './.git/*' -type",
  ])('does not exempt: %s', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });
});

describe('dependency-free scanning at the classifier boundary', () => {
  it.each([
    'pwd&&grep --exclude-dir=.git smoke .|head -1',
    'pwd||grep --exclude-dir=.git smoke .;echo done',
    'grep --exclude-dir=.git smoke .|\nhead -1',
    '\n\ngrep --exclude-dir=.git smoke .;\n\n',
    "grep --exclude-dir=.git '' .",
    'grep --exclude-dir=.git "" .',
    "grep --exclude-dir=.git 'a; b|c && d || e #f' .",
    "grep --exclude-dir=.git '$HOME `literal` \\ text' .",
    'grep --exclude-dir=.git smoke a#b',
  ])('preserves supported literal searches: %j', (command) => {
    expect(evaluate(command)).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
  });

  it.each([
    '# ignored ; grep --exclude-dir=.git smoke .',
    'echo ok # ignored ; grep --exclude-dir=.git smoke .',
    'grep --exclude-dir=.git smoke . # comment',
    '# comment\ngrep --exclude-dir=.git smoke .',
    'grep --exclude-dir=.git smoke .; # ignored | cat .git/config',
    'grep --exclude-dir=.git smoke . |',
    'grep --exclude-dir=.git smoke . &&\n',
    'grep --exclude-dir=.git smoke . ||| head',
    'grep --exclude-dir=.git smoke . &&& head',
    'grep --exclude-dir=.git smoke .;; echo ok',
    'grep --exclude-dir=.git smoke .;| echo ok',
    'grep --exclude-dir=.git smoke . | ; echo ok',
    '; grep --exclude-dir=.git smoke .',
    'grep --exclude-dir=.git smoke .; if true; then pwd; fi',
    'grep --exclude-dir=.git smoke .; time pwd',
    'grep --exclude-dir=.git smoke .; A=x pwd',
    'grep --exclude-dir=.git smoke .; export X=x',
    'grep --exclude-dir=.git smoke .; let x=1',
    'grep --exclude-dir=.git smoke .; echo "a"\'b\'',
    'grep --exclude-dir=.git smoke .\r',
  ])('does not partially mask unsupported source: %j', (command) => {
    expect(withoutGitExclusions(command)).toBe(command);
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it('masks only exclusion spans using string offsets after Unicode', () => {
    const prefix = "echo '🍀 café 数据'; grep ";
    const exclusion = "--exclude-dir='.git'";
    // Concatenation is deliberately not an eligible exclusion.
    expect(withoutGitExclusions(`${prefix}${exclusion} smoke .`)).toBe(
      `${prefix}${exclusion} smoke .`,
    );
    const command = `${prefix}--exclude-dir '.git' smoke .; cat .git/config`;
    expect(withoutGitExclusions(command)).toBe(
      `${prefix}--exclude-dir ${' '.repeat("'.git'".length)} smoke .; cat .git/config`,
    );
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.git' });
  });

  it('masks multiple exclusions without disturbing Unicode or later protected references', () => {
    const command = "grep --exclude-dir=.git '🍀' .; rg -g '!**/.git/**' 数据; cat .ssh/config";
    expect(withoutGitExclusions(command)).toBe(
      `grep ${' '.repeat('--exclude-dir=.git'.length)} '🍀' .; rg -g ${' '.repeat("'!**/.git/**'".length)} 数据; cat .ssh/config`,
    );
    expect(evaluate(command)).toMatchObject({ decision: 'block', matchedRule: 'path.ssh' });
  });
});

describe('other rules and severity configuration', () => {
  it.each([
    ['git reset --hard', 'git.reset-hard', 'ask'],
    ['git push --force', 'git.push-force', 'ask'],
    ['git push --force-with-lease', 'git.push-force-with-lease', 'allow'],
    ['cat .ssh/config', 'path.ssh', 'block'],
    ['cat .npmrc', 'path.npmrc', 'block'],
    ['find . -delete', 'find-delete', 'ask'],
    ['rm -rf .git', 'rm-rf-git', 'block'],
    ['rm -rf /', 'rm-rf-root', 'block'],
  ])('retains %s after an exclusion search', (suffix, matchedRule, decision) => {
    expect(evaluate(`${searches[0]}; ${suffix}`)).toMatchObject({ decision, matchedRule });
  });

  it.each([RuleSeverity.BLOCK, RuleSeverity.ASK, RuleSeverity.ALLOW])(
    'retains path.git override %s for direct references, not exclusions',
    (severity) => {
      const config = { rules: { 'path.git': severity } };
      expect(evaluate('cat .git/config', config)).toMatchObject({
        decision: severity,
        matchedRule: 'path.git',
      });
      expect(evaluate(searches[0]!, config)).toMatchObject({
        decision: 'allow',
        matchedRule: 'allow-default',
      });
      expect(evaluate(`${searches[0]}; git reset --hard`, config)).toMatchObject({
        decision: 'ask',
        matchedRule: 'git.reset-hard',
      });
    },
  );

  it('preserves effective-severity ordering and config overrides on other rules', () => {
    const command = `${searches[0]}; git reset --hard`;
    expect(classify(command, { rules: { 'git.reset-hard': RuleSeverity.BLOCK } })).toMatchObject({
      decision: 'block',
      rule: { id: 'git.reset-hard' },
    });
    expect(
      evaluate('cat .git/config; git reset --hard', {
        rules: { 'path.git': RuleSeverity.ALLOW },
      }),
    ).toMatchObject({ decision: 'ask', matchedRule: 'git.reset-hard' });
  });

  it('does not remove exclusion text from other rules', () => {
    expect(
      evaluate('grep --exclude-dir=.git smoke .', {
        rules: { 'path.git': RuleSeverity.ALLOW, sudo: RuleSeverity.BLOCK },
      }),
    ).toMatchObject({ decision: 'allow', matchedRule: 'allow-default' });
    expect(evaluate('grep --exclude-dir=.git sudo .')).toMatchObject({
      decision: 'ask',
      matchedRule: 'sudo',
    });
  });
});
