import { afterEach, expect, it, vi } from 'vitest';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  createEventDiagnostics,
  diagnosticProducer,
} from '../extensions/cmux-junction/diagnostics.js';
afterEach(() => vi.restoreAllMocks());

it('shows a dim nonblocking info notice or the same plain line on stderr, once per tuple per session', () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const notify = vi.fn();
  const fg = vi.fn((_color: string, line: string) => `dim:${line}`);
  const report = createEventDiagnostics();
  const diagnostic = {
    event: 'pi-cmux-junction:status' as const,
    producer: 'Exact P',
    field: 'statuses',
    reason: 'event-limit',
  };
  const line = 'pi-cmux-junction:status producer="Exact P" field=statuses reason=event-limit';
  report.report(diagnostic);
  report.report(diagnostic);
  expect(stderr).toHaveBeenCalledExactlyOnceWith(`${line}\n`);
  report.reset({
    hasUI: true,
    mode: 'tui',
    ui: { notify, theme: { fg } },
  } as unknown as ExtensionContext);
  report.report(diagnostic);
  report.report(diagnostic);
  expect(fg).toHaveBeenCalledExactlyOnceWith('dim', line);
  expect(notify).toHaveBeenCalledExactlyOnceWith(`dim:${line}`, 'info');
  for (const change of [
    { producer: 'Other' },
    { event: 'pi-cmux-junction:notify' as const },
    { field: '$' },
    { reason: 'capacity' },
  ])
    report.report({ ...diagnostic, ...change });
  expect(notify).toHaveBeenCalledTimes(5);
  report.reset({ hasUI: false } as ExtensionContext);
  report.report(diagnostic);
  expect(stderr).toHaveBeenCalledTimes(2);
});

it('never invokes producer accessors or string conversions and omits unsafe attribution', () => {
  const getter = vi.fn();
  expect(
    diagnosticProducer(Object.defineProperty({}, 'producer', { get: getter })),
  ).toBeUndefined();
  expect(diagnosticProducer({ producer: { toString: getter } })).toBeUndefined();
  expect(diagnosticProducer({ producer: 'bad\nproducer' })).toBeUndefined();
  expect(
    diagnosticProducer(
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error('secret');
          },
        },
      ),
    ),
  ).toBeUndefined();
  expect(diagnosticProducer({ producer: ' Exact ' })).toBe(' Exact ');
  expect(getter).not.toHaveBeenCalled();
});
