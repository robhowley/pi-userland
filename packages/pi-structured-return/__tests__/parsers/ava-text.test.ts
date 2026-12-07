import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/ava-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ava-test-"));
  const stderrPath = path.join(dir, "stderr");
  const stdoutPath = path.join(dir, "stdout");
  const logPath = path.join(dir, "log");
  fs.writeFileSync(stderrPath, "");
  fs.writeFileSync(stdoutPath, stderr);
  fs.writeFileSync(logPath, stderr);
  return {
    command: "npx ava test_math.js --no-color",
    argv: ["npx", "ava", "test_math.js", "--no-color"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath,
  };
}

const FAILURE_OUTPUT = `
  ✔ adds two numbers correctly
  ✘ [fail]: multiplies two numbers correctly
  ✘ [fail]: does not divide by zero Error thrown in test
  ─

  multiplies two numbers correctly

  test_math.js:8

   7: test('multiplies two numbers correctly', t => {
   8:     t.is(3 * 4, 99);                           
   9: });                                            

  Difference (- actual, + expected):

  - 12
  + 99



  does not divide by zero

  Error thrown in test:

  TypeError {
    message: 'Cannot read properties of null (reading \\'value\\')',
  }

  TypeError: Cannot read properties of null (reading 'value')
      at /project/benchmarks/test-runners/ava/test_math.js:12:29
      at Test.callFn (file:///project/node_modules/ava/lib/test.js:525:26)
      at Test.run (file:///project/node_modules/ava/lib/test.js:534:33)

  ─

  2 tests failed
  1 test passed
`;

const SUCCESS_OUTPUT = `
  ✔ adds two numbers correctly
  ─

  1 test passed
`;

describe("ava-text parser", () => {
  it("parses assertion failure with expected/actual and file:line", async () => {
    const result = await parser.parse(makeCtx(FAILURE_OUTPUT));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 1 passed");
    expect(result.failures).toHaveLength(2);

    const assertion = result.failures![0];
    expect(assertion.id).toBe("multiplies two numbers correctly");
    expect(assertion.file).toBe("test_math.js");
    expect(assertion.line).toBe(8);
    const detail = FAILURE_OUTPUT.split("  ─")[1].split("\n  does not divide by zero\n")[0];
    expect(assertion.message).toBe(detail.split("  multiplies two numbers correctly\n")[1].trim());
    expect(assertion.problemKind).toBe("failure");
  });

  it("parses runtime error with message and file:line from stack", async () => {
    const result = await parser.parse(makeCtx(FAILURE_OUTPUT));
    const runtime = result.failures![1];
    expect(runtime.id).toBe("does not divide by zero");
    expect(runtime.file).toBe("benchmarks/test-runners/ava/test_math.js");
    expect(runtime.line).toBe(12);
    const detail = FAILURE_OUTPUT.split("\n  does not divide by zero\n")[1].split("  ─")[0];
    expect(runtime.message).toBe(detail.trim());
    expect(runtime.problemKind).toBe("error");
  });

  it("preserves AVA 7.0.0 native multiline and one-sided diffs and exceptions", async () => {
    // Captured with ava diagnostics.test.cjs --no-color. Stack roots and source
    // excerpt trailing padding are normalized; diagnostic content is unchanged.
    const output = fs.readFileSync(new URL("../fixtures/ava/diagnostics.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("3 failed, 0 passed");
    expect(result.failures).toHaveLength(3);
    expect(result.failures!.map((failure) => failure.id)).toEqual([
      "nested [x,y]", "one-sided [removed]", "runtime [outer]",
    ]);
    for (const [index, name] of ["nested [x,y]", "one-sided [removed]", "runtime [outer]"].entries()) {
      const nextName = ["one-sided [removed]", "runtime [outer]"][index];
      const expected = output.split(`\n  ${name}\n`)[1].split(nextName ? `\n  ${nextName}\n` : "\n  ─\n")[0].trim();
      expect(result.failures![index].message).toBe(expected);
    }
    expect(result.failures![0]).toMatchObject({ file: "diagnostics.test.cjs", line: 2 });
    expect(result.failures![1]).toMatchObject({ file: "diagnostics.test.cjs", line: 3 });
    expect(result.failures![2]).toMatchObject({ file: "diagnostics.test.cjs", line: 4, problemKind: "error" });
  });

  it.each([
    ["multiline diff", "Difference (- actual, + expected):\n\n  - {\n  -   first: 1,\n  -   second: 2,\n  + {\n  +   first: 3,\n  +   second: 4,\n      unchanged: true,\n    }"],
    ["actual only", "Difference (- actual, + expected):\n\n  - removed: true"],
    ["expected only", "Difference (- actual, + expected):\n\n  + added: true"],
    ["non-diff assertion", "Value is not truthy:\n\n  false"],
  ])("keeps the complete %s and associates adjacent tests", async (_kind, diagnostic) => {
    // Synthetic variants of the checked-in AVA text format, not native probes.
    const result = await parser.parse(makeCtx(`
  ✘ [fail]: values [x,y]
  ✘ [fail]: other values
  ─

  values [x,y]

  test_math.js:8:12

  ${diagnostic}

  other values

  test_math.js:20

  Difference (- actual, + expected):

  - left
  + right

  ─

  2 tests failed
`));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toEqual({
      id: "values [x,y]",
      testName: "values [x,y]",
      problemKind: "failure",
      file: "test_math.js",
      line: 8,
      column: 12,
      message: `test_math.js:8:12\n\n  ${diagnostic}`,
    });
    expect(result.failures![1]).toMatchObject({
      id: "other values",
      line: 20,
      message: "test_math.js:20\n\n  Difference (- actual, + expected):\n\n  - left\n  + right",
    });
  });

  it("all passing → status pass", async () => {
    const result = await parser.parse(makeCtx(SUCCESS_OUTPUT));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stderr → status error", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });

  it("file paths are relative to cwd", async () => {
    const result = await parser.parse(makeCtx(FAILURE_OUTPUT));
    const runtime = result.failures![1];
    // absolute /project/benchmarks/... becomes relative to /project
    expect(runtime.file).not.toMatch(/^\//);
    expect(runtime.file).toBe("benchmarks/test-runners/ava/test_math.js");
  });
});
