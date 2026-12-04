import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('public type-only export', () => {
  it('declares exactly the accepted types, with no runtime export target', () => {
    const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(metadata.exports).toEqual({
      './events': { types: './extensions/cmux-junction/events.d.ts' },
    });
    const declaration = readFileSync(
      new URL('../' + metadata.exports['./events'].types, import.meta.url),
      'utf8',
    );
    expect(
      [...declaration.matchAll(/^export interface (\w+)/gm)].map((match) => match[1]).sort(),
    ).toEqual(['NotificationEffects', 'NotificationRequest', 'StatusEntry', 'StatusSnapshot']);
    expect(declaration.match(/^export /gm)).toHaveLength(4);
    expect(metadata.pi.extensions).toEqual(['./extensions/cmux-junction']);
  });
});
