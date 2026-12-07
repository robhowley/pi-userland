import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/cargo-test";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(logContent: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cargo-test-test-"));
  const stdoutPath = path.join(dir, "stdout");
  const stderrPath = path.join(dir, "stderr");
  const logPath = path.join(dir, "combined.log");
  fs.writeFileSync(stdoutPath, logContent);
  fs.writeFileSync(stderrPath, "");
  fs.writeFileSync(logPath, logContent);
  return {
    command: "cargo test",
    argv: ["cargo", "test"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath,
  };
}

// Realistic cargo test output with Rust 1.73+ panic format
const REAL_OUTPUT_NEW_FORMAT = `   Compiling math v0.1.0 (/project)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 1.23s
     Running unittests src/lib.rs (target/debug/deps/math-abc123)

running 3 tests
test tests::adds_two_numbers_correctly ... ok
test tests::multiplies_two_numbers_correctly ... FAILED
test tests::does_not_panic ... FAILED

failures:

---- tests::multiplies_two_numbers_correctly stdout ----

thread 'tests::multiplies_two_numbers_correctly' (12345) panicked at src/lib.rs:20:9:
assertion \`left == right\` failed
  left: 12
 right: 99

---- tests::does_not_panic stdout ----

thread 'tests::does_not_panic' (12346) panicked at src/lib.rs:26:18:
index out of bounds: the len is 0 but the index is 0
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    tests::does_not_panic
    tests::multiplies_two_numbers_correctly

test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`--lib\`
`;

// Pre-1.73 panic format
const OLD_FORMAT_PANIC = `running 2 tests
test tests::foo ... FAILED
test tests::bar ... ok

failures:

---- tests::foo stdout ----
thread 'tests::foo' panicked at 'assertion failed: \`(left == right)\`
  left: \`5\`,
 right: \`10\`', src/lib.rs:8:5

failures:
    tests::foo

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

const ALL_PASSING = `running 2 tests
test tests::a ... ok
test tests::b ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

const COMPILE_ERROR = `   Compiling math v0.1.0 (/project)
error[E0308]: mismatched types
 --> src/lib.rs:5:20
  |
5 |     let x: i32 = "oops";
  |                  ^^^^^^ expected \`i32\`, found \`&str\`

error: could not compile \`math\` due to 1 previous error
`;

