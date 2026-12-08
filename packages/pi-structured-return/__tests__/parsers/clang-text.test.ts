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
