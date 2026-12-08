import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/unittest-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unittest-test-"));
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stderrPath, stderr);
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, "");
  return {
    command: "python3 -m unittest test_math.py",
    argv: ["python3", "-m", "unittest", "test_math.py"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

const REAL_FAILURE_OUTPUT = `.EF
======================================================================
ERROR: test_does_not_divide_by_zero (test_math.TestMath.test_does_not_divide_by_zero)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_math.py", line 12, in test_does_not_divide_by_zero
    result = 1 / 0
             ~~^~~
ZeroDivisionError: division by zero

======================================================================
FAIL: test_multiplies_two_numbers_correctly (test_math.TestMath.test_multiplies_two_numbers_correctly)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_math.py", line 9, in test_multiplies_two_numbers_correctly
    self.assertEqual(3 * 4, 99)
    ~~~~~~~~~~~~~~~~^^^^^^^^^^^
AssertionError: 12 != 99

----------------------------------------------------------------------
Ran 3 tests in 0.001s

FAILED (failures=1, errors=1)`;

describe("unittest-text parser", () => {
  it("keeps a standalone equals line in a real unittest failure body", async () => {
    const output = fs.readFileSync(new URL("../fixtures/unittest/separator.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "fail", summary: "1 failed, 0 passed" });
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({ testId: "test_separator.Cases.test_separator", file: "test_separator.py", line: 4 });
    expect(result.failures![0].message).toBe("AssertionError: before\n" + "=".repeat(70) + "\nafter separator");
    expect(result.failures![0].details).toContain(result.failures![0].message);
  });

  it("real output → assertion failure with expected/actual, runtime error with message", async () => {
    const result = await parser.parse(makeCtx(REAL_FAILURE_OUTPUT));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 1 passed");
    expect(result.failures).toHaveLength(2);

    // ERROR block
    const err = result.failures!.find((f) => f.rule === "error")!;
    expect(err.file).toBe("test_math.py");
    expect(err.line).toBe(12);
    expect(err.message).toBe("ZeroDivisionError: division by zero");

    // FAIL block
    const fail = result.failures!.find((f) => f.rule === "assertion")!;
    expect(fail.file).toBe("test_math.py");
    expect(fail.line).toBe(9);
    expect(fail.message).toBe("AssertionError: 12 != 99");
  });

  it("preserves Python 3.13.18 native failure and multiline exception output", async () => {
    // Captured with python3 -m unittest -v; only the scratch root is normalized.
    const output = fs.readFileSync(new URL("../fixtures/unittest/diagnostics.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed, 0 passed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      testId: "test_native.NativeEvidence.test_type_and_multiline",
      file: "test_native.py",
      line: 6,
      message: "TypeError: outer\n  detail",
      problemKind: "error",
    });
    expect(result.failures![1]).toMatchObject({
      testId: "test_native.NativeEvidence.test_identity",
      file: "test_native.py",
      line: 4,
      message: "AssertionError: {'nested': {'actual': 'left'}} != {'nested': {'expected': 'right'}}\n- {'nested': {'actual': 'left'}}\n+ {'nested': {'expected': 'right'}}",
      problemKind: "failure",
    });
  });

  it("keeps class-qualified identity, paired locations and full multiline diagnostics", async () => {
    // Python unittest traceback/diff format, extended with a helper frame and
    // two classes sharing a method name to prove association.
    const output = `FF
======================================================================
FAIL: test_values (test_native.First.test_values)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_native.py", line 4, in test_values
    helper()
  File "/project/helper.py", line 12, in helper
    raise AssertionError('values differ')
AssertionError: values differ

- {'first': 1, 'second': 2}
+ {'first': 3, 'second': 4}

======================================================================
ERROR: test_values (test_native.Second.test_values)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_native.py", line 20, in test_values
    raise TypeError('outer\\n  detail\\ncontext: retained')
TypeError: outer
  detail
context: retained

----------------------------------------------------------------------
Ran 2 tests in 0.001s

FAILED (failures=1, errors=1)`;
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("2 failed, 0 passed");
    expect(result.failures).toHaveLength(2);
    const [first, second] = result.failures!;
    expect(first).toMatchObject({
      id: "test_native.First.test_values",
      testId: "test_native.First.test_values",
      testName: "test_values",
      className: "test_native.First",
      file: "test_native.py",
      line: 4,
      origin: { file: "helper.py", line: 12 },
      problemKind: "failure",
      message: "AssertionError: values differ\n\n- {'first': 1, 'second': 2}\n+ {'first': 3, 'second': 4}",
    });
    expect(first.details).toBe(output.split("----------------------------------------------------------------------\n")[1].split("\n\n======================================================================")[0]);
    expect(second).toMatchObject({
      id: "test_native.Second.test_values",
      testId: "test_native.Second.test_values",
      className: "test_native.Second",
      problemKind: "error",
      file: "test_native.py",
      line: 20,
      message: "TypeError: outer\n  detail\ncontext: retained",
    });
    expect(second.details).not.toContain("values differ");
  });

  it("does not mistake assertion text for runner separators or footer lines", async () => {
    const message = `AssertionError: ${"=".repeat(70)}\n\nRan 99 tests in user text\nOK is user text\n${"-".repeat(20)}\n+ retained value`;
    const trace = `Traceback (most recent call last):\n  File "/project/test_native.py", line 4, in test_value\n    self.fail('bad')\n${message}`;
    const result = await parser.parse(makeCtx(`F
======================================================================
FAIL: test_value (test_native.Cases.test_value)
----------------------------------------------------------------------
${trace}

----------------------------------------------------------------------
Ran 1 test in 0.001s

FAILED (failures=1)`));
    expect(result.summary).toBe("1 failed, 0 passed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toBe(message);
    expect(result.failures![0].details).toBe(trace);
  });

  it("keeps subtest parameter text without counting one method twice", async () => {
    const block = (value: number) => `======================================================================
FAIL: test_value (test_native.Cases.test_value) (value=${value})
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_native.py", line 4, in test_value
    self.fail('bad')
AssertionError: bad
`;
    const result = await parser.parse(makeCtx(`${block(1)}\n${block(2)}
----------------------------------------------------------------------
Ran 1 test in 0.001s

FAILED (failures=2)`));
    expect(result.summary).toBe("1 failed, 0 passed");
    expect(result.failures!.map((failure) => failure.testId)).toEqual([
      "test_native.Cases.test_value (value=1)",
      "test_native.Cases.test_value (value=2)",
    ]);
  });

  it("all passing → status pass", async () => {
    const stderr = `...
----------------------------------------------------------------------
Ran 3 tests in 0.001s

OK`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("3 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stderr → status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
  });

  it("file paths relativized to cwd", async () => {
    const result = await parser.parse(makeCtx(REAL_FAILURE_OUTPUT, "/project"));
    for (const f of result.failures!) {
      expect(f.file).not.toContain("/project/");
      expect(f.file).toBe("test_math.py");
    }
  });

  it("skipped tests are not counted as passed", async () => {
    const stderr = `.sF
======================================================================
FAIL: test_fail (test_math.TestMath.test_fail)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/project/test_math.py", line 8, in test_fail
    self.assertEqual(1, 2)
    ~~~~~~~~~~~~~~~~^^^^^^
AssertionError: 1 != 2

----------------------------------------------------------------------
Ran 3 tests in 0.001s

FAILED (failures=1, skipped=1)`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    // 3 total - 1 failed - 1 skipped = 1 passed (not 2)
    expect(result.summary).toBe("1 failed, 1 passed");
    expect(result.failures).toHaveLength(1);
  });

  it("all passing with skips → correct passed count", async () => {
    const stderr = `.s
----------------------------------------------------------------------
Ran 2 tests in 0.001s

OK (skipped=1)`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 passed");
  });
});
