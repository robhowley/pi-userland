import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import ts from 'typescript';
const root = resolve(import.meta.dirname, '..');
// Small explicitly listed service-only graph. No Pi SDK is loaded by daemon.
const source = [
  'extensions/chronicles/service/server.ts',
  'extensions/chronicles/daemon-client.ts',
  'extensions/chronicles/native.ts',
  'extensions/chronicles/memory/search.ts',
  'extensions/chronicles/memory/search-source.ts',
  'extensions/chronicles/memory/persistence-check.ts',
  'extensions/chronicles/memory/limits.ts',
  'extensions/chronicles/memory/provenance.ts',
  'extensions/chronicles/memory/history-navigation.ts',
];
for (const relative of source) {
  const input = join(root, relative);
  const output = join(root, 'dist', relative.replace(/\.ts$/u, '.js'));
  await mkdir(dirname(output), { recursive: true });
  const transpiled = ts.transpileModule(await readFile(input, 'utf8'), {
    fileName: input,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const errors = (transpiled.diagnostics ?? []).filter(
    (x) => x.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length)
    throw new Error(
      errors.map((x) => ts.flattenDiagnosticMessageText(x.messageText, '\n')).join('\n'),
    );
  await writeFile(output, transpiled.outputText);
}
console.log('Built standalone pi-chronicles writer daemon.');
