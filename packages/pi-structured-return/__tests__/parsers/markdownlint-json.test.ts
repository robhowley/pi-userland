import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParse } from "../native-parity-helper";
import parser from "../../extensions/structured-return/parsers/markdownlint-json";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "markdownlint-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "markdownlint --json .",
    argv: ["markdownlint", "--json", "."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("markdownlint-json parser", () => {
  it("reads stderr JSON and retains one-based ranges, insertion/deletion fixes and multiline replacements", async () => {
    const entries = [
      { fileName: "a.md", lineNumber: 1, ruleNames: ["MD018"], ruleDescription: "Heading spacing",
        errorRange: [1, 2], errorContext: "#Bad heading", fixInfo: { editColumn: 2, insertText: " " }, severity: "error" },
      { fileName: "a.md", lineNumber: 3, ruleNames: ["MD009"], ruleDescription: "Trailing spaces",
        errorRange: [31, 3], fixInfo: { editColumn: 31, deleteCount: 3 } },
      { fileName: "a.md", lineNumber: 4, ruleNames: ["MD032"], ruleDescription: "Blank lines",
        errorRange: null, fixInfo: { insertText: "\n\n" } },
      { fileName: "a.md", lineNumber: 5, ruleNames: ["MD041"], ruleDescription: "Heading", errorRange: null, fixInfo: null },
    ];
    const ctx = makeCtx("");
    fs.writeFileSync(ctx.stderrPath, JSON.stringify(entries));
    const result = await nativeParse("markdownlint-json", ctx);
    expect(result.failures).toHaveLength(4);
    expect(result.failures![0]).toMatchObject({ line: 1, column: 1, severity: "error" });
    expect(JSON.parse(result.failures![0].details!)).toEqual({
      errorRange: [1, 2], errorContext: "#Bad heading", fixInfo: entries[0].fixInfo,
    });
    expect(result.failures![1].column).toBe(31);
    expect(JSON.parse(result.failures![1].details!).fixInfo).toEqual(entries[1].fixInfo);
    expect(result.failures![2].column).toBeUndefined();
    expect(JSON.parse(result.failures![2].details!).fixInfo).toEqual({ insertText: "\n\n" });
    expect(result.failures![3].details).toBeUndefined();
  });

  it("accepts a complete stdout report despite stderr chatter, but rejects stderr-only non-JSON", async () => {
    const ctx = makeCtx("[]");
    fs.writeFileSync(ctx.stderrPath, "tool chatter");
    expect((await nativeParse("markdownlint-json", ctx)).status).toBe("pass");
    fs.writeFileSync(ctx.stdoutPath, "");
    expect((await nativeParse("markdownlint-json", ctx)).status).toBe("error");
  });

  it("multiple issues → correct relative paths, rule codes, descriptions", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify([
      {
        fileName: "/project/docs/README.md",
        lineNumber: 1,
        ruleNames: ["MD041", "first-line-heading"],
        ruleDescription: "First line in a file should be a top-level heading",
        errorDetail: null,
      },
      {
        fileName: "/project/docs/README.md",
        lineNumber: 3,
        ruleNames: ["MD009", "no-trailing-spaces"],
        ruleDescription: "Trailing spaces",
        errorDetail: "Expected: 0 or 2; Actual: 3",
      },
    ]);
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 lint errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("docs/README.md");
    expect(result.failures![0].rule).toBe("MD041");
    expect(result.failures![1].message).toContain("Expected: 0 or 2; Actual: 3");
  });

  it("no issues → status pass", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify([])));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("single issue → singular 'error' in summary", async () => {
    const stdout = JSON.stringify([
      {
        fileName: "/project/README.md",
        lineNumber: 5,
        ruleNames: ["MD032", "blanks-around-lists"],
        ruleDescription: "Lists should be surrounded by blank lines",
        errorDetail: null,
      },
    ]);
    const result = await parser.parse(makeCtx(stdout));
    expect(result.summary).toBe("1 lint error");
  });
});
