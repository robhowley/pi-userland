import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  plugins: [
    {
      name: 'native-parser-parity',
      enforce: 'pre',
      resolveId(source, importer) {
        if (importer?.includes('/__tests__/parsers/')) {
          const match = source.match(
            /\/extensions\/structured-return\/parsers\/([a-z-]+)(?:\.ts)?$/,
          );
          if (match && match[1] !== 'utils')
            return path.resolve(__dirname, '__tests__/native-proxies', match[1] + '.ts');
        }
      },
    },
  ],
  test: {
    include: ['__tests__/parsers/*.test.ts', '__tests__/bugs/*.test.ts'],
    maxWorkers: 4,
    testTimeout: 10000,
  },
});
