import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/mocha-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mocha-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "mocha test_math.js --reporter json",
    argv: ["mocha", "test_math.js", "--reporter", "json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("mocha-json parser", () => {
  it("does not attach an exception origin line to a different test file", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({
      stats: { passes: 0, failures: 1 }, failures: [{
        fullTitle: "suite helper failure", file: "/project/test/case.js",
        err: { message: "from helper", stack: "Error: from helper\n    at helper (/project/src/helper.js:42:8)" },
      }],
    })));
    expect(result.failures![0]).toMatchObject({
      file: "test/case.js", origin: { file: "src/helper.js", line: 42 },
    });
    expect(result.failures![0].line).toBeUndefined();
  });

  // Mocha 11.7.5: mocha failures.test.cjs --reporter json. Paths normalized to /project.
  it("retains the real JSON reporter's serialized operands and multiline error", async () => {
    const report = JSON.parse(fs.readFileSync(new URL("../fixtures/mocha-json/native-11.7.5.json", import.meta.url), "utf8"));
    const result = await parser.parse(makeCtx(JSON.stringify(report)));
    expect(result.failures).toHaveLength(2);
    expect(result.summary).toBe("2 failed, 0 passed, 1 pending");
    for (const [index, failure] of result.failures!.entries()) {
      expect(failure.testId).toBe(report.failures[index].fullTitle);
      expect(failure.message).toContain(report.failures[index].err.message);
      expect(JSON.parse(failure.details!)).toEqual(report.failures[index].err);
    }
    // Mocha serializes these objects to display strings. Do not pretend they are JSON objects.
    expect(typeof JSON.parse(result.failures![0].details!).actual).toBe("string");
    expect(result.failures![1].message).toBe("outer\n  detail");
  });

  it("retains typed operands, multiline errors, operator and exact title", async () => {
    const err = {
      name: "AssertionError", code: "ERR_ASSERTION", operator: "deepStrictEqual",
      message: "objects differ\n  second reason",
      expected: { nested: [null, false, "2", 2, { value: "right\nnext" }] },
      actual: { nested: [null, true, 2, "2", { value: "left\nnext" }] },
      stack: "AssertionError: objects differ\n    at Context.<anonymous> (/project/test.js:9:17)",
    };
    const result = await parser.parse(makeCtx(JSON.stringify({
      stats: { passes: 0, failures: 1 }, failures: [{
        title: "case [x,y]", fullTitle: "suite case [x,y]", file: "/project/test.js", err,
      }],
    })));
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      testName: "case [x,y]", testId: "suite case [x,y]", file: "test.js", line: 9,
      rule: "ERR_ASSERTION",
    });
    expect(result.failures![0].message).toContain("objects differ\n  second reason");
    expect(result.failures![0].message).toContain(JSON.stringify(err.expected));
    expect(result.failures![0].message).toContain(JSON.stringify(err.actual));
    expect(JSON.parse(result.failures![0].details!)).toEqual(err);
  });

  it("retains one-sided null operands and complete runtime messages", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({
      stats: { passes: 0, failures: 2 },
      failures: [
        { fullTitle: "one-sided", err: { message: "missing\nvalue", actual: null } },
        { fullTitle: "throws", err: { name: "TypeError", message: "outer\n  detail" } },
      ],
    })));
    expect(result.failures![0].message).toBe("missing\nvalue\nactual: null");
    expect(result.failures![1]).toMatchObject({ rule: "TypeError", message: "outer\n  detail" });
  });

  it("assertion failure → expected/actual in message, file:line from stack", async () => {
    const stdout = JSON.stringify({
      stats: { passes: 1, failures: 1 },
      failures: [
        {
          title: "multiplies two numbers correctly",
          fullTitle: "basic math multiplies two numbers correctly",
          file: "/project/test_math.js",
          err: {
            stack:
              "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n12 !== 99\n\n    at Context.<anonymous> (test_math.js:9:12)\n    at process.processImmediate (node:internal/timers:504:21)",
            message: "Expected values to be strictly equal:\n\n12 !== 99\n",
            actual: "12",
            expected: "99",
            operator: "strictEqual",
            code: "ERR_ASSERTION",
            name: "AssertionError",
          },
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 failed, 1 passed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toBe('Expected values to be strictly equal:\n\n12 !== 99\n\nexpected "99", got "12"');
    expect(result.failures![0].file).toBe("test_math.js");
    expect(result.failures![0].line).toBe(9);
    expect(result.failures![0].rule).toBe("ERR_ASSERTION");
  });

  it("runtime error → message from err.message, file:line from stack", async () => {
    const stdout = JSON.stringify({
      stats: { passes: 1, failures: 1 },
      failures: [
        {
          title: "does not divide by zero",
          fullTitle: "basic math does not divide by zero",
          file: "/project/test_math.js",
          err: {
            stack:
              "TypeError: Cannot read properties of null (reading 'value')\n    at Context.<anonymous> (test_math.js:13:29)\n    at process.processImmediate (node:internal/timers:504:21)",
            message: "Cannot read properties of null (reading 'value')",
          },
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.failures![0].message).toBe("Cannot read properties of null (reading 'value')");
    expect(result.failures![0].file).toBe("test_math.js");
    expect(result.failures![0].line).toBe(13);
  });

  it("all passing → status pass", async () => {
    const stdout = JSON.stringify({ stats: { passes: 3, failures: 0 }, failures: [] });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("3 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → status error", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });

  it("file paths relativized to cwd", async () => {
    const stdout = JSON.stringify({
      stats: { passes: 0, failures: 1 },
      failures: [
        {
          title: "fails",
          fullTitle: "suite fails",
          file: "/project/test/foo.js",
          err: {
            stack: "Error: oops\n    at Context.<anonymous> (/project/test/foo.js:5:10)",
            message: "oops",
          },
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout, "/project"));
    expect(result.failures![0].file).toBe("test/foo.js");
  });
});
