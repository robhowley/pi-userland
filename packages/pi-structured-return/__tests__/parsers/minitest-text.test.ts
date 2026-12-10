import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/minitest-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minitest-text-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "ruby test/math_test.rb",
    argv: ["ruby", "test/math_test.rb"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

const PASSING_OUTPUT = `Run options: --seed 12345

# Running:

...

Finished in 0.001s, 3000.0 runs/s, 3000.0 assertions/s.

3 runs, 3 assertions, 0 failures, 0 errors, 0 skips
`;

const MIXED_OUTPUT = `Run options: --seed 12345

# Running:

EF.

Finished in 0.001s, 3000.0 runs/s, 2000.0 assertions/s.

  1) Error:
MathTest#test_does_not_divide_by_zero:
ZeroDivisionError: divided by 0
    /project/test/math_test.rb:13:in 'Integer#/'
    /project/test/math_test.rb:13:in 'MathTest#test_does_not_divide_by_zero'

  2) Failure:
MathTest#test_multiplies_two_numbers_correctly [/project/test/math_test.rb:9]:
Expected: 99
  Actual: 12

3 runs, 2 assertions, 1 failures, 1 errors, 0 skips
`;

describe("minitest-text parser", () => {
  it("all passing → status pass, summary reflects passed count", async () => {
    const result = await parser.parse(makeCtx(PASSING_OUTPUT));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("3 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("mix of failure and error → status fail, correct counts", async () => {
    const result = await parser.parse(makeCtx(MIXED_OUTPUT, "/project"));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 1 passed");
    expect(result.failures).toHaveLength(2);
  });

  it("assertion failure → file, line, and expected/actual message", async () => {
    const result = await parser.parse(makeCtx(MIXED_OUTPUT, "/project"));
    const failure = result.failures!.find((f) => f.id?.includes("multiplies"));
    expect(failure?.file).toBe("test/math_test.rb");
    expect(failure?.line).toBe(9);
    expect(failure?.message).toBe("Expected: 99\n  Actual: 12");
  });

  it("unexpected error → file, line from backtrace, exception type and full diagnostic", async () => {
    const result = await parser.parse(makeCtx(MIXED_OUTPUT, "/project"));
    const error = result.failures!.find((f) => f.id?.includes("divide_by_zero"));
    expect(error?.file).toBe("test/math_test.rb");
    expect(error?.line).toBe(13);
    expect(error?.message).toBe("ZeroDivisionError: divided by 0\n    /project/test/math_test.rb:13:in 'Integer#/'\n    /project/test/math_test.rb:13:in 'MathTest#test_does_not_divide_by_zero'");
    expect(error?.rule).toBe("ZeroDivisionError");
  });

  it("preserves Minitest 6.0.0 native identity, values, type and multiline error location", async () => {
    // Captured with ruby native_test.rb on Ruby 4.0.10, unchanged producer output.
    const output = fs.readFileSync(new URL("../fixtures/minitest/diagnostics.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed, 0 passed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      testId: "NativeEvidenceTest#test_identity",
      className: "NativeEvidenceTest",
      file: "native_test.rb",
      line: 4,
      message: 'Expected: {nested: {expected: "right"}}\n  Actual: {nested: {actual: "left"}}',
    });
    expect(result.failures![1]).toMatchObject({
      testId: "NativeEvidenceTest#test_type_and_multiline",
      file: "native_test.rb",
      line: 7,
      rule: "TypeError",
      message: "TypeError: outer\n  detail\n    native_test.rb:7:in 'NativeEvidenceTest#test_type_and_multiline'",
    });
  });

  it("retains complete multiline failures and errors without crossing test blocks", async () => {
    // Minitest 6.0.0 producer format, extended with a blank-line diff,
    // repeated method names and a skipped block to prove association.
    const failureBody = "Expected: {first: 3, second: 4}\n  Actual: {first: 1, second: 2}\n\n@@ -1,2 +1,2 @@\n- first: 1\n- second: 2\n+ first: 3\n+ second: 4";
    const errorBody = "TypeError: outer\n  detail\n\nmore context\n    ./helper.rb:12:in 'call'\n    ./test/native_test.rb:20:in 'test_values'";
    const result = await parser.parse(makeCtx(`Run options: --seed 1

  1) Failure:
FirstTest#test_values [./test/native_test.rb:4]:
${failureBody}

  2) Error:
SecondTest#test_values:
${errorBody}

  3) Skipped:
ThirdTest#test_values [./test/native_test.rb:30]:
not implemented

3 runs, 1 assertions, 1 failures, 1 errors, 1 skips
`));
    expect(result.summary).toBe("2 failed, 0 passed");
    expect(result.failures).toEqual([
      {
        id: "FirstTest#test_values",
        testId: "FirstTest#test_values",
        className: "FirstTest",
        testName: "test_values",
        problemKind: "failure",
        file: "test/native_test.rb",
        line: 4,
        message: failureBody,
      },
      {
        id: "SecondTest#test_values",
        testId: "SecondTest#test_values",
        className: "SecondTest",
        testName: "test_values",
        problemKind: "error",
        rule: "TypeError",
        file: "helper.rb",
        line: 12,
        message: errorBody,
      },
    ]);
  });

  it("keeps all 100 failures when Minitest stops padding the ordinal", async () => {
    const expected = Array.from({ length: 100 }, (_, i) => ({
      id: `StressTest#test_value_${i + 1}`,
      testId: `StressTest#test_value_${i + 1}`,
      className: "StressTest",
      testName: `test_value_${i + 1}`,
      problemKind: "failure",
      file: "test/stress_test.rb",
      line: i + 4,
      message: `Expected: ${i + 1}\n  Actual: ${i}`,
    }));
    const blocks = expected.map((failure, i) =>
      `${String(i + 1).padStart(3)}) Failure:\n${failure.id} [./${failure.file}:${failure.line}]:\n${failure.message}`,
    );
    const result = await parser.parse(makeCtx(
      `${blocks.join("\n\n")}\n\n500 runs, 500 assertions, 100 failures, 0 errors, 0 skips\n`,
    ));
    expect(result.summary).toBe("100 failed, 400 passed");
    expect(result.failures).toHaveLength(100);
    expect(result.failures).toEqual(expected);
  });

  it("keeps header-like text in diagnostics and recognizes real unpadded errors and skips", async () => {
    const failureBody = `Expected: a multiline diagnostic
100) Failure:
QuotedTest#test_value [quoted_test.rb:9]:

100) Error:
More context:
  This is still part of the assertion.`;
    const errorBody = "TypeError: outer\n    ./test/stress_test.rb:13:in 'test_error'";
    const result = await parser.parse(makeCtx(` 99) Failure:
StressTest#test_value [./test/stress_test.rb:8]:
${failureBody}

100) Error:
Stress spec#test_error:
${errorBody}

101) Skipped:
StressTest#test_skip [./test/stress_test.rb:18]:
not implemented

101 runs, 100 assertions, 99 failures, 1 errors, 1 skips
`));
    expect(result.failures).toEqual([
      {
        id: "StressTest#test_value",
        testId: "StressTest#test_value",
        className: "StressTest",
        testName: "test_value",
        problemKind: "failure",
        file: "test/stress_test.rb",
        line: 8,
        message: failureBody,
      },
      {
        id: "Stress spec#test_error",
        testId: "Stress spec#test_error",
        className: "Stress spec",
        testName: "test_error",
        problemKind: "error",
        rule: "TypeError",
        file: "test/stress_test.rb",
        line: 13,
        message: errorBody,
      },
    ]);
  });

  it("absolute paths in output → made relative to cwd", async () => {
    const result = await parser.parse(makeCtx(MIXED_OUTPUT, "/project"));
    for (const f of result.failures!) {
      expect(f.file).not.toContain("/project");
    }
  });

  it("relative paths in output → kept relative", async () => {
    const output = MIXED_OUTPUT.replace(/\/project\/test\//g, "./test/").replace(/\/project\/test\//g, "./test/");
    const result = await parser.parse(makeCtx(output, "/project"));
    const failure = result.failures!.find((f) => f.id?.includes("multiplies"));
    expect(failure?.file).toBe("test/math_test.rb");
  });

  it("no minitest output → status error, no crash", async () => {
    const result = await parser.parse(makeCtx("something completely different"));
    expect(result.status).toBe("error");
  });

  it("empty stdout → status error, no crash", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });
});
