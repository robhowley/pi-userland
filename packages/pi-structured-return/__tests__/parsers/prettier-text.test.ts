import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParser } from "../../extensions/structured-return/native";
const parser = nativeParser("prettier-text");
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, stderr = "", cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prettier-test-"));
  const stdoutPath = path.join(dir, "stdout");
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, stderr);
  return {
    command: "prettier --check .",
    argv: ["prettier", "--check", "."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("prettier-text parser", () => {
  it("files needing formatting → strips preamble/footer, lists files", async () => {
    const cwd = "/project";
    const stdout = `Checking formatting...
[warn] /project/src/app.ts
[warn] /project/src/utils.ts
[warn] Code style issues found in 2 files. Run Prettier with --write to fix.`;
    const result = await parser.parse(makeCtx(stdout, "", cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 files have formatting issues");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/app.ts");
    expect(result.failures![1].file).toBe("src/utils.ts");
  });

  it("all formatted → status pass", async () => {
    const stdout = `Checking formatting...
All matched files use Prettier code style!`;
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("all files formatted");
    expect(result.failures).toHaveLength(0);
  });

  it("single file → singular grammar", async () => {
    const stdout = `Checking formatting...
[warn] /project/bad.ts
[warn] Code style issues found in the above file. Run Prettier with --write to fix.`;
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 file has formatting issues");
  });

  it("extensionless files (Dockerfile, Makefile) → not dropped", async () => {
    const cwd = "/project";
    const stdout = `Checking formatting...
[warn] /project/Dockerfile
[warn] /project/src/app.ts
[warn] Code style issues found in 2 files. Run Prettier with --write to fix.`;
    const result = await parser.parse(makeCtx(stdout, "", cwd));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("Dockerfile");
    expect(result.failures![1].file).toBe("src/app.ts");
  });

  it("keeps mixed formatting and syntax diagnostics with the full source excerpt", async () => {
    // Synthetic equivalent of the captured Prettier 3.8.3 two-stream output.
    const result = await parser.parse(makeCtx(
      "Checking formatting...\nError occurred when checking code style in the above file.",
      '[warn] /project/format.ts\n' +
      '[error] /project/bad.ts: SyntaxError: Variable declaration expected. (1:7)\n' +
      '[error] > 1 | const = {\n[error]     |       ^\n[error]   2 |\n',
    ));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 file has formatting issues; 1 error");
    expect(result.failures).toEqual([
      { id: "format.ts", file: "format.ts", message: "needs formatting" },
      {
        id: "bad.ts:1:7", file: "bad.ts", line: 1, column: 7,
        severity: "error", message: "SyntaxError: Variable declaration expected.",
        details: "> 1 | const = {\n    |       ^\n  2 |",
      },
    ]);
  });

  it("keeps syntax-only and non-file errors instead of reporting formatted files", async () => {
    const result = await parser.parse(makeCtx("", [
      "[error] /project/one.ts: SyntaxError: Missing value. (2:4)",
      "[error]   2 | const one =",
      "[error] /project/two.ts: SyntaxError: Missing expression. (3:8)",
      "[error]   3 | const two =",
    ].join("\n")));
    expect(result.summary).toBe("2 errors");
    expect(result.failures!.map(({ file, line, column, details }) => ({ file, line, column, details })))
      .toEqual([
        { file: "one.ts", line: 2, column: 4, details: "  2 | const one =" },
        { file: "two.ts", line: 3, column: 8, details: "  3 | const two =" },
      ]);
    const config = await parser.parse(makeCtx("", "[error] Invalid configuration file.\n[error] Unexpected token.\n"));
    expect(config.status).toBe("fail");
    expect(config.summary).toBe("1 error");
    expect(config.failures![0]).toMatchObject({
      message: "Invalid configuration file.", details: "Unexpected token.", severity: "error",
    });
    expect(config.failures![0].file).toBeUndefined();
  });

  it.each([false, true])("counts consecutive generic errors separately after syntax errors: %s", async (withSyntax) => {
    // Captured shape from local Prettier 3.8.3 on scratch .js/.unknown files.
    const generic = [
      'No parser could be inferred for file "/project/a.unknown".',
      'No parser could be inferred for file "/project/b.unknown".',
    ];
    const result = await parser.parse(makeCtx("", [
      ...(withSyntax ? [
        "[error] /project/bad.js: SyntaxError: Unexpected token (1:7)",
        "[error] > 1 | const = {",
        "[error]     |       ^",
        "[error]   2 |",
      ] : []),
      ...generic.map(message => `[error] ${message}`),
    ].join("\n")));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(withSyntax ? "3 errors" : "2 errors");
    expect(result.failures).toHaveLength(withSyntax ? 3 : 2);
    expect(result.failures!.slice(-2).map(f => f.message)).toEqual(generic);
    expect(new Set(result.failures!.map(f => f.id)).size).toBe(result.failures!.length);
    expect(result.failures!.slice(-2).every(f => f.details === undefined)).toBe(true);
    if (withSyntax) expect(result.failures![0].details).toBe("> 1 | const = {\n    |       ^\n  2 |");
  });

  it("retains fatal configuration details and stack frames without absorbing a separate error block", async () => {
    const result = await parser.parse(makeCtx("", [
      '[error] Invalid configuration for file "/project/bad.js":',
      "[error] YAML Error in /project/.prettierrc:",
      "[error] Expected flow map to end with }",
      "[error]     at loadConfig (/project/config.js:1:1)",
      "",
      '[error] No parser could be inferred for file "/project/a.unknown".',
    ].join("\n")));
    expect(result.summary).toBe("2 errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].details).toBe(
      "YAML Error in /project/.prettierrc:\nExpected flow map to end with }\n    at loadConfig (/project/config.js:1:1)",
    );
    expect(result.failures![1].message).toBe('No parser could be inferred for file "/project/a.unknown".');
  });

  it("counts the actual Prettier 3.8.3 invalid YAML configuration block as one error", async () => {
    // Local producer output, with scratch paths normalized to /project.
    const result = await parser.parse(makeCtx("Checking formatting...\n", [
      '[error] Invalid configuration for file "/project/sample.js":',
      "[error] YAML Error in /project/indent.yaml:",
      "[error] Nested mappings are not allowed in compact mappings",
    ].join("\n")));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error");
    expect(result.failures).toEqual([{
      id: "error:1",
      message: 'Invalid configuration for file "/project/sample.js":',
      severity: "error",
      details: "YAML Error in /project/indent.yaml:\nNested mappings are not allowed in compact mappings",
    }]);
  });

  it("does not attach a stderr excerpt to a stdout error", async () => {
    const result = await parser.parse(makeCtx(
      "[error] stdout error", "[error] stderr error",
    ));
    expect(result.failures!.map(f => f.message)).toEqual(["stdout error", "stderr error"]);
    expect(result.failures!.every(f => f.details === undefined)).toBe(true);
  });

  it("empty output → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
});
