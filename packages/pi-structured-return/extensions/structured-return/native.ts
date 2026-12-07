import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ParserModule, RunContext } from './types';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const version: string = JSON.parse(
  fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
).version;
const protocol = 1;

export function nativeExecutable(): string {
  if (process.env.STRUCTURED_RETURN_NATIVE) return process.env.STRUCTURED_RETURN_NATIVE;
  const key = `${process.platform}-${process.arch}${process.platform === 'linux' ? '-musl' : ''}`;
  if (!['darwin-x64', 'darwin-arm64', 'linux-x64-musl', 'linux-arm64-musl'].includes(key)) {
    throw new Error(
      `Structured Return does not support ${process.platform}-${process.arch}. Supported: macOS and Linux, x64/arm64.`,
    );
  }
  const installed = path.join(packageRoot, 'native/bin', key, 'structured-return-native');
  if (fs.existsSync(installed)) return installed;
  throw new Error(
    `Structured Return native helper is missing for ${key}. Reinstall the published npm package. Source checkouts must run npm run build:native (Rust 1.88.0). No TypeScript fallback is available.`,
  );
}

function killTree(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* Process group already exited. */
  }
}

/** One short-lived helper per operation. Validate its handshake before sending work. */
export function callNative<T>(request: object, signal?: AbortSignal, isRun = false): Promise<T> {
  if (signal?.aborted)
    return Promise.reject(new Error('Structured Return was cancelled before starting.'));
  const executable = nativeExecutable();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let chunks: Buffer[] = [];
    let pendingBytes = 0;
    let stderr = '';
    let value: T | undefined;
    let failure: Error | undefined;
    let commandPid: number | undefined;
    let ready = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      if (commandPid) killTree(commandPid);
      if (child.pid) killTree(child.pid);
    };
    const handshakeTimer = setTimeout(
      () =>
        stop(
          new Error('Structured Return native helper handshake timed out. Reinstall the package.'),
        ),
      5000,
    );
    const abort = () => {
      if (!ready || !isRun) stop(new Error('Structured Return was cancelled.'));
      else {
        child.stdin.write('cancel\n');
        killTimer = setTimeout(
          () => stop(new Error('Structured Return native helper did not complete cancellation.')),
          2000,
        );
      }
    };
    const cleanup = () => {
      clearTimeout(handshakeTimer);
      if (killTimer) clearTimeout(killTimer);
      if (responseTimer) clearTimeout(responseTimer);
      signal?.removeEventListener('abort', abort);
      child.stdin.destroy();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline + 1;
        if (pendingBytes + end - start > 16 * 1024 * 1024) {
          stop(new Error('Structured Return native protocol response exceeds 16 MiB.'));
          return;
        }
        chunks.push(chunk.subarray(start, end));
        pendingBytes += end - start;
        start = end;
        if (newline < 0) return;
        const line = Buffer.concat(chunks, pendingBytes).subarray(0, -1).toString('utf8');
        chunks = [];
        pendingBytes = 0;
        try {
          const message = JSON.parse(line);
          if (message.protocol !== protocol || message.version !== version) {
            throw new Error(
              `native protocol/version mismatch (expected ${protocol}/${version}). Reinstall the package.`,
            );
          }
          if (!ready) {
            if (message.event !== 'ready') throw new Error('expected native ready handshake');
            ready = true;
            clearTimeout(handshakeTimer);
            child.stdin.write(JSON.stringify({ ...request, protocol, version }) + '\n');
            if (!isRun) {
              child.stdin.end();
              responseTimer = setTimeout(
                () => stop(new Error('Structured Return native parser timed out.')),
                30000,
              );
            }
          } else if (
            message.event === 'started' &&
            isRun &&
            !commandPid &&
            Number.isSafeInteger(message.pid) &&
            message.pid > 1
          ) {
            commandPid = message.pid;
          } else if ('result' in message && value === undefined) {
            const result = message.result;
            if (
              !result ||
              typeof result !== 'object' ||
              (isRun ? !validRun(result) : !validParsed(result))
            )
              throw new Error('invalid native result');
            value = result as T;
            if (responseTimer) clearTimeout(responseTimer);
            responseTimer = setTimeout(
              () =>
                stop(new Error('Structured Return native helper did not exit after its result.')),
              5000,
            );
          } else throw new Error('unexpected native protocol message');
        } catch (error) {
          stop(new Error(`Structured Return native protocol error: ${(error as Error).message}`));
          return;
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-16384);
    });
    child.on('error', (error) => {
      cleanup();
      reject(
        new Error(
          `Structured Return could not start native helper ${executable}: ${error.message}. Reinstall the package or rebuild from source.`,
        ),
      );
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') stop(error);
    });
    child.on('close', (code) => {
      cleanup();
      if (
        code !== 0 ||
        failure ||
        value === undefined ||
        Buffer.concat(chunks, pendingBytes).toString('utf8').trim()
      ) {
        if (commandPid) killTree(commandPid);
        reject(
          failure ??
            new Error(
              `Structured Return native helper exited ${code}: ${stderr.trim() || 'missing or incomplete protocol response'}`,
            ),
        );
      } else resolve(value);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function validParsed(result: Record<string, unknown>): boolean {
  return (
    typeof result.tool === 'string' &&
    ['pass', 'fail', 'error'].includes(String(result.status)) &&
    typeof result.summary === 'string' &&
    (result.failures === undefined || Array.isArray(result.failures))
  );
}
function validRun(result: Record<string, unknown>): boolean {
  return (
    ['stdoutPath', 'stderrPath', 'logPath'].every((key) => typeof result[key] === 'string') &&
    Number.isSafeInteger(result.exitCode) &&
    typeof result.cancelled === 'boolean' &&
    (result.terminationSignal === undefined ||
      result.terminationSignal === null ||
      Number.isSafeInteger(result.terminationSignal))
  );
}

export function nativeParser(id: string): ParserModule {
  return {
    id,
    parse: ({ signal, ...context }: RunContext) => callNative({ parser: id, context }, signal),
  };
}
export type NativeRun = {
  stdoutPath: string;
  stderrPath: string;
  logPath: string;
  exitCode: number;
  cancelled: boolean;
  terminationSignal?: number | null;
};
export function runNative(
  command: string,
  cwd: string,
  runDir: string,
  runId: string,
  signal?: AbortSignal,
): Promise<NativeRun> {
  return callNative({ op: 'run', command, cwd, runDir, runId }, signal, true);
}
