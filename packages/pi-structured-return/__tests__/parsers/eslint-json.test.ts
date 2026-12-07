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
    const fix = { range: [0, 14], text: "const unused = 1\n// keep this line" };
    const suggestions = [
      { desc: "Remove unused variable.", messageId: "removeVar", fix: { range: [0, 14], text: "" } },
      { desc: "Keep both lines.", fix: { range: [0, 14], text: "use(1);\nuse(2);" } },
    ];
    const result = await nativeParse("eslint-json", makeCtx(JSON.stringify([{
      filePath: "/project/src/a.js",
      messages: [
        { line: 1, column: 5, endLine: 1, endColumn: 11, severity: 1, fatal: false,
          ruleId: "prefer-const", message: "Use const.", fix, suggestions },
        { line: 1, column: 15, severity: 2, ruleId: "semi", message: "Missing semicolon.", fix: null },
        { line: 3, column: 7, severity: 2, fatal: true, ruleId: null, message: "Parsing error: Unexpected token =" },
      ],
    }])));

    expect(result.failures).toHaveLength(3);
    expect(result.failures![0]).toMatchObject({ file: "src/a.js", line: 1, column: 5, severity: "warning", rule: "prefer-const" });
    expect(JSON.parse(result.failures![0].details!)).toEqual({ fatal: false, endLine: 1, endColumn: 11, fix, suggestions });
    expect(result.failures![1]).toMatchObject({ line: 1, column: 15, severity: "error", rule: "semi" });
    expect(result.failures![1].details).toBeUndefined();
    expect(result.failures![2]).toMatchObject({ line: 3, column: 7, severity: "error", message: "Parsing error: Unexpected token =" });
    expect(result.failures![2].rule).toBeUndefined();
    expect(JSON.parse(result.failures![2].details!)).toEqual({ fatal: true });
    const rendered = formatResult({ ...result, exitCode: 1, logPath: "/log" });
    expect(rendered).toContain("src/a.js:1:5  Use const.  [warning]  [prefer-const]");
    expect(rendered).toContain('"fatal": true');
    expect(rendered).toContain(JSON.stringify(fix.text));
    expect(rendered).toContain(JSON.stringify(suggestions[1].fix.text));
    expect(rendered).toContain("log: /log");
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
