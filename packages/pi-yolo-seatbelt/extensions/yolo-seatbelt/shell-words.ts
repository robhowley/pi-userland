export type Quote = 'bare' | 'single' | 'double';
export type ShellWord = {
  start: number;
  end: number;
  parts: { text: string; quote: Quote }[];
};
export type ShellOperator = '|' | '&&' | '||' | ';' | '\n';
export type ShellCommand = { words: ShellWord[]; following?: ShellOperator };

// These introduce shell grammar, not ordinary calls. Quoted names are ordinary words.
const RESERVED = new Set(
  '! { } [[ ]] if then elif else fi for while until do done case esac select in function time coproc declare local export readonly typeset let'.split(
    ' ',
  ),
);

/**
 * Scan literal words and flat command lists, never execute or expand source.
 * Offsets are JavaScript string indices. Each call owns its following operator;
 * | binds tighter than &&/||, which bind tighter than ;/newline.
 * Undefined means the whole source is outside this grammar, not a partial result.
 */
export function scanShellWords(source: string): ShellCommand[] | undefined {
  if (source.includes('\0')) return undefined;
  const commands: ShellCommand[] = [];
  let words: ShellWord[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === ' ' || char === '\t') {
      i++;
      continue;
    }
    if (char === '\n') {
      if (words.length) {
        commands.push({ words, following: '\n' });
        words = [];
      }
      i++;
      continue;
    }
    if (';&|'.includes(char)) {
      if (!words.length) return undefined;
      const pair = source.slice(i, i + 2);
      let following: ShellOperator;
      if (pair === '&&' || pair === '||') following = pair;
      else if (char === ';' || char === '|') following = char;
      else return undefined;
      commands.push({ words, following });
      words = [];
      i += following.length;
      continue;
    }
    // Reject comments rather than scanning their ignored text as executable calls.
    if (char === '#') return undefined;

    const start = i;
    const parts: ShellWord['parts'] = [];
    while (i < source.length && !/[ \t\n;&|]/.test(source[i]!)) {
      const quote = source[i];
      if (quote === "'" || quote === '"') {
        const textStart = ++i;
        while (i < source.length && source[i] !== quote) {
          if (quote === '"' && /[\\$`]/.test(source[i]!)) return undefined;
          i++;
        }
        if (i === source.length) return undefined;
        parts.push({
          text: source.slice(textStart, i),
          quote: quote === "'" ? 'single' : 'double',
        });
        i++;
      } else {
        const textStart = i;
        while (i < source.length && !/['" \t\n;&|]/.test(source[i]!)) {
          // No escapes, expansions, redirects, groups, or CR-as-whitespace guesses.
          if (/[\\$`()<>\r]/.test(source[i]!)) return undefined;
          i++;
        }
        parts.push({ text: source.slice(textStart, i), quote: 'bare' });
      }
    }
    const first = parts[0]!;
    if (
      words.length === 0 &&
      first.quote === 'bare' &&
      (RESERVED.has(first.text) || /^[a-zA-Z_][a-zA-Z_0-9]*(?:\[[^\]]*\])?\+?=/.test(first.text))
    ) {
      return undefined;
    }
    words.push({ start, end: i, parts });
  }
  if (words.length) commands.push({ words });
  const last = commands.at(-1)?.following;
  return last === '|' || last === '&&' || last === '||' ? undefined : commands;
}
