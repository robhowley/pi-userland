import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/clang-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clang-test-"));
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stderrPath, stderr);
  return {
    command: "gcc -c src/main.c",
    argv: ["gcc", "-c", "src/main.c"],
    cwd,
    artifactPaths: [],
    stdoutPath: path.join(dir, "stdout"),
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("clang-text parser", () => {
  it("two errors retain source details and extract file:line and message", async () => {
    const cwd = "/project";
    const stderr = `/project/src/main.c:4:9: error: incompatible pointer to integer conversion initializing 'int' with an expression of type 'char[6]' [-Wint-conversion]
    4 |     int x = "hello";
      |         ^   ~~~~~~~
/project/src/main.c:5:20: error: use of undeclared identifier 'undeclared_var'
    5 |     printf("%d\\n", undeclared_var);
      |                    ^
2 errors generated.`;
    const result = await parser.parse(makeCtx(stderr, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 errors generated.");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/main.c");
    expect(result.failures![0].line).toBe(4);
    expect(result.failures![0].rule).toBe("-Wint-conversion");
    expect(result.failures![1].file).toBe("src/main.c");
    expect(result.failures![1].line).toBe(5);
    expect(result.failures![1].rule).toBeUndefined();
  });

  it.each([
    ["two-units", "first.c", "second.c:1", "2 summaries: 1 error generated."],
    ["one-unit", "same-tu.c", "same-tu.c:2", "2 errors generated."],
  ])(
    "attaches the Apple Clang 17 include stack to its diagnostic (%s)",
    async (fixture, first, includedFrom, summary) => {
      const stderr = fs.readFileSync(
        new URL(`../fixtures/clang-text/apple-clang-17-${fixture}.txt`, import.meta.url),
        "utf8",
      );
      const result = await parser.parse(makeCtx(stderr));
      expect(result.status).toBe("fail");
      expect(result.failures).toEqual([
        {
          id: `${first}:1:26:error:use of undeclared identifier 'missing_first'`,
          file: first,
          line: 1,
          column: 26,
          message: "use of undeclared identifier 'missing_first'",
          severity: "error",
          details:
            "    1 | int first(void) { return missing_first; }\n      |                          ^\n",
        },
        {
          id: "broken.h:1:27:error:use of undeclared identifier 'missing_second'",
          file: "broken.h",
          line: 1,
          column: 27,
          message: "use of undeclared identifier 'missing_second'",
          severity: "error",
          details:
            `In file included from ${includedFrom}:\nIn file included from ./middle.h:1:\n` +
            "    1 | int second(void) { return missing_second; }\n      |                           ^\n",
        },
      ]);
      expect(result.summary).toBe(summary);
    },
  );

  it("keeps an include stack on a related note rather than the next finding", async () => {
    const note =
      "In file included from main.c:1:\nIn file included from ./middle.h:1:\n" +
      "./old.h:3:5: note: declaration is here\n    3 | int old(void);\n      |     ^\n";
    const result = await parser.parse(
      makeCtx(
        "main.c:2:7: error: conflicting types for 'old'\n" +
          note +
          "main.c:3:10: warning: unused parameter 'value' [-Wunused-parameter]\n" +
          "1 warning and 1 error generated.\n",
      ),
    );
    expect(result.failures).toMatchObject([
      { file: "main.c", line: 2, column: 7, severity: "error", details: note },
      { file: "main.c", line: 3, column: 10, severity: "warning", rule: "-Wunused-parameter" },
    ]);
    expect(result.failures![1].details).toBeUndefined();
  });

  const unpaired = "In file included from main.c:2:\n";
  const next = "other.c:1:1: error: second\n";
  it.each([
    ["EOF", "", [unpaired]],
    ["a footer", "1 error generated.\n" + next, [unpaired, undefined]],
    ["other context", "compiler context\n" + next, [unpaired + "compiler context\n", undefined]],
  ])(
    "keeps an unpaired include line before %s in its original details",
    async (_, tail, details) => {
      const result = await parser.parse(makeCtx("main.c:1:1: error: first\n" + unpaired + tail));
      expect(result.failures!.map((f) => f.details)).toEqual(details);
    },
  );

  it("preserves include-only stderr without inventing a diagnostic", async () => {
    const include = "In file included from main.c:2:";
    const result = await parser.parse(makeCtx(include));
    expect(result.failures).toEqual([]);
    expect(result.summary).toContain(include);
  });

  it("compacts only runs of exact footer lines in extracted order", async () => {
    const result = await parser.parse(
      makeCtx(
        [
          "main.c:1:1: warning: first [-Wexample]",
          "1 warning generated.",
          "other.c:2:3: warning: second [-Wexample]",
          "1 warning generated.",
          "2 warnings generated.",
          "1 warning generated.",
          "1 warning and 1 error generated.",
          "1 error and 1 warning generated.",
          "1 error generated.",
          "1 error generated.",
          "1 error generated.",
          "1 error generated. (not a Clang footer)",
          "1 error generated. (not a Clang footer)",
        ].join("\n"),
      ),
    );
    expect(result.summary).toBe(
      [
        "2 summaries: 1 warning generated.",
        "2 warnings generated.",
        "1 warning generated.",
        "1 warning and 1 error generated.",
        "1 error and 1 warning generated.",
        "3 summaries: 1 error generated.",
      ].join("\n"),
    );
    expect(result.failures).toMatchObject([
      {
        file: "main.c",
        line: 1,
        column: 1,
        severity: "warning",
        rule: "-Wexample",
        message: "first",
      },
      {
        file: "other.c",
        line: 2,
        column: 3,
        severity: "warning",
        rule: "-Wexample",
        message: "second",
        details:
          "1 error generated. (not a Clang footer)\n1 error generated. (not a Clang footer)\n",
      },
    ]);
  });

  it("fatal error → captured as failure", async () => {
    const stderr = `/project/src/main.c:1:10: fatal error: 'nonexistent.h' file not found
    1 | #include <nonexistent.h>
      |          ^~~~~~~~~~~~~~~
1 error generated.`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toContain("nonexistent.h");
  });

  it("empty stderr → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
  it("retains Apple Clang 17 successful warnings, columns, rules and complete context", async () => {
    const stderr =
      "/project/compiler.c:1:2: warning: demo-warning [-W#warnings]\n    1 | #warning demo-warning\n      |  ^\n/project/compiler.c:2:26: warning: unused parameter 'value' [-Wunused-parameter]\n    2 | int unused_parameter(int value) { return 1; }\n      |                          ^\n2 warnings generated.\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("2 warnings generated.");
    expect(result.failures).toMatchObject([
      {
        file: "compiler.c",
        line: 1,
        column: 2,
        severity: "warning",
        rule: "-W#warnings",
        message: "demo-warning",
        details: "    1 | #warning demo-warning\n      |  ^\n",
      },
      {
        file: "compiler.c",
        line: 2,
        column: 26,
        severity: "warning",
        rule: "-Wunused-parameter",
        message: "unused parameter 'value'",
        details:
          "    2 | int unused_parameter(int value) { return 1; }\n      |                          ^\n",
      },
    ]);
  });

  it("retains related notes, replacement fix-its and separate columns without rewriting", async () => {
    const block =
      '    4 | int x = 1\n      |          ^\n/project/header.h:2:3: note: declaration is here\n    2 | int x;\n      |   ^\nfix-it:"/project/main.c":{4:10-4:10}:";"\n';
    const stderr =
      "/project/main.c:4:10: error: expected ';' after declaration\n" +
      block +
      "/project/main.c:4:20: warning: unused variable 'x' [-Wunused-variable]\n1 warning and 1 error generated.";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 warning and 1 error generated.");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({
      line: 4,
      column: 10,
      severity: "error",
      details: block,
    });
    expect(result.failures![1]).toMatchObject({
      line: 4,
      column: 20,
      severity: "warning",
      rule: "-Wunused-variable",
    });
    expect(result.failures![0].id).not.toBe(result.failures![1].id);
  });

  it("accepts GNU-style diagnostics without columns and retains context and standalone notes", async () => {
    const result = await parser.parse(
      makeCtx(
        "main.c:1: note: compilation context\nmain.c:2: warning: warning text [-Wexample]\nmain.c:3: fatal error: missing header\ncompilation terminated.\n",
      ),
    );
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 1 warning");
    expect(result.failures).toMatchObject([
      { file: "main.c", line: 1, severity: "info", message: "compilation context" },
      { file: "main.c", line: 2, severity: "warning", rule: "-Wexample" },
      {
        file: "main.c",
        line: 3,
        severity: "error",
        details: "main.c:3: fatal error: missing header\ncompilation terminated.\n",
      },
    ]);
    expect(result.failures![1].column).toBeUndefined();
  });

  it("retains driver warnings without reporting an error", async () => {
    const result = await parser.parse(
      makeCtx("clang: warning: argument unused during compilation: '-example'\n"),
    );
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("0 errors, 1 warning");
    expect(result.failures![0]).toMatchObject({
      severity: "warning",
      message: "argument unused during compilation: '-example'",
    });
  });

  it("retains native Clang repeated deprecated calls, related declaration notes and machine-readable fix-it", async () => {
    const stderr =
      "notes.c:2:19: warning: 'old' is deprecated: use replacement [-Wdeprecated-declarations]\n    2 | void demo(void) { old(); old(); }\n      |                   ^\nnotes.c:1:16: note: 'old' has been explicitly marked deprecated here\n    1 | __attribute__((deprecated(\"use replacement\"))) void old(void) {}\n      |                ^\nnotes.c:2:26: warning: 'old' is deprecated: use replacement [-Wdeprecated-declarations]\n    2 | void demo(void) { old(); old(); }\n      |                          ^\nnotes.c:1:16: note: 'old' has been explicitly marked deprecated here\n    1 | __attribute__((deprecated(\"use replacement\"))) void old(void) {}\n      |                ^\nnotes.c:3:34: error: expected ';' at end of declaration\n    3 | int missing(void) { int value = 1 return value; }\n      |                                  ^\n      |                                  ;\nfix-it:\"notes.c\":{3:34-3:34}:\";\"\n2 warnings and 1 error generated.\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 warnings and 1 error generated.");
    expect(result.failures).toMatchObject([
      { file: "notes.c", line: 2, column: 19, severity: "warning" },
      { file: "notes.c", line: 2, column: 26, severity: "warning" },
      { file: "notes.c", line: 3, column: 34, severity: "error" },
    ]);
    const blocks = stderr
      .replace(/2 warnings and 1 error generated.\n$/, "")
      .split(/notes.c:\d+:\d+: (?:warning|error): [^\n]+\n/)
      .slice(1);
    expect(result.failures!.map((f) => f.details)).toEqual(blocks);
  });
});
