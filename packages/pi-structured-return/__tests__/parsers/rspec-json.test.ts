import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/rspec-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rspec-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "bundle exec rspec --format json",
    argv: ["bundle", "exec", "rspec", "--format", "json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

const passing = (id: string, file: string, line: number): object => ({
  id,
  full_description: id,
  status: "passed",
  file_path: file,
  line_number: line,
});

const failing = (id: string, file: string, line: number, message: string): object => ({
  id,
  full_description: id,
  status: "failed",
  file_path: file,
  line_number: line,
  exception: {
    class: "RSpec::Expectations::ExpectationNotMetError",
    message,
    backtrace: [`${file}:${line}:in 'block (2 levels) in <top (required)>'`],
  },
});

function report(examples: object[], failureCount: number, pendingCount = 0): string {
  return JSON.stringify({
    examples,
    summary: {
      example_count: examples.length,
      failure_count: failureCount,
      pending_count: pendingCount,
    },
  });
}

describe("rspec-json parser", () => {
  it("mix of passed and failed → status fail, correct counts, failures listed", async () => {
    const cwd = "/project";
    const stdout = report(
      [
        passing("Foo does something", "./spec/foo_spec.rb", 5),
        failing("Foo blows up", "./spec/foo_spec.rb", 10, "expected: 2\n     got: 1"),
        passing("Bar works", "./spec/bar_spec.rb", 3),
        failing("Bar also blows up", "./spec/bar_spec.rb", 8, "expected true\n     got false"),
      ],
      2
    );
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 2 passed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("spec/foo_spec.rb");
    expect(result.failures![1].file).toBe("spec/bar_spec.rb");
  });

  it("all passing → status pass, summary reflects passed count", async () => {
    const stdout = report(
      [passing("Foo works", "./spec/foo_spec.rb", 5), passing("Bar works", "./spec/bar_spec.rb", 3)],
      0
    );
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("2 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("failure message retains whitespace and later paragraphs", async () => {
    const stdout = report(
      [failing("Foo blows up", "./spec/foo_spec.rb", 10, "\nexpected: 2\n     got: 1\n\n(compared using ==)\n")],
      1
    );
    const result = await parser.parse(makeCtx(stdout));
    expect(result.failures![0].message).toBe("\nexpected: 2\n     got: 1\n\n(compared using ==)\n");
  });

  it("retains every changed value, exception type, exact ID and separate origin", async () => {
    // Synthetic RSpec JSON schema fixture. No local RSpec producer is installed.
    const message = "expected nested values\n\nDiff:\n@@ -1,2 +1,2 @@\n- first: old\n- second: left\n+ first: new\n+ second: right\n";
    const backtrace = [
      "./lib/check.rb:12:in 'check'",
      "./spec/detail_spec.rb:8:in 'block (2 levels) in <top (required)>'",
    ];
    const first = {
      id: "./spec/detail_spec.rb[1:2]",
      full_description: "values [x,y] differ",
      status: "failed",
      file_path: "./spec/detail_spec.rb",
      line_number: 3,
      exception: { class: "Custom::Mismatch", message, backtrace },
    };
    const result = await parser.parse(makeCtx(report([
      first,
      { ...first, id: "./spec/detail_spec.rb[1:3]", exception: { class: "TypeError", message: "outer\n  detail", backtrace: [] } },
    ], 2)));
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toEqual({
      id: first.id,
      testId: first.id,
      testName: first.full_description,
      file: "spec/detail_spec.rb",
      line: 3,
      message,
      rule: "Custom::Mismatch",
      problemKind: "failure",
      origin: { file: "lib/check.rb", line: 12 },
      details: backtrace.join("\n"),
    });
    expect(result.failures![1]).toMatchObject({
      testId: "./spec/detail_spec.rb[1:3]",
      rule: "TypeError",
      message: "outer\n  detail",
      details: "",
    });
    expect(result.failures![1].origin).toBeUndefined();
  });

  it("file_path with ./ prefix → stripped in relative path output", async () => {
    const stdout = report([failing("Foo blows up", "./spec/foo_spec.rb", 10, "error")], 1);
    const result = await parser.parse(makeCtx(stdout, "/project"));
    expect(result.failures![0].file).toBe("spec/foo_spec.rb");
    expect(result.failures![0].file).not.toMatch(/^\.\//);
  });

  it("line number preserved on failure", async () => {
    const stdout = report([failing("Foo blows up", "./spec/foo_spec.rb", 42, "error")], 1);
    const result = await parser.parse(makeCtx(stdout));
    expect(result.failures![0].line).toBe(42);
  });

  it("pending tests excluded from passed count", async () => {
    const stdout = report(
      [
        passing("Foo works", "./spec/foo_spec.rb", 5),
        { ...passing("Pending thing", "./spec/foo_spec.rb", 20), status: "pending" },
      ],
      0,
      1
    );
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 passed, 1 pending");
  });

  it.each(["summary_line", "missing summary", "unknown status"])('does not return a legacy pass for %s', async (kind) => {
    const doc = JSON.parse(report([passing("Foo works", "./spec/foo.rb", 3)], 0));
    doc.version = "3.13.5";
    if (kind === "summary_line") doc.summary_line = "1 example, 1 failure";
    if (kind === "missing summary") delete doc.summary;
    if (kind === "unknown status") doc.examples[0].status = "unknown";
    const parsed = await parser.parse(makeCtx(JSON.stringify(doc)));
    expect(parsed.status).toBe("error");
    expect(parsed.summary).toContain("untrusted RSpec counts");
    expect(parsed.summary).not.toContain("passed");
  });

  it("uses coherent legacy counts when the totals line is not stock wording", async () => {
    const doc = JSON.parse(report([{ ...passing("Pending thing", "./spec/foo.rb", 9), status: "pending" }], 0, 1));
    doc.summary_line = "custom formatter totals";
    const parsed = await parser.parse(makeCtx(JSON.stringify(doc)));
    expect(parsed.status).toBe("pass");
    expect(parsed.summary).toBe("0 passed, 1 pending");
  });

  it("distinguishes observed pending records from a contradictory total", async () => {
    const doc = report([{ ...passing("Pending thing", "./spec/foo.rb", 9), status: "pending" }], 0, 0);
    const parsed = await parser.parse(makeCtx(doc));
    expect(parsed.status).toBe("error");
    expect(parsed.summary).toBe("untrusted RSpec counts or example statuses; pending example records: 1");
  });

  it("empty stdout → status error, no crash", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });
});
