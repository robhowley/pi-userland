import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParse } from "../native-parity-helper";
import { formatResult } from "../../extensions/structured-return";
import parser from "../../extensions/structured-return/parsers/ruff-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ruff-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "ruff check . --output-format=json",
    argv: ["ruff", "check", ".", "--output-format=json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("ruff-json parser", () => {
  it("retains one-based source ranges and every fix edit with its actual applicability", async () => {
    const fix = {
      applicability: "unsafe",
      message: "Remove assignment",
      edits: [
        { content: "", location: { row: 2, column: 1 }, end_location: { row: 3, column: 1 } },
        { content: 'use("café\\name")\r\nuse(2)\n', location: { row: 4, column: 1 }, end_location: { row: 4, column: 1 } },
      ],
    };
    const result = await nativeParse("ruff-json", makeCtx(JSON.stringify([
      { filename: "/project/a.py", code: "F841", message: "Unused variable", location: { row: 2, column: 5 }, end_location: { row: 3, column: 13 }, fix },
      { filename: "/project/a.py", code: "F841", message: "Another variable", location: { row: 2, column: 20 }, end_location: { row: 2, column: 25 }, fix: null },
    ])));
    const fixDetails = JSON.stringify({ fix }, null, 2);
    expect(result.failures).toMatchObject([
      { id: "a.py:2:F841", file: "a.py", line: 2, column: 5, details: `end: 3:13\n${fixDetails}` },
      { id: "a.py:2:F841", file: "a.py", line: 2, column: 20, details: "end: 2:25" },
    ]);
    expect(result.failures![0].severity).toBeUndefined();
    const rendered = formatResult({ ...result, exitCode: 1, logPath: "/log" });
    expect(rendered).toContain([
      "  a.py:2:5  Unused variable  [F841]",
      "    end: 3:13",
      ...fixDetails.split("\n").map((line) => `    ${line}`),
      "  a.py:2:20  Another variable  [F841]",
      "    end: 2:25",
      "log: /log",
    ].join("\n"));
  });

  it("preserves the full end object when it cannot be expressed as two coordinates", async () => {
    const ends = [
      { row: 2 },
      { column: 3 },
      { row: 2, column: null },
      { row: "2", column: 3 },
      { row: 2, column: 0 },
      { row: 2, column: 3, offset: 42 },
      "unknown",
    ];
    const result = await nativeParse("ruff-json", makeCtx(JSON.stringify(ends.map((end_location) => ({
      filename: "a.py", code: "F841", message: "Unused variable", location: { row: 1, column: 1 }, end_location,
    })))));
    expect(result.failures!.map((f) => f.details)).toEqual(
      ends.map((end_location) => JSON.stringify({ end_location }, null, 2)),
    );
  });

  it("does not invent a fix or severity when the report supplies neither", async () => {
    const result = await nativeParse("ruff-json", makeCtx(JSON.stringify([
      { filename: "a.py", code: "F841", message: "Unused", location: { row: 1 } },
    ])));
    expect(result.failures![0].details).toBeUndefined();
    expect(result.failures![0].column).toBeUndefined();
    expect(result.failures![0].severity).toBeUndefined();
  });

  it("multiple errors across multiple files → correct relative paths, rule code mapped to rule, status fail", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify([
      { filename: "/project/src/foo.py", code: "F401", message: "`os` imported but unused", location: { row: 1 } },
      { filename: "/project/src/foo.py", code: "E741", message: "Ambiguous variable name: `l`", location: { row: 5 } },
      {
        filename: "/project/src/bar.py",
        code: "F841",
        message: "Local variable `x` is assigned to but never used",
        location: { row: 3 },
      },
    ]);
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(3);
    expect(result.failures![0].file).toBe("src/foo.py");
    expect(result.failures![2].file).toBe("src/bar.py");
    expect(result.failures![0].file).not.toContain("/project");
    expect(result.failures![0].rule).toBe("F401");
    expect(result.failures![1].rule).toBe("E741");
  });

  it("no errors → empty failures, status pass", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify([])));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
});
