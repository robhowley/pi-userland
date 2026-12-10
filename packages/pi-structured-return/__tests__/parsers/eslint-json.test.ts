import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParse } from "../native-parity-helper";
import { formatResult } from "../../extensions/structured-return";
import parser from "../../extensions/structured-return/parsers/eslint-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eslint-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "eslint . -f json",
    argv: ["eslint", ".", "-f", "json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("eslint-json parser", () => {
  it("retains warning/error severity, fatal syntax errors, end positions and complete fixes/suggestions", async () => {
    const fix = { range: [0, 14], text: 'const unused = "café\\name";\r\n// keep this line' };
    const suggestions = [
      { desc: "Remove unused variable.", messageId: "removeVar", fix: { range: [0, 14], text: "" } },
      { desc: "Keep both lines.", fix: { range: [2, 14], text: "use(1);\nuse(2);" } },
    ];
    const result = await nativeParse("eslint-json", makeCtx(JSON.stringify([{
      filePath: "/project/src/a.js",
      messages: [
        { line: 1, column: 5, endLine: 2, endColumn: 11, severity: 1, fatal: false,
          ruleId: "prefer-const", message: "Use const.", fix, suggestions },
        { line: 1, column: 15, endLine: 1, endColumn: 16, severity: 2,
          ruleId: "semi", message: "Missing semicolon.", fix: null },
        { line: 3, column: 7, severity: 2, fatal: true, ruleId: null, message: "Parsing error: Unexpected token =" },
      ],
    }])));

    const fixDetails = JSON.stringify({ fatal: false, fix, suggestions }, null, 2);
    expect(result.failures).toMatchObject([
      { file: "src/a.js", line: 1, column: 5, severity: "warning", rule: "prefer-const", details: `end: 2:11\n${fixDetails}` },
      { file: "src/a.js", line: 1, column: 15, severity: "error", rule: "semi", details: "end: 1:16" },
      { file: "src/a.js", line: 3, column: 7, severity: "error", message: "Parsing error: Unexpected token =" },
    ]);
    expect(result.failures![2].rule).toBeUndefined();
    const fatalDetails = JSON.stringify({ fatal: true }, null, 2);
    expect(result.failures![2].details).toBe(fatalDetails);
    const rendered = formatResult({ ...result, exitCode: 1, logPath: "/log" });
    expect(rendered).toContain([
      "  src/a.js:1:5  Use const.  [warning]  [prefer-const]",
      "    end: 2:11",
      ...fixDetails.split("\n").map((line) => `    ${line}`),
      "  src/a.js:1:15  Missing semicolon.  [error]  [semi]",
      "    end: 1:16",
      "  src/a.js:3:7  Parsing error: Unexpected token =  [error]",
      ...fatalDetails.split("\n").map((line) => `    ${line}`),
      "log: /log",
    ].join("\n"));
  });

  it("keeps partial and invalid coordinates in JSON and omits absent fields", async () => {
    const fix = { range: [0, 1], text: "" };
    const cases = [
      { endLine: 2, fix },
      { endColumn: 3 },
      { endLine: "2", endColumn: 3 },
      { endLine: 2, endColumn: 0 },
      { endLine: 2.5, endColumn: 3 },
    ];
    const result = await nativeParse("eslint-json", makeCtx(JSON.stringify([{
      filePath: "/project/a.js",
      messages: [...cases, { fix: null, endLine: null }].map((details) => ({
        line: 1, column: 1, message: "Lint error.", ...details,
      })),
    }])));
    expect(result.failures!.map((f) => f.details)).toEqual([
      ...cases.map((details) => JSON.stringify(details, null, 2)),
      undefined,
    ]);
  });

  it("multiple errors across multiple files → correct relative paths, correct failure count, status fail", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify([
      {
        filePath: "/project/src/foo.ts",
        messages: [
          { line: 10, ruleId: "@typescript-eslint/no-explicit-any", message: "Unexpected any." },
          { line: 12, ruleId: "@typescript-eslint/no-explicit-any", message: "Unexpected any." },
        ],
      },
      {
        filePath: "/project/src/bar.ts",
        messages: [{ line: 3, ruleId: "no-unused-vars", message: "x is defined but never used." }],
      },
    ]);
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(3);
    expect(result.failures![0].file).toBe("src/foo.ts");
    expect(result.failures![1].file).toBe("src/foo.ts");
    expect(result.failures![2].file).toBe("src/bar.ts");
    expect(result.failures![0].file).not.toContain("/project");
  });

  it("no errors → empty failures, status pass", async () => {
    const stdout = JSON.stringify([{ filePath: "/project/src/foo.ts", messages: [] }]);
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
