import { describe, expect, it } from 'vitest';
import { scanShellWords } from '../../extensions/yolo-seatbelt/shell-words.js';

describe('bounded shell-word scanning', () => {
  it('keeps JavaScript source spans across Unicode and quotes', () => {
    const source = 'echo \'🍀 café\'; grep --exclude-dir=.git "数据 Disk" .';
    const calls = scanShellWords(source)!;
    expect(
      calls.map((call) => call.words.map((word) => source.slice(word.start, word.end))),
    ).toEqual([
      ['echo', "'🍀 café'"],
      ['grep', '--exclude-dir=.git', '"数据 Disk"', '.'],
    ]);
    expect(calls[1]!.words[1]!.start).toBe(source.indexOf('--exclude-dir'));
    expect(calls[0]!.words[1]!.parts).toEqual([{ text: '🍀 café', quote: 'single' }]);
  });

  it('keeps empty words, quote provenance, and adjacent fragments', () => {
    const calls = scanShellWords(`echo '' "" a' b'"c"d`)!;
    expect(calls[0]!.words.slice(1).map((word) => word.parts)).toEqual([
      [{ text: '', quote: 'single' }],
      [{ text: '', quote: 'double' }],
      [
        { text: 'a', quote: 'bare' },
        { text: ' b', quote: 'single' },
        { text: 'c', quote: 'double' },
        { text: 'd', quote: 'bare' },
      ],
    ]);
  });

  it('assigns each operator to the preceding call without inventing an AST', () => {
    const calls = scanShellWords('a|b&&c||d;e\nf')!;
    expect(calls.map((call) => call.following)).toEqual(['|', '&&', '||', ';', '\n', undefined]);
    expect(calls.map((call) => call.words[0]!.parts[0]!.text)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ]);
  });

  it.each(['', ' \t\n\n', '\na;\n\nb\n', 'a |\n b &&\n\n c ||\n d;\n'])(
    'accepts empty lists, trailing list separators, and operator continuations: %j',
    (source) => {
      expect(scanShellWords(source)).toBeDefined();
    },
  );

  it('does not split quoted operators or treat embedded hashes as comments', () => {
    const calls = scanShellWords(`echo 'a; b|c && d || e #f' "(x) > y" a#b`)!;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.words.map((word) => word.parts[0]!.text)).toEqual([
      'echo',
      'a; b|c && d || e #f',
      '(x) > y',
      'a#b',
    ]);
  });

  it('leaves wildcard spelling attached to its quote provenance', () => {
    expect(scanShellWords(`echo /tmp/"*"*`)![0]!.words[1]!.parts).toEqual([
      { text: '/tmp/', quote: 'bare' },
      { text: '*', quote: 'double' },
      { text: '*', quote: 'bare' },
    ]);
  });

  it.each([
    '| a',
    '&& a',
    '|| a',
    '; a',
    'a |',
    'a &&',
    'a ||\n',
    'a ;; b',
    'a ;& b',
    'a & b',
    'a &',
    'a |& b',
    'a ||| b',
    'a &&& b',
    'a && ; b',
    'a | | b',
    'a\n| b',
    "echo 'unterminated",
    'echo "unterminated',
    'echo foo\\ bar',
    'echo "a\\b"',
    'echo $HOME',
    'echo "$UNKNOWN"',
    'echo "$(echo x)"',
    'echo `pwd`',
    'echo <(pwd)',
    'echo > output',
    'echo < input',
    'cat <<EOF\nx\nEOF',
    '(echo x)',
    'f() { echo x; }',
    'A=x echo x',
    "A='a b' echo x",
    'A+=x echo x',
    'A[0]=x echo x',
    'echo x\r',
    'echo x\0',
    '# ignored ; echo executable-looking',
    'echo x # ignored\necho y',
    "echo 'ok'; # ignored | echo x",
  ])('rejects the whole unsupported or malformed source: %j', (source) => {
    expect(scanShellWords(source)).toBeUndefined();
  });

  it.each([
    '!',
    '{',
    '}',
    '[[',
    ']]',
    'if',
    'then',
    'elif',
    'else',
    'fi',
    'for',
    'while',
    'until',
    'do',
    'done',
    'case',
    'esac',
    'select',
    'in',
    'function',
    'time',
    'coproc',
    'declare',
    'local',
    'export',
    'readonly',
    'typeset',
    'let',
  ])('does not mistake shell grammar for an ordinary call: %s', (name) => {
    expect(scanShellWords(`echo ok; ${name} x`)).toBeUndefined();
  });

  it('allows quoted reserved names and argument-only assignment/negation words', () => {
    expect(scanShellWords(`'if' x; echo A=x !`)).toBeDefined();
  });
});
