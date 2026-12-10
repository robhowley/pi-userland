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
  /** Private renderer handoff for a pytest console/report pair checked by the native parser. */
  pytestDisplay?: string;
  /** Native proof that the complete unittest transcript is ordinary and shares one origin. */
  unittestDisplay?: true;
  /** Native proof of a complete single-package Go failure stream. */
  goDisplay?: {
    package: string;
    failed: number;
    passed: number;
    tree?: { file: string; body: string };
  };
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