describe("cargo-test parser", () => {
  it("keeps user section markers and error prefixes inside real captured output", async () => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-test/captured-markers-1.88.0.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "fail", summary: "1 failed, 0 passed" });
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      testId: "captured_markers", file: "src/lib.rs", line: 4, column: 5,
    });
    expect(result.failures![0].details).toContain("before\nfailures:\nerror: expected text\nsuccesses:\nafter");
    expect(result.failures![0].details).not.toContain("    captured_markers");
  });

  it.each([
    "---- other stdout ----",
    "failures:\n    captured_markers\n\ntest result: FAILED. 7 passed; 1 failed; 0 ignored;",
  ])("keeps saved reporter delimiters inside the original failure (%j)", async (saved) => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-test/captured-markers-1.88.0.txt", import.meta.url), "utf8")
      .replace("before\n", `before\n${saved}\n`);
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "fail", summary: "1 failed, 0 passed" });
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      testId: "captured_markers", file: "src/lib.rs", line: 4, column: 5,
      details: `before\n${saved}\nfailures:\nerror: expected text\nsuccesses:\nafter\n\n` +
        "thread 'captured_markers' panicked at src/lib.rs:4:5:\nactual failure\n" +
        "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    });
    const aggregate = await parser.parse(makeCtx(ALL_PASSING + output + output));
    expect(aggregate).toMatchObject({ status: "fail", summary: "2 failed, 2 passed" });
    expect(aggregate.failures).toEqual([result.failures![0], result.failures![0]]);
  });

  it("does not turn real passing --nocapture test output into compiler diagnostics", async () => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-test/nocapture-1.88.0.txt", import.meta.url), "utf8");
    expect(output).toContain("error: expected text\nwarning: expected text");
    const result = await parser.parse(makeCtx(output));
    expect(result).toMatchObject({ status: "pass", summary: "1 passed", failures: [] });
  });

  it("extracts a real Cargo compile failure from the same test invocation", async () => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-test/compile-native-1.88.0.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.status).toBe("error");
    expect(result.summary).toBe("compilation failed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({ severity: "error", rule: "E0308", file: "src/lib.rs", line: 3, column: 18 });
    expect(result.failures![0].details).toContain('let _: i32 = "oops";');
    expect(result.failures![0].details).toContain("expected due to this");
  });

  it("retains warnings on a successful test run", async () => {
    const result = await parser.parse(makeCtx(
      "warning: unused variable: `x`\n --> src/lib.rs:2:9\n  |\n2 | let x = 1;\n\n" + ALL_PASSING,
    ));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("2 passed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({ severity: "warning", file: "src/lib.rs", line: 2, column: 9 });
  });

  it.each(["", "failures:\n"])("keeps saved stdout summaries out of aggregate counts (%j)", async (prefix) => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-saved-summary.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output.replace("test result: ok. 7 passed", prefix + "test result: ok. 7 passed")));
    expect(result.summary).toBe("1 failed, 0 passed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].details).toContain("test result: ok. 7 passed");
  });

  it("aggregates real binary footers and keeps ignored counts", async () => {
    const result = await parser.parse(makeCtx(
      ALL_PASSING + "\n" + REAL_OUTPUT_NEW_FORMAT +
      "\ntest result: ok. 0 passed; 0 failed; 3 ignored; 0 measured; 0 filtered out;\n",
    ));
    expect(result.summary).toBe("2 failed, 3 passed, 3 ignored");
    expect(result.failures).toHaveLength(2);
  });

  it("uses scoped fallback advice only when same-run diagnostics are unavailable", async () => {
    const result = await parser.parse(makeCtx("build interrupted\n"));
    expect(result.status).toBe("error");
    expect(result.failures).toHaveLength(0);
    expect(result.summary).toContain("cargo test --no-run --message-format=json");
    expect(result.summary).toContain("same package/features/target selection");
  });

  // Rust/Cargo 1.88.0: cargo test --offline --color never. Paths normalized to /project.
  it("retains the real panic's custom message, every operand and ignored count", async () => {
    const output = fs.readFileSync(new URL("../fixtures/cargo-test/native-1.88.0.txt", import.meta.url), "utf8");
    const result = await parser.parse(makeCtx(output));
    expect(result.summary).toBe("1 failed, 0 passed, 1 ignored");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({ testName: "multiline_values", file: "src/lib.rs", line: 4, column: 5 });
    expect(result.failures![0].details).toContain("before assertion\n  context");
    expect(result.failures![0].message).toContain("failed: custom\n  detail");
    expect(result.failures![0].message).toContain('left: ["left\\nline2", "extra-left"]');
    expect(result.failures![0].message).toContain('right: ["right\\nline2", "extra-right"]');
  });

  it("retains multiline operands, custom context, notes, columns and ignored counts", async () => {
    const body = [
      "before assertion", "  context",
      "thread 'case_[x,y]' (123) panicked at src/lib.rs:4:5:",
      "assertion `left == right` failed: custom", "  detail",
      "  left: [", "    \"left\",", "    \"extra-left\"", "  ]",
      " right: [", "    \"right\",", "    \"extra-right\"", "  ]",
      "note: preserve this note",
    ].join("\n");
    const result = await parser.parse(makeCtx(
      "failures:\n\n---- case_[x,y] stdout ----\n" + body +
      "\n\nfailures:\n    case_[x,y]\n\ntest result: FAILED. 0 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out;\n"
    ));
    expect(result.summary).toBe("1 failed, 0 passed, 2 ignored");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0]).toMatchObject({
      testName: "case_[x,y]", testId: "case_[x,y]", file: "src/lib.rs", line: 4, column: 5,
      details: body,
    });
    expect(result.failures![0].message).toContain('    "extra-left"');
    expect(result.failures![0].message).toContain('    "extra-right"');
  });

  it("extracts same-run compile errors and warnings without another build", async () => {
    const output = "warning: unused variable: `x`\n --> src/lib.rs:2:9\n  |\n2 | let x = 1;\n\n" + COMPILE_ERROR;
    const result = await parser.parse(makeCtx(output));
    expect(result.status).toBe("error");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ severity: "warning", file: "src/lib.rs", line: 2, column: 9 });
    expect(result.failures![1]).toMatchObject({ severity: "error", rule: "E0308", file: "src/lib.rs", line: 5, column: 20 });
    expect(result.failures![1].details).toContain('let x: i32 = "oops";');
    expect(result.summary).not.toContain("run `cargo build");
  });

  describe("Rust 1.73+ panic format", () => {
    it("2 failed, 1 passed → correct summary and failure details", async () => {
      const result = await parser.parse(makeCtx(REAL_OUTPUT_NEW_FORMAT));
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("2 failed, 1 passed");
      expect(result.failures).toHaveLength(2);
    });

    it("assertion failure has file, line, and complete left/right message", async () => {
      const result = await parser.parse(makeCtx(REAL_OUTPUT_NEW_FORMAT));
      const f = result.failures!.find((f) => f.id.includes("20"));
      expect(f).toBeDefined();
      expect(f!.file).toBe("src/lib.rs");
      expect(f!.line).toBe(20);
      expect(f!.message).toMatch(/assertion .* failed/);
      expect(f!.message).toMatch(/left: 12/);
      expect(f!.message).toMatch(/right: 99/);
    });

    it("runtime panic has file, line, and error message", async () => {
      const result = await parser.parse(makeCtx(REAL_OUTPUT_NEW_FORMAT));
      const f = result.failures!.find((f) => f.id.includes("26"));
      expect(f).toBeDefined();
      expect(f!.file).toBe("src/lib.rs");
      expect(f!.line).toBe(26);
      expect(f!.message).toMatch(/index out of bounds/);
    });

    it("file paths are relative", async () => {
      const result = await parser.parse(makeCtx(REAL_OUTPUT_NEW_FORMAT, "/project"));
      for (const f of result.failures!) {
        expect(f.file).not.toMatch(/^\/project/);
      }
    });
  });

  describe("pre-1.73 panic format", () => {
    it("parses old-style panicked at 'message', file:line format", async () => {
      const result = await parser.parse(makeCtx(OLD_FORMAT_PANIC));
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("1 failed, 1 passed");
      expect(result.failures).toHaveLength(1);
      const f = result.failures![0];
      expect(f.file).toBe("src/lib.rs");
      expect(f.line).toBe(8);
      expect(f.message).toMatch(/assertion failed/);
    });
  });

  describe("all passing", () => {
    it("all tests pass → status pass, empty failures", async () => {
      const result = await parser.parse(makeCtx(ALL_PASSING));
      expect(result.status).toBe("pass");
      expect(result.summary).toBe("2 passed");
      expect(result.failures).toHaveLength(0);
    });
  });

  describe("compilation failure", () => {
    it("no test result line → status error with same-run diagnostics", async () => {
      const result = await parser.parse(makeCtx(COMPILE_ERROR));
      expect(result.status).toBe("error");
      expect(result.summary).toMatch(/compilation failed/);
      expect(result.failures).toHaveLength(1);
      expect(result.failures![0]).toMatchObject({ rule: "E0308", file: "src/lib.rs", line: 5, column: 20 });
    });
  });

  describe("single failing test", () => {
    it("single test failure parsed correctly", async () => {
      const log = `running 1 test
test tests::only_one ... FAILED

failures:

---- tests::only_one stdout ----

thread 'tests::only_one' panicked at src/lib.rs:5:3:
explicit panic

failures:
    tests::only_one

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
      const result = await parser.parse(makeCtx(log));
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("1 failed, 0 passed");
      expect(result.failures).toHaveLength(1);
      expect(result.failures![0].line).toBe(5);
      expect(result.failures![0].message).toBe("explicit panic");
    });
  });
});
