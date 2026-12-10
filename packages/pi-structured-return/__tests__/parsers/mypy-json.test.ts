import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { formatResult } from "../../extensions/structured-return/index";
import parser from "../../extensions/structured-return/parsers/mypy-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mypy-test-"));
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stderrPath, stderr);
  // Feed the captured JSON to the parser's stderr input.
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, "");
  return {
    command: "mypy type_check.py --output json",
    argv: ["mypy", "type_check.py", "--output", "json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("mypy-json parser", () => {
  it("renders pinned mypy 1.19.0 JSON columns at their native text locations", async () => {
    const stderr = [
      '{"file": "column-zero.py", "line": 1, "column": 0, "message": "Name \\"missing_top_level\\" is not defined", "hint": null, "code": "name-defined", "severity": "error"}',
      '{"file": "contract_4.py", "line": 2, "column": 11, "message": "Name \\"missing_cause_2\\" is not defined", "hint": null, "code": "name-defined", "severity": "error"}',
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    const rows = formatResult({ ...result, exitCode: 1 }).split("\n");
    expect(rows).toContain('  column-zero.py:1:1  Name "missing_top_level" is not defined  [error]  [name-defined]');
    expect(rows).toContain('  contract_4.py:2:12  Name "missing_cause_2" is not defined  [error]  [name-defined]');
  });

  it.each([undefined, -1, null, "11", 1.5, true])("omits an unknown or invalid column (%j)", async (column) => {
    const result = await parser.parse(makeCtx(JSON.stringify({
      file: "a.py", line: 5, column, severity: "warning", message: "Warning without a known column",
    })));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("no type errors, 1 warning");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({ line: 5, severity: "warning" });
    expect(result.failures![0]).not.toHaveProperty("column");
  });

  it("preserves hints and all notes without joining same-line errors or dropping orphan notes", async () => {
    const result = await parser.parse(makeCtx([
      { file: "/project/a.py", line: 4, column: 2, severity: "error", code: "assignment", message: "First error", hint: "First hint" },
      { file: "/project/a.py", line: 4, column: 2, severity: "note", code: null, message: "Unassigned note one" },
      { file: "/project/a.py", line: 4, column: 12, severity: "error", code: "assignment", message: "Second error", hint: "Second hint" },
      { file: "/project/a.py", line: 4, column: 12, severity: "note", code: null, message: "Unassigned note two\n  extra context" },
      { file: "/project/b.py", line: 9, column: 1, severity: "note", code: null, message: "Related definition in another file" },
    ].map(item => JSON.stringify(item)).join("\n")));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 type errors");
    expect(result.failures).toHaveLength(5);
    expect(result.failures![0]).toMatchObject({ file: "a.py", line: 4, column: 3, severity: "error", message: "First error (First hint)" });
    expect(result.failures![1]).toMatchObject({ file: "a.py", line: 4, column: 3, severity: "info", message: "Unassigned note one" });
    expect(result.failures![2]).toMatchObject({ file: "a.py", line: 4, column: 13, severity: "error", message: "Second error (Second hint)" });
    expect(result.failures![3]).toMatchObject({ file: "a.py", line: 4, column: 13, severity: "info", message: "Unassigned note two\n  extra context" });
    expect(result.failures![4]).toMatchObject({ file: "b.py", line: 9, column: 2, severity: "info", message: "Related definition in another file" });
    expect(result.failures!.map(f => f.id)).toEqual([
      "a.py:4:2:assignment:0", "a.py:4:2:info:1", "a.py:4:12:assignment:2", "a.py:4:12:info:3", "b.py:9:1:info:4",
    ]);
  });

  it("note-only output preserves information without failing the type check", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({ file: "a.py", line: 1, column: 1, severity: "note", message: 'Revealed type is "builtins.int"' })));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("no type errors");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].severity).toBe("info");
  });

  it("multiple type errors → correct file, line, message, rule, status fail", async () => {
    const stderr = [
      '{"file": "type_check.py", "line": 5, "column": 14, "message": "Incompatible types in assignment (expression has type \\"int\\", variable has type \\"str\\")", "hint": null, "code": "assignment", "severity": "error"}',
      '{"file": "type_check.py", "line": 6, "column": 17, "message": "Argument 1 to \\"add\\" has incompatible type \\"str\\"; expected \\"int\\"", "hint": null, "code": "arg-type", "severity": "error"}',
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 type errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      file: "type_check.py",
      line: 5,
      message: 'Incompatible types in assignment (expression has type "int", variable has type "str")',
      rule: "assignment",
    });
    expect(result.failures![1]).toMatchObject({
      file: "type_check.py",
      line: 6,
      message: 'Argument 1 to "add" has incompatible type "str"; expected "int"',
      rule: "arg-type",
    });
  });

  it("no errors (empty stderr) → status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("no type errors");
    expect(result.failures).toHaveLength(0);
  });

  it("absolute file paths → relativized to cwd", async () => {
    const stderr =
      '{"file": "/project/src/foo.py", "line": 10, "column": 5, "message": "Need type annotation", "hint": null, "code": "var-annotated", "severity": "error"}';
    const result = await parser.parse(makeCtx(stderr, "/project"));
    expect(result.failures![0].file).toBe("src/foo.py");
    expect(result.failures![0].file).not.toContain("/project");
  });

  it("note records are retained as information at their own location", async () => {
    const stderr = [
      '{"file": "foo.py", "line": 5, "column": 1, "message": "Missing return statement", "hint": null, "code": "return", "severity": "error"}',
      '{"file": "foo.py", "line": 5, "column": 1, "message": "See https://mypy.readthedocs.io/...", "hint": null, "code": null, "severity": "note"}',
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].rule).toBe("return");
    expect(result.failures![1]).toMatchObject({ severity: "info", file: "foo.py", line: 5, column: 2, message: "See https://mypy.readthedocs.io/..." });
  });

  it("does not invent a parent for a note on the same line as an error", async () => {
    const stderr = [
      '{"file": "foo.py", "line": 5, "column": 1, "message": "Missing return statement", "hint": null, "code": "return", "severity": "error"}',
      '{"file": "foo.py", "line": 5, "column": 1, "message": "Did you forget to return a value?", "hint": null, "code": null, "severity": "note"}',
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].message).toBe("Missing return statement");
    expect(result.failures![1]).toMatchObject({ severity: "info", message: "Did you forget to return a value?" });
  });

  it("hint field is included in message when present", async () => {
    const stderr =
      '{"file": "foo.py", "line": 3, "column": 1, "message": "Cannot find module", "hint": "Did you install types-requests?", "code": "import", "severity": "error"}';
    const result = await parser.parse(makeCtx(stderr));
    expect(result.failures![0].message).toBe("Cannot find module (Did you install types-requests?)");
  });

  it("handles non-JSON lines gracefully (e.g. summary text mixed in)", async () => {
    const stderr = [
      '{"file": "foo.py", "line": 1, "column": 1, "message": "Unused import", "hint": null, "code": "unused-import", "severity": "error"}',
      "Found 1 error in 1 file (checked 1 source file)",
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].rule).toBe("unused-import");
  });
});
