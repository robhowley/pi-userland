// Recognize common single-line searches, including quoted patterns containing pipes.
const grepContext = /(^|[;&|\n])[ \t]*grep\b(?:'[^'\n]*'|"(?:\\[^\n]|[^"\\\n])*"|[^\n;&|<>`'"])*/g;
const rgContext = /(^|[;&|\n])[ \t]*rg\b(?:'[^'\n]*'|"(?:\\[^\n]|[^"\\\n])*"|[^\n;&|<>`'"])*/g;
const findContext = /(^|[;&|\n])[ \t]*find\b(?:'[^'\n]*'|"(?:\\[^\n]|[^"\\\n])*"|[^\n;&|<>`'"])*/g;

const grepExclusion = /(?:^|[ \t])--exclude-dir(?:=|[ \t]+)(?:'\.git'|"\.git"|\.git)(?=$|[ \t])/g;
const rgExclusion =
  /(?:^|[ \t])(?:--glob(?:=|[ \t]+)|-g[ \t]+)(?:'!(?:\*\*\/)?\.git(?:\/\*\*)?'|"!(?:\*\*\/)?\.git(?:\/\*\*)?")(?=$|[ \t])/g;
const negativePath =
  /(?:^|[ \t])(?:-not|!)[ \t]+-path[ \t]+(?:'(?:\.\/|\*\/|\*\*\/)?\.git(?:\/\*{1,2})?'|"(?:\.\/|\*\/|\*\*\/)?\.git(?:\/\*{1,2})?")(?=$|[ \t])/g;
const singlePrune =
  /(?:^|[ \t])(?:-path|-name)[ \t]+(?:'(?:\.\/|\*\/|\*\*\/)?\.git'|"(?:\.\/|\*\/|\*\*\/)?\.git"|\.git)[ \t]+-prune(?=$|[ \t])/g;
const unsupported =
  /<<|`|\$\(|\\\r?\n|(?:^|\s)-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint\w*|fprintf|fls)\b|--pre(?:=|\s)/;

function mask(text: string, context: RegExp, pattern: RegExp): string {
  return text.replace(context, (part) => part.replace(pattern, ' __EXCLUSION__ '));
}

/** Pattern-based friction reduction for path.git only, not shell validation. */
export function withoutGitExclusions(command: string): string {
  if (unsupported.test(command)) return command;

  let text = mask(command, grepContext, grepExclusion);
  text = mask(text, rgContext, rgExclusion);
  text = mask(text, findContext, negativePath);
  return mask(text, findContext, singlePrune);
}
