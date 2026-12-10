import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/go-test-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gotest-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "go test -json ./...",
    argv: ["go", "test", "-json", "./..."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

function ndjson(...events: object[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n");
}

describe("go-test-json parser", () => {
  it("keeps the real Go build header and tab-indented have/want details", async () => {
    const output = fs.readFileSync(new URL("../fixtures/go-test-json/build-native-1.26.1.json", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "fail", summary: "1 package failed, 0 passed" });
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].details).toBe(
      "package: example.test/builddetails\nFAIL\texample.test/builddetails [build failed]\n" +
      "# example.test/builddetails [example.test/builddetails.test]\n" +
      "./build_test.go:4:52: too many arguments in call to expectsInt\n\thave (string, string)\n\twant (int)\n",
    );
  });

  it("keeps blank lines and whitespace across build-output event boundaries", async () => {
    const chunks = ["# example.test/dependency\n", "source.go:7: problem\n\n", "\tmore context  \n"];
    const result = await parser.parse(makeCtx(ndjson(
      ...chunks.map((Output) => ({ Action: "build-output", ImportPath: "example.test/dependency", Output })),
      { Action: "fail", Package: "example.test/p", FailedBuild: "example.test/dependency" },
    )));
    expect(result.failures![0].details).toBe("package: example.test/p\n" + chunks.join(""));
  });

  it("retains full package cleanup and build diagnostics beyond 500 characters", async () => {
    const long = "value".repeat(150);
    const output = "panic: cleanup [" + long + "]\n  second reason\n";
    const cleanup = await parser.parse(makeCtx(ndjson(
      { Action: "output", Package: "example.test/p", Output: output },
      { Action: "fail", Package: "example.test/p" },
    )));
    expect(cleanup.failures![0].message).toContain("[" + long + "]");
    expect(cleanup.failures![0].details).toBe("package: example.test/p\n" + output);
    const build = await parser.parse(makeCtx(ndjson(
      { Action: "build-output", ImportPath: "example.test/dependency", Output: "# example.test/dependency\nsource.go:7: " + long + "\nsource.go:8: second reason\n" },
      { Action: "fail", Package: "example.test/p", FailedBuild: "example.test/dependency" },
    )));
    expect(build.failures![0].message).toContain(long + "\nsource.go:8: second reason");
  });

  it("does not remove panic values that happen to be bracketed", async () => {
    const result = await parser.parse(makeCtx(ndjson(
      { Action: "output", Package: "p", Test: "TestPanic", Output: "panic: mismatch [1,2,3]\n" },
      { Action: "fail", Package: "p", Test: "TestPanic" },
      { Action: "fail", Package: "p" },
    )));
    expect(result.failures![0].message).toBe("mismatch [1,2,3]");
  });

  // Go 1.26.1: go test -json ./.... No package path is inferred from a basename.
  it("retains the real nested subtest identities, continuation and producer event count", async () => {
    const output = fs.readFileSync(new URL("../fixtures/go-test-json/native-1.26.1.json", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("3 failed, 0 passed");
    expect(result.failures!.map((f) => f.testId)).toEqual([
      "TestIdentity/case_[x,y]", "TestIdentity/case_[x,y]/nested", "TestIdentity",
    ]);
    expect(result.failures![1].details).toContain("native_test.go:5: outer\n          detail\n");
    expect(result.failures![0].details).toContain("package: example.test/native103\n");
  });

  it("extracts the full assertion split across real Go 1.26.1 output events", async () => {
    const output = fs.readFileSync(new URL("../fixtures/go-test-json/split-assertion-native-1.26.1.json", import.meta.url), "utf8");
    const message = "X".repeat(1300) + "UNIQUE_END";
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "fail", summary: "1 failed, 0 passed" });
    expect(result.failures).toEqual([{
      id: "TestChunk", testName: "TestChunk", testId: "TestChunk",
      file: "producer_test.go", line: 24, message,
      details: "package: example.test/replay\n=== RUN   TestChunk\n" +
        `    producer_test.go:24: ${message}\n--- FAIL: TestChunk (0.00s)\n`,
    }]);
  });

  it("honors real newlines and keeps fragments within each failed occurrence", async () => {
    const attempts = [
      ["earlier output\r\n    split_", "test.go:7: first", " message\r\n\r\n    next_test.go:9: later\n"],
      ["    repeat_test.go:12: last", " message"],
      ["unrelated tail\n"],
    ];
    const test = { Package: "p", Test: "TestRepeated" };
    const result = await parser.parse(makeCtx(ndjson(...attempts.flatMap((chunks) => [
      { ...test, Action: "run" },
      ...chunks.map((Output) => ({ ...test, Action: "output", Output })),
      { ...test, Action: "fail" },
    ]))));
    expect(result.summary).toBe("3 failed, 0 passed");
    expect(result.failures?.map(({ file, line, message }) => [file, line, message])).toEqual([
      ["split_test.go", 7, "first message"],
      ["repeat_test.go", 12, "last message"],
      [undefined, undefined, "test failed"],
    ]);
    expect(result.failures?.map(({ details }) => details)).toEqual(
      attempts.map((chunks) => "package: p\n" + chunks.join("")),
    );
  });

  it("retains every source message, continuation and panic after earlier logging", async () => {
    const output = [
      "=== RUN   TestIdentity/case_[x,y]\n",
      "    native_test.go:4: before panic\n",
      "    native_test.go:5: outer\n          detail\n",
      "    native_test.go:6: " + "long".repeat(200) + "\n",
      "panic: last reason [recovered, repanicked]\n",
      "example.test/p.TestIdentity(0x123)\n", "\t/project/native_test.go:8 +0x4\n",
    ];
    const result = await parser.parse(makeCtx(ndjson(
      { Action: "run", Package: "example.test/p", Test: "TestIdentity/case_[x,y]" },
      ...output.map((Output) => ({ Action: "output", Package: "example.test/p", Test: "TestIdentity/case_[x,y]", Output })),
      { Action: "fail", Package: "example.test/p", Test: "TestIdentity/case_[x,y]" },
      { Action: "fail", Package: "example.test/p" },
    )));
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      testName: "TestIdentity/case_[x,y]", testId: "TestIdentity/case_[x,y]",
      file: "native_test.go", line: 4,
      details: "package: example.test/p\n" + output.join(""),
    });
  });

  it("keeps repeated names scoped by package and does not invent package paths", async () => {
    const result = await parser.parse(makeCtx(ndjson(
      ...["example.test/a", "example.test/b"].flatMap((Package) => [
        { Action: "run", Package, Test: "TestSame" },
        { Action: "output", Package, Test: "TestSame", Output: "    foo_test.go:8: failure\n" },
        { Action: "fail", Package, Test: "TestSame" },
        { Action: "fail", Package },
      ]),
    )));
    expect(result.failures).toHaveLength(2);
    expect(result.failures!.map((f) => f.id)).toEqual(["example.test/a::TestSame", "example.test/b::TestSame"]);
    expect(result.failures!.map((f) => f.file)).toEqual(["foo_test.go", "foo_test.go"]);
    expect(result.failures![1].details).toContain("package: example.test/b\n");
  });

  it("assertion failure → file:line and message from t.Errorf output", async () => {
    const stdout = ndjson(
      { Action: "run", Package: "math-test", Test: "TestAdd" },
      { Action: "output", Package: "math-test", Test: "TestAdd", Output: "=== RUN   TestAdd\n" },
      { Action: "output", Package: "math-test", Test: "TestAdd", Output: "--- PASS: TestAdd (0.00s)\n" },
      { Action: "pass", Package: "math-test", Test: "TestAdd" },
      { Action: "run", Package: "math-test", Test: "TestMultiply" },
      { Action: "output", Package: "math-test", Test: "TestMultiply", Output: "=== RUN   TestMultiply\n" },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestMultiply",
        Output: "    math_test.go:14: expected 99, got 12\n",
      },
      { Action: "output", Package: "math-test", Test: "TestMultiply", Output: "--- FAIL: TestMultiply (0.00s)\n" },
      { Action: "fail", Package: "math-test", Test: "TestMultiply" },
      { Action: "fail", Package: "math-test", Elapsed: 0.1 }
    );
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 failed, 1 passed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      file: "math_test.go",
      line: 14,
      message: "expected 99, got 12",
    });
  });

  it("panic → message and user-code file:line from stack trace", async () => {
    const stdout = ndjson(
      { Action: "run", Package: "math-test", Test: "TestDoesNotPanic" },
      { Action: "output", Package: "math-test", Test: "TestDoesNotPanic", Output: "=== RUN   TestDoesNotPanic\n" },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestDoesNotPanic",
        Output: "--- FAIL: TestDoesNotPanic (0.00s)\n",
      },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestDoesNotPanic",
        Output: "panic: runtime error: invalid memory address or nil pointer dereference [recovered, repanicked]\n",
      },
      { Action: "output", Package: "math-test", Test: "TestDoesNotPanic", Output: "goroutine 23 [running]:\n" },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestDoesNotPanic",
        Output: "testing.tRunner.func1.2({0x1003f2be0, 0x10043cec0})\n",
      },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestDoesNotPanic",
        Output: "\t/usr/local/go/src/testing/testing.go:1974 +0x1a0\n",
      },
      {
        Action: "output",
        Package: "math-test",
        Test: "TestDoesNotPanic",
        Output: "math-test.TestDoesNotPanic(0x123)\n",
      },
      { Action: "output", Package: "math-test", Test: "TestDoesNotPanic", Output: "\t/project/math_test.go:20 +0x4\n" },
      { Action: "fail", Package: "math-test", Test: "TestDoesNotPanic" },
      { Action: "fail", Package: "math-test", Elapsed: 0.1 }
    );
    const result = await parser.parse(makeCtx(stdout, "/project"));
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toBe("runtime error: invalid memory address or nil pointer dereference [recovered, repanicked]");
    expect(result.failures![0].file).toBe("math_test.go");
    expect(result.failures![0].line).toBe(20);
  });

  it("all passing → status pass", async () => {
    const stdout = ndjson(
      { Action: "run", Package: "math-test", Test: "TestAdd" },
      { Action: "pass", Package: "math-test", Test: "TestAdd" },
      { Action: "pass", Package: "math-test", Elapsed: 0.1 }
    );
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → status error", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });
});
