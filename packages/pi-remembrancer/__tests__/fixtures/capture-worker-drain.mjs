// Empty-review worker hook in its own process, so overlapping process proofs
// never change the test runner's cwd, SDK caches, environment or clocks.
import process from 'node:process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [piEntry, database, inbox, wakes] = process.argv.slice(2);
const host = createRequire(piEntry);
const { createJiti } = host('jiti');
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@earendil-works/pi-coding-agent': join(dirname(piEntry), 'index.js'),
    '@earendil-works/pi-ai': fileURLToPath(createJiti(piEntry).esmResolve('@earendil-works/pi-ai')),
    '@sinclair/typebox': host.resolve('typebox'),
  },
});
const { runCaptureWorker } = await jiti.import('../../extensions/remembrancer/capture-worker.ts');
let reviews = 0;
for (let wake = 0; wake < Number(wakes); wake++) {
  await runCaptureWorker({
    database,
    inbox,
    review: async (current, _store, _input, check) => {
      reviews++;
      let page;
      do {
        page = current.page();
      } while (page.hasMore);
      check();
      current.completion([]);
      return [];
    },
  });
}
process.stdout.write(String(reviews));
