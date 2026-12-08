import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/swiftc-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swiftc-test-"));
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stderrPath, stderr);
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, "");
  return {
    command: "swiftc -typecheck type_check.swift",
    argv: ["swiftc", "-typecheck", "type_check.swift"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("swiftc-text parser", () => {
  it("multiple errors keep source annotations separate from diagnostic headers", async () => {
    const stderr = [
      "type_check.swift:5:22: error: cannot convert value of type 'Int' to specified type 'String'",
      "3 | }",
      "4 | ",
      "5 | let result: String = add(1, 2)",
      "  |                      `- error: cannot convert value of type 'Int' to specified type 'String'",
      '6 | let total: Int = add("hello", 3)',
      "",
      "type_check.swift:6:22: error: cannot convert value of type 'String' to expected argument type 'Int'",
      "5 | let result: String = add(1, 2)",
      '6 | let total: Int = add("hello", 3)',
      "  |                      `- error: cannot convert value of type 'String' to expected argument type 'Int'",
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      file: "type_check.swift",
      line: 5,
      message: "cannot convert value of type 'Int' to specified type 'String'",
    });
    expect(result.failures![1]).toMatchObject({ file: "type_check.swift", line: 6 });
  });

  it("empty stderr → status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("absolute paths → relativized", async () => {
    const stderr = "/project/Sources/main.swift:10:5: error: use of unresolved identifier 'foo'";
    const result = await parser.parse(makeCtx(stderr, "/project"));
    expect(result.failures![0].file).toBe("Sources/main.swift");
  });

  it("warnings survive alongside errors", async () => {
    const stderr = [
      "foo.swift:1:1: warning: expression of type 'Int' is unused",
      "foo.swift:2:1: error: cannot find 'bar' in scope",
    ].join("\n");
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 1 warning");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ severity: "warning", column: 1 });
    expect(result.failures![1]).toMatchObject({
      severity: "error",
      message: "cannot find 'bar' in scope",
    });
  });
  it("retains Swift 6.2.3 successful deprecated-call warnings and every annotation", async () => {
    const stderr =
      "/project/Swift.swift:3:16: warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n1 | @available(*, deprecated, message: \"use replacement()\")\n2 | func oldCall() {}\n3 | func first() { oldCall() }\n  |                `- warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n4 | func second() { oldCall() }\n5 | \n\n/project/Swift.swift:4:17: warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n2 | func oldCall() {}\n3 | func first() { oldCall() }\n4 | func second() { oldCall() }\n  |                 `- warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n5 | \n\n[#DeprecatedDeclaration]: <https://docs.swift.org/compiler/documentation/diagnostics/deprecated-declaration>\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("0 errors, 2 warnings");
    expect(result.failures).toMatchObject([
      {
        file: "Swift.swift",
        line: 3,
        column: 16,
        severity: "warning",
        message: "'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]",
      },
      {
        file: "Swift.swift",
        line: 4,
        column: 17,
        severity: "warning",
        message: "'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]",
      },
    ]);
    const blocks = stderr.split(/\/project\/Swift.swift:\d+:\d+: warning: [^\n]+\n/).slice(1);
    expect(result.failures!.map((f) => f.details)).toEqual(blocks);
  });

  it("keeps identical same-line diagnostics at different columns and attaches notes to their owner", async () => {
    const first =
      "  | ^ annotation\n/project/Other.swift:2:3: note: use replacement()\n  |   ^ replacement\n";
    const result = await parser.parse(
      makeCtx(
        "main.swift:1:2: error: repeated reason\n" +
          first +
          "main.swift:1:12: error: repeated reason\n  |            ^ second annotation\n",
      ),
    );
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ column: 2, details: first });
    expect(result.failures![1]).toMatchObject({
      column: 12,
      details: "  |            ^ second annotation\n",
    });
    expect(result.failures![0].id).not.toBe(result.failures![1].id);
  });

  it.each(["error", "warning"])(
    "deduplicates repeated %s blocks without losing additional notes",
    async (severity) => {
      const header = `main.swift:1:2: ${severity}: repeated reason\n`;
      const annotation = "  | ^ annotation\n";
      const note = "/project/Other.swift:2:3: note: use replacement()\n  |   ^ replacement\n";
      const result = await parser.parse(
        makeCtx(header + annotation + header + annotation + header + annotation + note),
      );
      expect(result.status).toBe(severity === "error" ? "fail" : "pass");
      expect(result.summary).toBe(severity === "error" ? "1 error" : "0 errors, 1 warning");
      expect(result.failures).toHaveLength(1);
      expect(new Set(result.failures!.map((f) => f.id)).size).toBe(result.failures!.length);
      expect(result.failures![0]).toMatchObject({
        file: "main.swift",
        line: 1,
        column: 2,
        severity,
        message: "repeated reason",
      });
      expect(result.failures![0].details).toContain(annotation);
      expect(result.failures![0].details).toContain(note);
    },
  );

  it("retains native Swift same-line identical warning text at distinct columns", async () => {
    const stderr =
      "SameLine.swift:3:15: warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n1 | @available(*, deprecated, message: \"use replacement()\")\n2 | func oldCall() {}\n3 | func both() { oldCall(); oldCall() }\n  |               `- warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n4 | \n\nSameLine.swift:3:26: warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n1 | @available(*, deprecated, message: \"use replacement()\")\n2 | func oldCall() {}\n3 | func both() { oldCall(); oldCall() }\n  |                          `- warning: 'oldCall()' is deprecated: use replacement() [#DeprecatedDeclaration]\n4 | \n\n[#DeprecatedDeclaration]: <https://docs.swift.org/compiler/documentation/diagnostics/deprecated-declaration>\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("0 errors, 2 warnings");
    expect(result.failures).toMatchObject([
      { file: "SameLine.swift", line: 3, column: 15, severity: "warning" },
      { file: "SameLine.swift", line: 3, column: 26, severity: "warning" },
    ]);
    expect(result.failures![0].message).toBe(result.failures![1].message);
    const blocks = stderr.split(/SameLine.swift:3:\d+: warning: [^\n]+\n/).slice(1);
    expect(result.failures!.map((f) => f.details)).toEqual(blocks);
  });
});
