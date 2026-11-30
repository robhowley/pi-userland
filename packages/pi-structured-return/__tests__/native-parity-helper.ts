import { callNative } from '../extensions/structured-return/native';
import { isDeepStrictEqual } from 'node:util';
import type { ParserModule, RunContext } from '../extensions/structured-return/types';

export function nativeParse(
  id: string,
  { signal, ...context }: RunContext,
): Promise<Awaited<ReturnType<ParserModule['parse']>>> {
  return callNative({ parser: id, context }, signal);
}

export function nativeParser(id: string, legacy: ParserModule): ParserModule {
  return {
    id,
    async parse(context) {
      const [old, native] = await Promise.allSettled([
        legacy.parse(context),
        nativeParse(id, context),
      ]);
      if (old.status === 'rejected' && native.status === 'rejected') throw native.reason;
      if (old.status === 'rejected')
        throw new Error(`${id}: legacy threw, native returned ${JSON.stringify(native)}`);
      if (native.status === 'rejected') throw native.reason;
      // Undefined properties disappear at the native JSON boundary, as they do in tool results.
      const expected = JSON.parse(JSON.stringify(old.value));
      if (!isDeepStrictEqual(native.value, expected)) {
        throw new Error(
          `${id} parity mismatch\nExpected: ${JSON.stringify(expected)}\nActual: ${JSON.stringify(native.value)}`,
        );
      }
      return native.value;
    },
  };
}
