import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/javac-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stderr: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "javac-test-"));
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stderrPath, stderr);
  return {
    command: "javac src/TypeCheck.java",
    argv: ["javac", "src/TypeCheck.java"],
    cwd,
    artifactPaths: [],
    stdoutPath: path.join(dir, "stdout"),
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("javac-text parser", () => {
  it("type error retains source snippet and caret with file:line and message", async () => {
    const stderr = `/project/src/TypeCheck.java:3: error: incompatible types: String cannot be converted to int
        int x = "hello";
                ^
1 error`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].file).toBe("src/TypeCheck.java");
    expect(result.failures![0].line).toBe(3);
    expect(result.failures![0].message).toBe(
      "incompatible types: String cannot be converted to int",
    );
    expect(result.failures![0].details).toBe('        int x = "hello";\n                ^\n');
    expect(result.failures![0].column).toBeUndefined();
  });

  it("cannot find symbol retains complete symbol and location block", async () => {
    const stderr = `/project/src/App.java:4: error: cannot find symbol
        String y = unknownMethod();
                   ^
  symbol:   method unknownMethod()
  location: class App
1 error`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].message).toBe("cannot find symbol");
    expect(result.failures![0].details).toBe(
      "        String y = unknownMethod();\n                   ^\n  symbol:   method unknownMethod()\n  location: class App\n",
    );
  });

  it("multiple errors → correct count and relative paths", async () => {
    const stderr = `/project/src/A.java:3: error: incompatible types: String cannot be converted to int
        int x = "hello";
                ^
/project/src/B.java:10: error: cannot find symbol
        foo();
        ^
  symbol:   method foo()
  location: class B
2 errors`;
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 errors");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0].file).toBe("src/A.java");
    expect(result.failures![1].file).toBe("src/B.java");
  });

  it("empty stderr → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });
  it("retains javac 17 rawtype warnings, separate caret blocks and generic bounds", async () => {
    const stderr =
      "/project/Java.java:5: warning: [rawtypes] found raw type: List\n  static java.util.List raw() { return new java.util.ArrayList(); }\n                  ^\n  missing type arguments for generic class List<E>\n  where E is a type-variable:\n    E extends Object declared in interface List\n/project/Java.java:5: warning: [rawtypes] found raw type: ArrayList\n  static java.util.List raw() { return new java.util.ArrayList(); }\n                                                    ^\n  missing type arguments for generic class ArrayList<E>\n  where E is a type-variable:\n    E extends Object declared in class ArrayList\n2 warnings\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("2 warnings");
    expect(result.failures).toMatchObject([
      {
        file: "Java.java",
        line: 5,
        severity: "warning",
        rule: "rawtypes",
        message: "[rawtypes] found raw type: List",
      },
      {
        file: "Java.java",
        line: 5,
        severity: "warning",
        rule: "rawtypes",
        message: "[rawtypes] found raw type: ArrayList",
      },
    ]);
    const blocks = stderr
      .replace(/2 warnings\n$/, "")
      .split(/\/project\/Java.java:5: warning: [^\n]+\n/)
      .slice(1);
    expect(result.failures!.map((f) => f.details)).toEqual(blocks);
    expect(result.failures![0].id).not.toBe(result.failures![1].id);
    expect(result.failures!.map((f) => f.column)).toEqual([undefined, undefined]);
  });

  it("keeps verbose required/found/reason context and both native counts", async () => {
    const context =
      "  consume(value);\n  ^\n  required: java.util.List<String>\n  found:    java.util.List<Integer>\n  reason: argument mismatch; incompatible element types\n";
    const result = await parser.parse(
      makeCtx(
        "Main.java:8: error: method consume cannot be applied to given types;\n" +
          context +
          "Main.java:9: warning: [unchecked] unchecked conversion\n  raw();\n  ^\n1 error\n1 warning\n",
      ),
    );
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 1 warning");
    expect(result.failures).toHaveLength(2);
    expect(result.failures![0]).toMatchObject({ severity: "error", details: context });
    expect(result.failures![1]).toMatchObject({
      severity: "warning",
      rule: "unchecked",
      details: "  raw();\n  ^\n",
    });
  });

  it("retains successful compilation notes without inventing warnings", async () => {
    const result = await parser.parse(
      makeCtx(
        "Note: App.java uses or overrides a deprecated API.\nNote: Recompile with -Xlint:deprecation for details.\n",
      ),
    );
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("compilation successful");
    expect(result.failures).toMatchObject([
      {
        severity: "info",
        message: "App.java uses or overrides a deprecated API.",
        details: "Note: Recompile with -Xlint:deprecation for details.\n",
      },
    ]);
  });

  it("retains the entire native javac verbose type mismatch body", async () => {
    const stderr =
      "Verbose.java:4: error: method consume in class Verbose cannot be applied to given types;\n  void call(List<Integer> value) { consume(value); }\n                                   ^\n  required: List<String>\n  found:    List<Integer>\n  reason: argument mismatch; List<Integer> cannot be converted to List<String>\n1 error\n";
    const result = await parser.parse(makeCtx(stderr));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error");
    expect(result.failures).toHaveLength(1);
    expect(result.failures![0].details).toBe(
      stderr.slice(stderr.indexOf("\n") + 1).replace(/1 error\n$/, ""),
    );
  });
});
