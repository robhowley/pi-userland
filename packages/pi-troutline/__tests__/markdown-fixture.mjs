export const destination = 'https://example.org:8443/guide?mode=one&sort=two#chapter';
export const citation = `[**Factory shadow tests in CI**](${destination.replace('example.org', 'EXAMPLE.ORG')})`;
export const wideCell = 'verylongword'.repeat(18);
export const table = [
  '| Name | Notes | A | B | C | D | E | F |',
  '| :--- | ---: | --- | --- | --- | --- | --- | --- |',
  `| one\\|two | ${wideCell} | *\`cell code\`* | b | c | d | e | f |`,
].join('\n');
export const brokenTables = [
  '| **Head** | B |\n| --- | --- |\n| *Short* |',
  '| **Head** | B |\n| --- | --- |\n| *Extra* | B | keep me |',
  '| **Head** | B |\n| --- |\n| *Wrong separator width* | B |',
  '| **Head** | B |\n| --x | --- |\n| *Bad delimiter* | B |',
  '| **Head** | B |\n| --- | --- |\n| `code | [not a link](https://example.org/)` |',
];
export const commitUrl =
  'https://github.com/robhowley/pi-userland/commit/bca49e8d28793bc68b3cf79d755968bd4a9da401';
const bulletList = [
  `- Pushed [\`bca49e8d\`](${commitUrl}) to \`origin/feat/pi-troutline\`.`,
  '',
  'Saved this artifact:',
  '',
  '- `/absolute/path.md`',
  '-  **Flat** and *one line*.  ',
  '',
  '- [Across',
  '- items](https://example.org/)',
  '- [Local path](file:///absolute/path.md)',
  ' +  `plus`',
  '* `star`',
  '',
  '- **First**',
  ' \t ',
  '- `second`',
  '',
  '- `left\tright` [**Reference**][id]',
].join('\n');
export const lineSource =
  'https://github.com/example/sample/blob/0123456789abcdef/src/synthetic.ts';
export const numberedSource = [
  'A draft needs a review.',
  'Here are three steps.',
  '1. **Start a draft.** Run `review`.',
  '2.  **Where it breaks.** Keep *details*.',
  `3. **With the fix.** [Source](${lineSource}#L3697-L3714)\t[See \`synthetic.ts\`](${lineSource}#L3697–L3714) [local](http://example.org/)`,
  '',
  '  03)\t**Keep the marker**',
  '  08)   *Do not renumber*',
].join('\n');
export const unsupported = [
  '# **Heading**',
  '- **Parent**\n  - `nested`',
  '+ **Tasks**\n+ [x] `checked`',
  '* [Continued\n  label](https://example.org/) with **emphasis**',
  '- **Fenced**\n  ```md\n  `fenced`\n  ```',
  '+     `indented`',
  '* **HTML** <img src="https://example.org/image">',
  '- `literal\ttabs` <img src="https://example.org/image">',
  '1. **Ordered parent**\n   1. `nested`',
  '1. **Ordered continuation**\n   still `literal`',
  '1. [x] **Ordered task**',
  '1. **Ordered fence**\n   ```md\n   `fenced`\n   ```',
  '1. **Ordered HTML** <img src="https://example.org/image">',
  '1. **Ordered indent**\n2.     `indented`',
  '> **Quote** ' + citation,
  '```md\n**Fence** ' + citation + '\n```',
  '    **Indented code** ' + citation,
  'Escaped \\`ticks\\` and one unmatched `tick.',
  'Run `left | right` to compare outputs.\n--literal writes | unchanged.',
  '~~*Strikethrough*~~',
  '<img src="https://example.org/image">',
  '![image](https://example.org/image)',
  'https://example.org/bare <https://example.org/autolink>',
  '[reference][id]\n\n[id]: https://example.org/reference',
  '[incomplete](https://example.org/unfinished',
  '[](https://example.org/empty) [ ](https://example.org/blank)',
];
export const rejectedCitations = [
  'http://example.org',
  'file:///private/file',
  'app://example.org',
  'javascript:alert(1)',
  '//example.org',
  '/api/send',
  'https://localhost',
  'https://host.local:8787',
  'https://127.0.0.1',
  'https://[::1]',
  'https://017700000001',
  'https://a.localhost',
  'https://user@example.org',
  'https://a:pass@example.org',
  'https://@example.org',
  'https://%65xample.org',
  'https:///example.org',
  'https://example.org./',
  String.raw`https://example.org\other.example.test/`,
  'https://exam\u200Bple.org',
  'https://example.org/a\u202Eb',
  '<https://example.org/a\tb>',
  'https://example.org/a%0Ab',
  'https://example.org/a%E2%80%8Bb',
  'https://example.org/a%ZZ',
].map((url) => `[literal](${url})`);
export const underscoreSource =
  '__Underline style bold__ and _underline style italic_ keep foo_bar_baz and a__b__c.';
export const inlineOnlySource = '`npm test`';
export const literalCode =
  '**unchanged** ' + citation + ' https://example.org/bare <img src="image"> &amp;';
export const source = [
  `**Result** and *detail*: ${citation}`,
  '`' + literalCode + '`',
  bulletList,
  table + '\nProse with **emphasis**, not another table row.',
  'A **draft** needs a pass.\nRun `left | right` to compare outputs.\n--literal writes \\| unchanged.',
  ...brokenTables,
  ...unsupported,
  ...rejectedCitations,
  '**Still works after literal blocks**',
].join('\n\n');
