import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/pyright-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pyright-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "pyright --outputjson .",
    argv: ["pyright", "--outputjson", "."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("pyright-json parser", () => {
  it("keeps mixed severities, multiline text and same-line columns without a supplied summary", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({ generalDiagnostics: [
      { file: "/project/a.py", severity: "warning", message: "Unused symbol\n  remove this binding", rule: "reportUnusedVariable", range: { start: { line: 4, character: 2 } } },
      { file: "/project/a.py", severity: "error", message: "Wrong type\n  expected int\n  received str", rule: "reportAssignmentType", range: { start: { line: 4, character: 12 } } },
      { file: "/project/a.py", severity: "information", message: 'Type of "value" is "str"', range: { start: { line: 7, character: 0 } } },
    ] })));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 1 warning, 1 information");
    expect(result.failures).toHaveLength(3);
    expect(result.failures![0]).toMatchObject({ file: "a.py", line: 5, column: 3, severity: "warning", message: "Unused symbol\n  remove this binding" });
    expect(result.failures![1]).toMatchObject({ file: "a.py", line: 5, column: 13, severity: "error", message: "Wrong type\n  expected int\n  received str" });
    expect(result.failures![2]).toMatchObject({ line: 8, column: 1, severity: "info", message: 'Type of "value" is "str"' });
    expect(new Set(result.failures!.map(f => f.id)).size).toBe(3);
  });

  it("single error → correct relative path, 1-based line, rule mapped, status fail", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify({
      version: "1.1.408",
      generalDiagnostics: [
        {
          file: "/project/src/app.py",
          severity: "error",
          message: 'Type "str" is not assignable to declared type "int"\n  "str" is not assignable to "int"',
          range: { start: { line: 3, character: 14 }, end: { line: 3, character: 28 } },
          rule: "reportAssignmentType",
        },
      ],
      summary: { filesAnalyzed: 1, errorCount: 1, warningCount: 0, informationCount: 0 },
    });
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].file).toBe("src/app.py");
    expect(result.failures![0].line).toBe(4); // 0-based → 1-based
    expect(result.failures![0].rule).toBe("reportAssignmentType");
    expect(result.failures![0].column).toBe(15);
    expect(result.failures![0].severity).toBe("error");
    expect(result.failures![0].message).toBe('Type "str" is not assignable to declared type "int"\n  "str" is not assignable to "int"');
  });

  it("multiple errors across files → correct count and paths", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify({
      generalDiagnostics: [
        {
          file: "/project/a.py",
          severity: "error",
          message: 'Cannot access attribute "foo" for class "Bar"',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          rule: "reportAttributeAccessIssue",
        },
        {
          file: "/project/b.py",
          severity: "error",
          message: 'Argument missing for parameter "x"',
          range: { start: { line: 9, character: 0 }, end: { line: 9, character: 10 } },
          rule: "reportCallIssue",
        },
      ],
      summary: { filesAnalyzed: 2, errorCount: 2, warningCount: 0, informationCount: 0 },
    });
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("a.py");
    expect(result.failures![1].file).toBe("b.py");
  });

  it("warnings only (no errors) → status pass, warning retained", async () => {
    const stdout = JSON.stringify({
      generalDiagnostics: [
        {
          file: "/project/c.py",
          severity: "warning",
          message: 'Import "os" is not accessed',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
          rule: "reportUnusedImport",
        },
      ],
      summary: { filesAnalyzed: 1, errorCount: 0, warningCount: 1, informationCount: 0 },
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 warning");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      file: "c.py", line: 1, column: 1, severity: "warning",
      rule: "reportUnusedImport", message: 'Import "os" is not accessed',
    });
  });

  it("no diagnostics → status pass", async () => {
    const stdout = JSON.stringify({
      generalDiagnostics: [],
      summary: { filesAnalyzed: 1, errorCount: 0, warningCount: 0, informationCount: 0 },
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
});
