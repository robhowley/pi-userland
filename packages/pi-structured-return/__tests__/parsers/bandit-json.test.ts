import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParser } from "../../extensions/structured-return/native";
import { formatResult } from "../../extensions/structured-return/index";
const parser = nativeParser("bandit-json");
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bandit-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "bandit -f json .",
    argv: ["bandit", "-f", "json", "."],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("bandit-json parser", () => {
  it("multiple issues → correct severity summary, relative paths, rule includes test_id and test_name", async () => {
    const cwd = "/project";
    const stdout = JSON.stringify({
      results: [
        {
          filename: "/project/src/app.py",
          line_number: 1,
          issue_text: "Consider possible security implications associated with the subprocess module.",
          issue_severity: "LOW",
          issue_confidence: "HIGH",
          test_id: "B404",
          test_name: "blacklist",
        },
        {
          filename: "/project/src/app.py",
          line_number: 4,
          issue_text: "subprocess call with shell=True identified, security issue.",
          issue_severity: "HIGH",
          issue_confidence: "HIGH",
          test_id: "B602",
          test_name: "subprocess_popen_with_shell_equals_true",
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 issues (1 high, 1 low)");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/app.py");
    expect(result.failures![0].rule).toBe("B404:blacklist");
    expect(result.failures![1].rule).toBe("B602:subprocess_popen_with_shell_equals_true");
  });

  it("keeps each result's supplied severity and confidence without mapping confidence to severity", async () => {
    // Benign synthetic report only. Bandit and source examples are not executed.
    const results = [
      { filename: "/project/one.py", line_number: 4, test_id: "B001", test_name: "example_one", issue_text: "Example one", issue_severity: "HIGH", issue_confidence: "LOW" },
      { filename: "/project/two.py", line_number: 7, test_id: "B002", test_name: "example_two", issue_text: "Example two", issue_severity: "LOW", issue_confidence: "HIGH" },
    ];
    const result = await parser.parse(makeCtx(JSON.stringify({ results })));
    expect(result.failures!.map(f => ({ file: f.file, rule: f.rule, details: f.details }))).toEqual([
      { file: "one.py", rule: "B001:example_one", details: "severity: HIGH\nconfidence: LOW" },
      { file: "two.py", rule: "B002:example_two", details: "severity: LOW\nconfidence: HIGH" },
    ]);
    const rendered = formatResult({ ...result, exitCode: 1 });
    expect(rendered).toContain("    severity: HIGH\n    confidence: LOW");
    expect(rendered).toContain("    severity: LOW\n    confidence: HIGH");
    const missing = await parser.parse(makeCtx(JSON.stringify({ results: [{ ...results[0], issue_confidence: undefined }] })));
    expect(missing.failures![0].details).toBe("severity: HIGH");
  });

  it("no issues → status pass, empty failures", async () => {
    const stdout = JSON.stringify({ results: [] });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("no security issues");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("single high severity issue → singular 'issue' in summary", async () => {
    const stdout = JSON.stringify({
      results: [
        {
          filename: "/project/danger.py",
          line_number: 10,
          issue_text: "Possible hardcoded password.",
          issue_severity: "HIGH",
          issue_confidence: "MEDIUM",
          test_id: "B105",
          test_name: "hardcoded_password_string",
        },
      ],
    });
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 issue (1 high)");
    expect(result.failures).toHaveLength(1);
  });
});
