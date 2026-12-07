import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { nativeParser } from "../../extensions/structured-return/native";
import type { RunContext } from "../../extensions/structured-return/types";

// These diagnostics intentionally retain more facts than the legacy parser.
const parser = nativeParser("stylelint-json");

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stylelint-test-"));
  const stdoutPath = path.join(dir, "stdout");
  fs.writeFileSync(stdoutPath, stdout);
  return {
    command: "stylelint lint_check.css --formatter json",
    argv: ["stylelint", "lint_check.css", "--formatter", "json"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath: path.join(dir, "stderr"),
    logPath: path.join(dir, "log"),
  };
}

describe("stylelint-json parser", () => {
  it("retains Node deprecation warnings before a single-line stderr report without changing a clean exit to failure", async () => {
    const ctx = makeCtx("");
    const warning = "(node:123) [stylelint:008] DeprecationWarning: We've deprecated an option.\nUse languageOptions instead.\n(Use node --trace-deprecation to show where the warning was created)";
    fs.writeFileSync(ctx.stderrPath, warning + "\n" + JSON.stringify([{ source: "a.css", warnings: [], deprecations: [] }]));
    const result = await parser.parse(ctx);
    expect(result.status).toBe("pass");
    expect(result.failures).toEqual([{ id: "stylelint:deprecation", severity: "warning", message: warning }]);
    fs.writeFileSync(ctx.stderrPath, '{"broken":\n[]');
    expect((await parser.parse(ctx)).status).toBe("error");
  });

  it.each(["[]", JSON.stringify([{ source: "a.css", warnings: [] }])])(
    "retains stderr Node warnings independently of a valid stdout report: %s", async (stdout) => {
      const ctx = makeCtx(stdout);
      const warning = "(node:123) [stylelint:008] DeprecationWarning: Deprecated option.\nUse languageOptions instead.";
      fs.writeFileSync(ctx.stderrPath, warning);
      const result = await parser.parse(ctx);
      expect(result.status).toBe("pass");
      expect(result.failures).toEqual([{ id: "stylelint:deprecation", severity: "warning", message: warning }]);
    },
  );

  it("does not synthesize a Node warning from JSON field text", async () => {
    const ctx = makeCtx(JSON.stringify([{ source: "a.css", warnings: [{
      text: "(node:123) DeprecationWarning: example text", severity: "warning",
    }] }]));
    const result = await parser.parse(ctx);
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toBe("(node:123) DeprecationWarning: example text");
    expect(result.failures![0].id).not.toBe("stylelint:deprecation");
  });

  it("reads stderr JSON and retains mixed severity and end positions", async () => {
    const ctx = makeCtx("");
    fs.writeFileSync(ctx.stderrPath, JSON.stringify([{ source: "a.css", warnings: [
      { line: 2, column: 3, endLine: 2, endColumn: 8, rule: "a", severity: "warning", text: "First (a)" },
      { line: 2, column: 19, rule: "b", severity: "error", text: "Second (b)" },
    ] }]));
    const result = await parser.parse(ctx);
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ line: 2, column: 3, severity: "warning", message: "First" });
    expect(JSON.parse(result.failures![0].details!)).toEqual({ endLine: 2, endColumn: 8 });
    expect(result.failures![1]).toMatchObject({ line: 2, column: 19, severity: "error", message: "Second" });
  });

  it("keeps parseErrors and invalidOptionWarnings outside warnings with their own locations and kinds", async () => {
    // parseErrors follows Stylelint's LintResult type; the installed 17.5.0
    // reports CssSyntaxError in warnings, but does emit invalidOptionWarnings here.
    const result = await parser.parse(makeCtx(JSON.stringify([{ source: "a.css", warnings: [],
      parseErrors: [{ line: 3, column: 2, endLine: 4, endColumn: 1, text: "Unclosed block", stylelintType: "parseError" }],
      invalidOptionWarnings: [{ text: 'Unexpected option value "bad" for rule "declaration-no-important"' }],
    }])));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ file: "a.css", line: 3, column: 2, message: "Unclosed block" });
    expect(JSON.parse(result.failures![0].details!)).toEqual({ endLine: 4, endColumn: 1, kind: "parseErrors" });
    expect(result.failures![1].message).toContain('Unexpected option value "bad"');
    expect(JSON.parse(result.failures![1].details!)).toEqual({ kind: "invalidOptionWarnings" });
    expect(result.failures![1].severity).toBeUndefined();
  });

  it("keeps deprecations without turning an otherwise clean report into failure", async () => {
    const result = await parser.parse(makeCtx(JSON.stringify([{ source: "a.css", warnings: [],
      deprecations: [{ text: "Deprecated option", reference: "https://example.test/migrate" }],
    }])));
    expect(result.status).toBe("pass");
    expect(result.failures![0].message).toBe("Deprecated option");
    expect(JSON.parse(result.failures![0].details!)).toEqual({ kind: "deprecations", reference: "https://example.test/migrate" });
  });

  it("accepts a complete stdout report despite chatter on stderr, and rejects non-report output", async () => {
    const ctx = makeCtx("[]");
    fs.writeFileSync(ctx.stderrPath, "some tool chatter");
    expect((await parser.parse(ctx)).status).toBe("pass");
    fs.writeFileSync(ctx.stdoutPath, "");
    expect((await parser.parse(ctx)).status).toBe("error");
  });

  it("multiple warnings → correct file, line, message, rule", async () => {
    const stdout = JSON.stringify([
      {
        source: "/project/lint_check.css",
        warnings: [
          {
            line: 2,
            column: 3,
            rule: "declaration-block-no-duplicate-properties",
            severity: "error",
            text: 'Unexpected duplicate "color" (declaration-block-no-duplicate-properties)',
          },
          {
            line: 4,
            column: 19,
            rule: "declaration-no-important",
            severity: "error",
            text: "Unexpected !important (declaration-no-important)",
          },
        ],
        deprecations: [],
        invalidOptionWarnings: [],
      },
    ]);
    const result = await parser.parse(makeCtx(stdout, "/project"));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 lint errors");
    expect(result.failures![0]).toMatchObject({
      file: "lint_check.css",
      line: 2,
      message: 'Unexpected duplicate "color"',
      rule: "declaration-block-no-duplicate-properties",
    });
    expect(result.failures![1]).toMatchObject({ message: "Unexpected !important", rule: "declaration-no-important" });
  });

  it("no warnings → status pass", async () => {
    const stdout = JSON.stringify([{ source: "clean.css", warnings: [], deprecations: [], invalidOptionWarnings: [] }]);
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
  });

  it("strips rule name suffix from message text", async () => {
    const stdout = JSON.stringify([
      {
        source: "foo.css",
        warnings: [
          {
            line: 1,
            column: 1,
            rule: "color-no-invalid-hex",
            severity: "error",
            text: 'Unexpected invalid hex color "#FG" (color-no-invalid-hex)',
          },
        ],
      },
    ]);
    const result = await parser.parse(makeCtx(stdout));
    expect(result.failures![0].message).toBe('Unexpected invalid hex color "#FG"');
    expect(result.failures![0].rule).toBe("color-no-invalid-hex");
  });

  it("does not strip trailing parens when they are part of the message, not the rule", async () => {
    const stdout = JSON.stringify([
      {
        source: "foo.css",
        warnings: [
          {
            line: 3,
            column: 10,
            rule: "function-no-unknown",
            severity: "error",
            text: 'Unexpected unknown function "clamp(10px, 5vw, 50px)" (function-no-unknown)',
          },
          {
            line: 7,
            column: 15,
            rule: "value-no-vendor-prefix",
            severity: "error",
            text: "Unexpected value with parentheses calc(100% - 10px)",
          },
        ],
      },
    ]);
    const result = await parser.parse(makeCtx(stdout));
    // First warning: has the standard "(rule-name)" suffix — should be stripped
    expect(result.failures![0].message).toBe('Unexpected unknown function "clamp(10px, 5vw, 50px)"');
    // Second warning: trailing parens are CSS value, not rule suffix — must NOT be stripped
    expect(result.failures![1].message).toBe("Unexpected value with parentheses calc(100% - 10px)");
  });
});
