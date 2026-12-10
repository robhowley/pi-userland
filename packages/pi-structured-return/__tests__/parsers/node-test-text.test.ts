import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/node-test-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-test-text-"));
  const stdoutPath = path.join(dir, "stdout");
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, "");
  return {
    command: "node --test",
    argv: ["node", "--test"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

function readCapture(name: string): string {
  return fs.readFileSync(new URL(`../fixtures/node-test-text/${name}.txt`, import.meta.url), "utf8");
}

function capturedDetails(output: string): string[] {
  return output.split(/\r?\n\r?\ntest at [^\n]+\n✖ [^\n]+\n/).slice(1).map((body) => body.trimEnd());
}

describe("node-test-text parser", () => {
  // Node v24.22.3: node --test --test-reporter=spec. Paths normalized to /project.
  it("retains the real spec reporter's complete object diff and nested exception", async () => {
    const output = readCapture("native-24.22.3");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ testName: "identity [x,y], nested diff", line: 3, column: 1, rule: "ERR_ASSERTION" });
    expect(result.failures![0].details).toContain("operator: 'deepStrictEqual'");
    expect(result.failures![0].details).toContain("expected: { nested: { expected: 'right' } }");
    expect(result.failures![1].details).toContain("cause: RangeError [Error]: inner");
    expect(result.failures![1].message).toContain("TypeError [Error]: outer\n    detail");
    expect(result.failures![0].origin).toEqual({ file: "failures.test.cjs", line: 3 });
    expect(result.failures!.map((failure) => failure.details)).toEqual(capturedDetails(output));
  });

  // Node v24.24.0: node --test --test-reporter=spec. Paths and blank-line padding normalized.
  it.each(["LF", "CRLF"])("keeps the literal heading text and both declaration positions (%s)", async (lineEnding) => {
    const capture = readCapture("literal-marker-24.24.0");
    const output = lineEnding === "CRLF" ? capture.replaceAll("\n", "\r\n") : capture;
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed");
    expect(result.failures).toMatchObject([
      {
        id: "literal-marker.test.cjs:3:1:reports literal marker",
        testName: "reports literal marker", file: "literal-marker.test.cjs", line: 3, column: 1,
        rule: "Error", message: "  Error: text before ✖ failing tests: text after",
        origin: { file: "literal-marker.test.cjs", line: 4 },
      },
      {
        id: "literal-marker.test.cjs:7:1:keeps the following independent failure",
        testName: "keeps the following independent failure", file: "literal-marker.test.cjs", line: 7, column: 1,
        rule: "TypeError", message: "  TypeError [Error]: unrelated failure",
        origin: { file: "literal-marker.test.cjs", line: 8 },
      },
    ]);
    expect(result.failures!.map((failure) => failure.details)).toEqual(capturedDetails(output));
  });

  it.each(["✖ failing tests: (1ms)", "✖ failing tests: ", "  ✖ failing tests:"])(
    "does not treat %j as the section heading",
    async (lookalike) => {
      const output = readCapture("literal-marker-24.24.0").replace("\n✖ failing tests:\n", `\n${lookalike}\n`);
      const result = await parser.parse(makeCtx(output));
      expect(result.summary).toBe("2 failed");
      expect(result.failures).toEqual([]);
    },
  );

  it("splits only at the first complete heading line", async () => {
    const output = readCapture("literal-marker-24.24.0").replace(
      "test at literal-marker.test.cjs:7:1",
      "✖ failing tests:\n\ntest at literal-marker.test.cjs:7:1",
    );
    const result = await parser.parse(makeCtx(output));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].details?.endsWith("✖ failing tests:")).toBe(true);
    expect(result.failures![1].testName).toBe("keeps the following independent failure");
  });

  // Error.stackTraceLimit = 1: both sole outer frames carry inspect's opening brace.
  it("uses the short outer stacks rather than the nested cause", async () => {
    const output = readCapture("short-stack-24.24.0");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed");
    expect(result.failures).toMatchObject([
      {
        id: "short-stack.test.cjs:14:1:uses the first local frame",
        file: "short-stack.test.cjs", line: 14, column: 1,
        rule: "TypeError", message: "  TypeError [Error]: outer",
        origin: { file: "short-stack.test.cjs", line: 9 },
      },
      {
        id: "short-stack.test.cjs:15:1:has a single assertion frame",
        file: "short-stack.test.cjs", line: 15, column: 1,
        rule: "ERR_ASSERTION", message: expect.stringContaining("- 'expected'"),
        origin: { file: "short-stack.test.cjs", line: 15 },
      },
    ]);
    expect(result.failures!.map((failure) => failure.details)).toEqual(capturedDetails(output));
  });

  // The outer error was created with stackTraceLimit = 0 or has only an internal frame.
  it("retains cause stacks even when there is no eligible outer frame", async () => {
    const output = readCapture("missing-stack-24.24.0");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed");
    expect(result.failures).toMatchObject([
      { testName: "retains a cause without assigning it as the origin", file: "missing-stack.test.cjs", line: 3, column: 1 },
      { testName: "does not assign an origin to a non-local outer stack", file: "missing-stack.test.cjs", line: 12, column: 1 },
    ]);
    expect(result.failures!.map((failure) => failure.origin)).toEqual([undefined, undefined]);
    expect(result.failures!.map((failure) => failure.details)).toEqual(capturedDetails(output));
  });

  it("retains names, columns, full diff, operand metadata and nested causes", async () => {
    const first = [
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
      "  + actual - expected", "    {", "  +   first: 'left',", "  -   first: 'right',",
      "  +   second: null", "  -   second: false", "    }",
      "      at TestContext.<anonymous> (/project/test.cjs:4:50) {",
      "    actual: { first: 'left', second: null },",
      "    expected: { first: 'right', second: false },", "    operator: 'deepStrictEqual'", "  }",
    ].join("\n");
    const second = [
      "  TypeError [Error]: outer", "    detail",
      "      at TestContext.<anonymous> (/project/test.cjs:8:49) {",
      "    cause: RangeError [Error]: inner", "        at inner (/project/helper.cjs:2:7)", "  }",
    ].join("\n");
    const output = "ℹ pass 0\nℹ fail 2\n\n✖ failing tests:\n\n" +
      "test at /project/test.cjs:3:1\n✖ identity (x,y), diff (1ms)\n" + first + "\n\n" +
      "test at /project/test.cjs:7:2\n✖ identity [x,y], throws (2ms)\n" + second;
    const result = await parser.parse(makeCtx(output));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      testName: "identity (x,y), diff", file: "test.cjs", line: 3, column: 1,
      rule: "ERR_ASSERTION", details: first,
    });
    expect(result.failures![1]).toMatchObject({
      testName: "identity [x,y], throws", file: "test.cjs", line: 7, column: 2,
      rule: "TypeError", details: second,
    });
    expect(result.failures![0].message).toContain("-   second: false");
    expect(result.failures![1].details).toContain("RangeError [Error]: inner");
  });

  it("mixed pass/fail → correct summary, file:line, and assertion messages", async () => {
    const cwd = "/project";
    const stdout = `▶ math
  ✔ adds two numbers correctly (0.329ms)
  ✖ multiplies two numbers correctly (0.466ms)
  ✖ does not divide by zero (5.098ms)
✖ math (6.373ms)
ℹ tests 3
ℹ suites 1
ℹ pass 1
ℹ fail 2
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 68.049

✖ failing tests:

test at /project/src/test_math.mjs:9:3
✖ multiplies two numbers correctly (0.466ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  
  12 !== 99
  
      at TestContext.<anonymous> (file:///project/src/test_math.mjs:10:12)
      at Test.runInAsyncScope (node:async_hooks:226:14)

test at /project/src/test_math.mjs:13:3
✖ does not divide by zero (5.098ms)
  AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:
  
    assert.ok(isFinite(result))
  
      at TestContext.<anonymous> (file:///project/src/test_math.mjs:15:12)`;
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 1 passed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/test_math.mjs");
    expect(result.failures![0].line).toBe(9);
    expect(result.failures![0].origin).toEqual({ file: "src/test_math.mjs", line: 10 });
    expect(result.failures![0].message).toContain("12 !== 99");
    expect(result.failures![1].message).toContain("assert.ok(isFinite(result))");
    // The primary message excludes frames; details retain the complete block.
    expect(result.failures![0].message).not.toContain("at Test");
  });

  it("all passing → status pass, no failures", async () => {
    const stdout = `▶ math
  ✔ adds correctly (0.2ms)
✔ math (1ms)
ℹ tests 1
ℹ suites 1
ℹ pass 1
ℹ fail 0
ℹ duration_ms 50.0`;
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("non-assertion error (TypeError) → captures error message", async () => {
    const cwd = "/project";
    const stdout = `▶ suite
  ✖ throws type error (1ms)
✖ suite (2ms)
ℹ tests 1
ℹ suites 1
ℹ pass 0
ℹ fail 1
ℹ duration_ms 50.0

✖ failing tests:

test at /project/src/test.mjs:5:3
✖ throws type error (1ms)
  TypeError: Cannot read properties of null (reading 'foo')
      at TestContext.<anonymous> (file:///project/src/test.mjs:6:10)
      at Test.runInAsyncScope (node:async_hooks:226:14)`;
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toContain("Cannot read properties of null");
    expect(result.failures![0].message).not.toContain("at Test");
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
});
