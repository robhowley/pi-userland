import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/vitest-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "vitest run --reporter=json",
    argv: ["vitest", "run", "--reporter=json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

const passing = (name: string) => ({
  fullName: name,
  status: "passed" as const,
  failureMessages: [],
});

const failing = (name: string, message: string) => ({
  fullName: name,
  status: "failed" as const,
  failureMessages: [`${message}\n  at Object.<anonymous> (test.ts:10:5)`],
});

describe("vitest-json parser", () => {
  it("keeps a supplied test call site separate from an exception origin", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({
      numPassedTests: 0, numFailedTests: 1,
      testResults: [{ name: "/project/test/case.ts", assertionResults: [{
        fullName: "helper failure", status: "failed", location: { line: 5, column: 3 },
        failureMessages: ["TypeError: outer\n  detail\n    at helper (/project/src/helper.ts:42:8)"],
      }] }],
    })));
    expect(result.failures![0]).toMatchObject({
      file: "test/case.ts", line: 5, column: 3, origin: { file: "src/helper.ts", line: 42 },
    });
  });

  // Vitest 3.2.4: vitest run --reporter=json. Paths normalized to /project.
  it("retains all three real failure records without changing the two-test count", async () => {
    const report = JSON.parse(fs.readFileSync(new URL("../fixtures/vitest-json/native-3.2.4.json", import.meta.url), "utf8"));
    const result = await parser.parse(makeCtx(JSON.stringify(report)));
    expect(result.summary).toBe("2 failed, 0 passed");
    expect(result.failures).toHaveLength(3);
    expect(result.failures!.map((f) => f.details)).toEqual(
      report.testResults[0].assertionResults.flatMap((a: { failureMessages: string[] }) => a.failureMessages),
    );
    expect(result.failures!.map((f) => f.origin)).toEqual([
      { file: "failures.test.ts", line: 3 }, { file: "failures.test.ts", line: 4 }, { file: "failures.test.ts", line: 6 },
    ]);
    expect(result.failures![2].message).toContain("TypeError: outer\n  detail");
  });

  it("retains each soft failure, full text, exact identity and separate origins", async () => {
    const messages = [
      "AssertionError: first\n- expected right\n+ actual left\n    at /project/src/foo.test.ts:3:54",
      "AssertionError: second\n- 3\n+ 2\n    at /project/src/foo.test.ts:4:18",
    ];
    const result = await parser.parse(makeCtx(JSON.stringify({
      numPassedTests: 0, numFailedTests: 1,
      testResults: [{ name: "/project/src/foo.test.ts", status: "failed", assertionResults: [{
        fullName: "suite case [x,y]", title: "case [x,y]", status: "failed", failureMessages: messages,
      }] }],
    })));
    expect(result.summary).toBe("1 failed, 0 passed");
    expect(result.failures).toHaveLength(2);
    for (const [index, failure] of result.failures!.entries()) {
      expect(failure).toMatchObject({
        testName: "case [x,y]", testId: "suite case [x,y]",
        file: "src/foo.test.ts", details: messages[index],
        origin: { file: "src/foo.test.ts", line: index + 3 },
      });
    }
    expect(result.failures![0].message).toContain("- expected right\n+ actual left");
    expect(result.failures![1].message).toContain("- 3\n+ 2");
  });

  it("all passing → status pass, summary reflects passed count", async () => {
    const report = {
      numPassedTests: 5,
      numFailedTests: 0,
      testResults: [
        {
          name: "/project/src/foo.test.ts",
          status: "passed",
          assertionResults: [passing("foo test a"), passing("foo test b")],
        },
      ],
    };
    const result = await parser.parse(makeCtx(JSON.stringify(report)));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("5 passed");
    expect(result.failures).toHaveLength(0);
  });

  it("mix of passed and failed → status fail, correct counts, failures listed", async () => {
    const cwd = "/project";
    const report = {
      numPassedTests: 3,
      numFailedTests: 2,
      testResults: [
        {
          name: "/project/src/foo.test.ts",
          status: "failed",
          assertionResults: [passing("foo passes"), failing("foo fails A", "AssertionError: expected 1 to equal 2")],
        },
        {
          name: "/project/src/bar.test.ts",
          status: "failed",
          assertionResults: [failing("bar fails B", "AssertionError: expected true to be false")],
        },
      ],
    };
    const result = await parser.parse(makeCtx(JSON.stringify(report), cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 failed, 3 passed");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/foo.test.ts");
    expect(result.failures![1].file).toBe("src/bar.test.ts");
  });

  it("failure message → complete message surfaced", async () => {
    const report = {
      numPassedTests: 0,
      numFailedTests: 1,
      testResults: [
        {
          name: "/project/src/foo.test.ts",
          status: "failed",
          assertionResults: [failing("foo fails", "AssertionError: expected 1 to equal 2")],
        },
      ],
    };
    const result = await parser.parse(makeCtx(JSON.stringify(report)));
    expect(result.failures![0].message).toBe("AssertionError: expected 1 to equal 2\n  at Object.<anonymous> (test.ts:10:5)");
  });

  it("relative paths in failure file field", async () => {
    const cwd = "/project";
    const report = {
      numPassedTests: 0,
      numFailedTests: 1,
      testResults: [
        {
          name: "/project/src/deep/foo.test.ts",
          status: "failed",
          assertionResults: [failing("foo fails", "Error")],
        },
      ],
    };
    const result = await parser.parse(makeCtx(JSON.stringify(report), cwd));
    expect(result.failures![0].file).toBe("src/deep/foo.test.ts");
    expect(result.failures![0].file).not.toContain("/project");
  });

  it("empty stdout → status error, no crash", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("error");
  });
});
