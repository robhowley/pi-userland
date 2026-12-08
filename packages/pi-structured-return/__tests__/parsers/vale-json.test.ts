import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParser } from "../../extensions/structured-return/native";
import type { RunContext } from "../../extensions/structured-return/types";

// These diagnostics intentionally retain more facts than the legacy parser.
const parser = nativeParser("vale-json");

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vale-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "vale --output JSON .",
    argv: ["vale", "--output", "JSON", "."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("vale-json parser", () => {
  it("retains spans, native suggestion severity and replacement actions without changing warnings-only status", async () => {
    const Action = { Name: "replace", Params: ["basically", "actually"] };
    const result = await parser.parse(makeCtx(JSON.stringify({ "/project/a.md": [
      { Line: 5, Span: [46, 52], Check: "Local.Terms", Severity: "suggestion", Message: "Use basically.", Action },
      { Line: 5, Span: [60, 62], Check: "Local.Terms", Severity: "warning", Message: "Another word." },
    ] })));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 warning, 1 suggestion");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ file: "a.md", line: 5, column: 46, severity: "info" });
    expect(JSON.parse(result.failures![0].details!)).toEqual({ Severity: "suggestion", Span: [46, 52], Action });
    expect(result.failures![1]).toMatchObject({ line: 5, column: 60, severity: "warning" });
    expect(JSON.parse(result.failures![1].details!).Action).toBeUndefined();
  });

  it("multiple errors across files → correct relative paths, rule names, severity summary", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify({
      "/project/docs/readme.md": [
        {
          Line: 3,
          Message: "Did you really mean 'writen'?",
          Severity: "error",
          Check: "Vale.Spelling",
          Action: { Name: "suggest", Params: ["spellings"] },
          Span: [57, 62],
        },
        {
          Line: 5,
          Message: "Use 'basically' instead of 'basicly'.",
          Severity: "warning",
          Check: "Vale.Terms",
          Action: { Name: "replace", Params: ["basically"] },
          Span: [10, 17],
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 1 warning");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("docs/readme.md");
    expect(result.failures![0].rule).toBe("Vale.Spelling");
    expect(result.failures![1].rule).toBe("Vale.Terms");
  });

  it("warnings only → status pass (no errors)", async () => {
    const stdout = JSON.stringify({
      "/project/doc.md": [
        {
          Line: 1,
          Message: "Consider using active voice.",
          Severity: "warning",
          Check: "Vale.Passive",
          Action: {},
          Span: [1, 10],
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("1 warning");
  });

  it("no alerts → status pass", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify({})));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("no prose issues");
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
});
