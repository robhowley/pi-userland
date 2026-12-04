import { scanShellWords, type ShellWord } from './shell-words.js';
type Word = { text: string; start: number; end: number };

// Git exclusions require one literal fragment, not concatenation or active globs.
function literal(word: ShellWord): Word | undefined {
  const part = word.parts[0];
  if (word.parts.length !== 1 || !part) return undefined;
  if (part.quote === 'bare' && /[~*?[\]{}]/.test(part.text)) return undefined;
  return { text: part.text, start: word.start, end: word.end };
}

const SEARCH_OPTIONS = {
  grep: {
    flags: new Set(
      'recursive dereference-recursive line-number ignore-case invert-match with-filename no-filename files-with-matches files-without-match count quiet silent extended-regexp fixed-strings basic-regexp perl-regexp word-regexp line-regexp only-matching text null null-data'.split(
        ' ',
      ),
    ),
    values: new Set(
      'regexp file max-count after-context before-context context exclude-dir exclude include directories devices binary-files'.split(
        ' ',
      ),
    ),
    shortFlags: 'rRnHhivlcqsaEFGPwxobIZz',
    shortValues: 'efmABCdD',
    exclusion: 'exclude-dir',
  },
  rg: {
    flags: new Set(
      'hidden no-ignore no-ignore-vcs no-ignore-parent no-ignore-global line-number no-line-number ignore-case case-sensitive smart-case invert-match with-filename no-filename files-with-matches files-without-match count count-matches quiet fixed-strings word-regexp line-regexp only-matching text null null-data files follow multiline multiline-dotall json heading no-heading'.split(
        ' ',
      ),
    ),
    values: new Set(
      'glob regexp file max-count after-context before-context context type type-not encoding max-columns threads max-depth sort sortr color colors'.split(
        ' ',
      ),
    ),
    shortFlags: 'nNHiSivlcqFwxoa0zLuU',
    shortValues: 'gefmABCtTEMj',
    exclusion: 'glob',
  },
};

function searchExclusions(words: Word[], tool: 'grep' | 'rg'): Word[] {
  const options = SEARCH_OPTIONS[tool];
  const exclusions: Word[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word.text === '--') break;
    if (!word.text.startsWith('-') || word.text === '-') continue;
    let option: string;
    let value: string | undefined;
    let operand = word;
    if (word.text.startsWith('--')) {
      const equals = word.text.indexOf('=');
      option = word.text.slice(2, equals === -1 ? undefined : equals);
      if (options.flags.has(option) && equals === -1) continue;
      if (!options.values.has(option)) return [];
      if (equals !== -1) value = word.text.slice(equals + 1);
    } else {
      option = '';
      for (let j = 1; j < word.text.length; j++) {
        const flag = word.text[j]!;
        if (options.shortValues.includes(flag)) {
          option = flag === 'g' ? 'glob' : flag;
          value = word.text.slice(j + 1) || undefined;
          break;
        }
        if (!options.shortFlags.includes(flag)) return [];
      }
      if (!option) continue;
    }
    if (value === undefined) {
      operand = words[++i]!;
      if (!operand) return [];
      value = operand.text;
    }
    if (!value) return [];
    // Later positive globs can re-include metadata. Do not attempt glob intersection.
    if (tool === 'rg' && option === 'glob' && !value.startsWith('!') && exclusions.length > 0) {
      return [];
    }
    if (
      option === options.exclusion &&
      (tool === 'grep' ? value === '.git' : ['!.git', '!.git/**', '!**/.git/**'].includes(value))
    ) {
      exclusions.push(operand);
    }
  }
  return exclusions;
}

function findExclusions(words: Word[]): Word[] {
  const exclusions: Word[] = [];
  let i = 1;
  // Require literal roots. Roots themselves are never exempted.
  while (i < words.length && !words[i]!.text.startsWith('-') && words[i]!.text !== '!') {
    if (!words[i]!.text || ['(', ')', ','].includes(words[i]!.text)) return [];
    i++;
  }
  if (i === 1) return [];
  // find matches emitted path spelling, not a normalized path relative to each root.
  const dotRoot = i === 2 && words[1]!.text === '.';
  let hasPrune = false;
  while (
    words[i]?.text === '-path' &&
    words[i + 2]?.text === '-prune' &&
    words[i + 3]?.text === '-o'
  ) {
    hasPrune = true;
    const pattern = words[i + 1]!;
    if (pattern.text === '*/.git' || (dotRoot && pattern.text === './.git')) {
      exclusions.push(pattern);
    }
    i += 4;
  }
  if (i === words.length) return [];
  let hasPredicate = false;
  while (i < words.length) {
    const option = words[i++]!.text;
    if (option === '-a') {
      if (!hasPredicate || i === words.length) return [];
      hasPredicate = false;
      continue;
    }
    hasPredicate = true;
    if (option === '-print' || option === '-print0') {
      return i === words.length ? exclusions : [];
    }
    if (option === '-not' || option === '!') {
      if (words[i++]?.text !== '-path') return [];
      const pattern = words[i++];
      if (!pattern) return [];
      if (pattern.text === '*/.git/*' || (dotRoot && pattern.text === './.git/*')) {
        exclusions.push(pattern);
      }
      continue;
    }
    const value = words[i++];
    if (!value) return [];
    if (option === '-maxdepth' || option === '-mindepth') {
      if (!/^\d+$/.test(value.text)) return [];
      // mindepth is global: it can skip the directory where prune must run.
      if (option === '-mindepth' && hasPrune && !/^0+$/.test(value.text)) return [];
    } else if (option === '-type') {
      if (!/^[bcdflps]$/.test(value.text)) return [];
    } else if (option !== '-name' && option !== '-path') {
      return [];
    }
  }
  return exclusions;
}

/** Return text for path.git only. Every other rule must see the original command. */
export function withoutGitExclusions(command: string): string {
  const calls = scanShellWords(command);
  if (!calls) return command;
  const exclusions: Word[] = [];
  for (const call of calls) {
    const words: Word[] = [];
    for (const arg of call.words) {
      const word = literal(arg);
      if (!word) return command;
      words.push(word);
    }
    const name = words[0];
    // Quoted command names are deliberately outside the recognized command grammar.
    if (name && call.words[0]!.parts[0]!.quote === 'bare') {
      if (name.text === 'grep' || name.text === 'rg') {
        exclusions.push(...searchExclusions(words, name.text));
      } else if (name.text === 'find') {
        exclusions.push(...findExclusions(words));
      }
    }
  }
  if (exclusions.length === 0) return command;
  const masked: string[] = [];
  let end = 0;
  for (const word of exclusions) {
    masked.push(command.slice(end, word.start), ' '.repeat(word.end - word.start));
    end = word.end;
  }
  masked.push(command.slice(end));
  return masked.join('');
}
