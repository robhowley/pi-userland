export type ParsedFailure = {
  id: string;
  file?: string;
  line?: number;
  column?: number;
  message?: string;
  rule?: string;
  severity?: 'error' | 'warning' | 'info';
  testName?: string;
  className?: string;
  testId?: string;
  problemKind?: 'failure' | 'error' | 'flakyFailure' | 'flakyError' | 'rerunFailure' | 'rerunError';
  origin?: { file?: string; line?: number; column?: number };
  details?: string;
};

export type ParsedSkipped = Omit<ParsedFailure, 'problemKind'> & {
  problemKind: 'skipped' | 'xfail';
};

type GoSkip = {
  package: string;
  testId: string;
  file: string;
  line: number;
  reason: string;
  elapsed: number;
};

export type ParsedResult = {
  tool: string;
  exitCode: number;
  terminationSignal?: number | null;
  cancelled?: boolean;
  reportPaths?: string[];
  status: 'pass' | 'fail' | 'error';
  summary: string;
  cwd?: string;
  failures?: ParsedFailure[];
  skipped?: ParsedSkipped[];
  logPath?: string;
  rawTail?: string;
  /** Ordered JSONFormatter notices, including load and suite diagnostics. */
  rspecMessages?: string[];
  /** Byte span of the verified report; failed entries consume failures in order. */
  rspecDisplay?: {
    start: number;
    end: number;
    seed: string | null; // Exact Ruby Integer, never a JS number.
    profile?: true;
    entries: {
      pending?: { id: string; name: string; line: number };
      definitionFile?: string;
      reason?: string;
    }[];
  };
  /** Private renderer handoff for a pytest console/report pair checked by the native parser. */
  pytestDisplay?: string;
  /** Native proof that the complete unittest transcript is ordinary and shares one origin. */
  unittestDisplay?: true;
  /** Optional Go display or supplemental evidence from the captured streams. */
  goDisplay?:
    | {
        package: string;
        failed: number;
        passed: number;
        tree?: { file: string; body: string };
        compact?: never;
        fallback?: never;
      }
    | {
        tree?: never;
        compact: { body: string; status: 'pass' | 'fail' | 'error'; skip?: GoSkip };
        fallback?: never;
      }
    | { tree?: never; compact?: never; fallback: string };
};

export type ObservedRunArgs = {
  command: string;
  cwd?: string;
  parseAs?: string;
  artifactPaths?: string[];
};

export type RunContext = {
  signal?: AbortSignal;
  command: string;
  argv: string[];
  cwd: string;
  artifactPaths: string[];
  stdoutPath: string;
  stderrPath: string;
  logPath: string;
};

export type ParserModule = {
  id: string;
  parse: (ctx: RunContext) => Promise<Omit<ParsedResult, 'exitCode'>>;
};
