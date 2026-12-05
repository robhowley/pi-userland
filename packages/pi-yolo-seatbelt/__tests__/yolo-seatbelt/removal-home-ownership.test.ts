import { describe, expect, it, vi } from 'vitest';
import { classify } from '../../extensions/yolo-seatbelt/matcher.js';
import { RuleSeverity } from '../../extensions/yolo-seatbelt/rules.js';

vi.mock('node:os', () => ({ homedir: () => '/root' }));

const local = { 'rm-rf': RuleSeverity.ALLOW };
const homeAllowed = { rules: { ...local, 'rm-rf-home': RuleSeverity.ALLOW } };
const rootAllowed = { rules: { ...local, 'rm-rf-root': RuleSeverity.ALLOW } };

describe('one-component home ownership', () => {
  it.each(['/root', "'/root/'", '"/root/*"'])(
    'leaves only the home rule matching %s',
    (operand) => {
      const command = `rm -rf ${operand}`;
      expect(classify(command, homeAllowed)).toMatchObject({
        decision: 'allow',
        rule: { id: 'rm-rf-home' },
      });
      expect(classify(command, rootAllowed)).toMatchObject({
        decision: 'block',
        rule: { id: 'rm-rf-home' },
      });
    },
  );

  it.each(['"/root/*" /tmp', '/tmp /root'])(
    'keeps both rule owners for mixed operands %s',
    (operands) => {
      const command = `rm -rf ${operands}`;
      expect(classify(command, homeAllowed)).toMatchObject({
        decision: 'block',
        rule: { id: 'rm-rf-root' },
      });
      expect(classify(command, rootAllowed)).toMatchObject({
        decision: 'block',
        rule: { id: 'rm-rf-home' },
      });
    },
  );

  it('does not exempt another root name sharing the home prefix', () => {
    expect(classify('rm -rf /rooted', homeAllowed)).toMatchObject({
      decision: 'block',
      rule: { id: 'rm-rf-root' },
    });
  });
});
