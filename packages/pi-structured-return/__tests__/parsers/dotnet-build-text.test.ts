import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import parser from "../../extensions/structured-return/parsers/dotnet-build-text";
import type { RunContext } from "../../extensions/structured-return/types";

function makeCtx(stdout: string, cwd = "/project"): RunContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-build-test-"));
  const stdoutPath = path.join(dir, "stdout");
  const stderrPath = path.join(dir, "stderr");
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, "");
  return {
    command: "dotnet build",
    argv: ["dotnet", "build"],
    cwd,
    artifactPaths: [],
    stdoutPath,
    stderrPath,
    logPath: path.join(dir, "log"),
  };
}

describe("dotnet-build-text parser", () => {
  it("duplicated errors → deduplicated, relative paths, rule code extracted", async () => {
    const cwd = "/project";
    const stdout = `  Determining projects to restore...
  All projects are up-to-date for restore.
/project/src/App.cs(7,25): error CS0029: Cannot implicitly convert type 'int' to 'string' [/project/src/App.csproj]
/project/src/App.cs(8,16): error CS0029: Cannot implicitly convert type 'string' to 'int' [/project/src/App.csproj]

Build FAILED.

/project/src/App.cs(7,25): error CS0029: Cannot implicitly convert type 'int' to 'string' [/project/src/App.csproj]
/project/src/App.cs(8,16): error CS0029: Cannot implicitly convert type 'string' to 'int' [/project/src/App.csproj]
    0 Warning(s)
    2 Error(s)

Time Elapsed 00:00:01.58`;
    const result = await parser.parse(makeCtx(stdout, cwd));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("2 errors");
    expect(result.failures).toHaveLength(2); // deduplicated from 4 lines
    expect(result.failures![0].file).toBe("src/App.cs");
    expect(result.failures![0].line).toBe(7);
    expect(result.failures![0].rule).toBe("CS0029");
  });

  it("no errors → status pass", async () => {
    const stdout = `  Determining projects to restore...
  All projects are up-to-date for restore.
  App -> /project/bin/Debug/net10.0/App.dll

Build succeeded.
    0 Warning(s)
    0 Error(s)

Time Elapsed 00:00:01.00`;
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("build succeeded");
    expect(result.failures).toHaveLength(0);
  });

  it("empty stdout → no crash, status pass", async () => {
    const result = await parser.parse(makeCtx(""));
    expect(result.status).toBe("pass");
    expect(result.failures).toHaveLength(0);
  });

  it("single error → singular 'error' in summary", async () => {
    const stdout = `/project/a.cs(1,1): error CS0246: The type or namespace name 'Foo' could not be found [/project/a.csproj]

Build FAILED.

/project/a.cs(1,1): error CS0246: The type or namespace name 'Foo' could not be found [/project/a.csproj]
    0 Warning(s)
    1 Error(s)`;
    const result = await parser.parse(makeCtx(stdout));
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error");
    expect(result.failures).toHaveLength(1);
  });

  it.each([false, true])(
    "parsed errors override a zero-error footer (warnings: %s)",
    async (withWarning) => {
      const result = await parser.parse(
        makeCtx(
          [
            "/project/App.cs(6,29): error CS0029: Cannot implicitly convert type 'int' to 'string'",
            ...(withWarning ? ["/project/App.cs(4,25): warning CS0618: obsolete"] : []),
            `    ${withWarning ? 1 : 0} Warning(s)`,
            "    0 Error(s)",
          ].join("\n"),
        ),
      );
      expect(result.status).toBe("fail");
      expect(result.summary).toBe(withWarning ? "1 error, 1 warning" : "1 error");
      expect(result.failures).toHaveLength(withWarning ? 2 : 1);
      expect(result.failures![0]).toMatchObject({
        severity: "error",
        rule: "CS0029",
        file: "App.cs",
        line: 6,
        column: 29,
      });
    },
  );

  it("retains Roslyn 5.9 warnings alongside errors and their exact columns", async () => {
    const result = await parser.parse(
      makeCtx(
        "Microsoft (R) Visual C# Compiler version 5.9.0-1.26423.113 (e34a38d2ae1fc26406a317517196e55c68ff83ab)\nCopyright (C) Microsoft Corporation. All rights reserved.\n\nwarning CS2023: Ignoring /noconfig option because it was specified in a response file\n/project/App.cs(4,25): warning CS0618: 'App.Old()' is obsolete: 'use Replacement'\n/project/App.cs(5,26): warning CS0618: 'App.Old()' is obsolete: 'use Replacement'\n/project/App.cs(6,29): error CS0029: Cannot implicitly convert type 'int' to 'string'\n",
      ),
    );
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 3 warnings");
    expect(result.failures).toMatchObject([
      {
        severity: "warning",
        rule: "CS2023",
        message: "Ignoring /noconfig option because it was specified in a response file",
      },
      {
        file: "App.cs",
        line: 4,
        column: 25,
        severity: "warning",
        rule: "CS0618",
        message: "'App.Old()' is obsolete: 'use Replacement'",
      },
      { file: "App.cs", line: 5, column: 26, severity: "warning", rule: "CS0618" },
      { file: "App.cs", line: 6, column: 29, severity: "error", rule: "CS0029" },
    ]);
  });

  it("deduplicates only identical MSBuild diagnostics, retaining project, column, reason and severity", async () => {
    const diagnostics = [
      "/project/shared/App.cs(4,25): warning CS0618: obsolete [/project/one/App.csproj]",
      "/project/shared/App.cs(4,26): warning CS0618: obsolete [/project/one/App.csproj]",
      "/project/shared/App.cs(4,25): warning CS0618: obsolete [/project/two/App.csproj::TargetFramework=net10.0]",
      "/project/shared/App.cs(4,25): warning CS0618: different reason [/project/one/App.csproj]",
      "/project/shared/App.cs(4,25): error CS0618: obsolete [/project/one/App.csproj]",
    ];
    const result = await parser.parse(
      makeCtx(
        [
          ...diagnostics,
          "Build FAILED.",
          ...diagnostics,
          "    4 Warning(s)",
          "    1 Error(s)",
        ].join("\n"),
      ),
    );
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 4 warnings");
    expect(result.failures).toHaveLength(5);
    expect(result.failures!.map((f) => f.column)).toEqual([25, 26, 25, 25, 25]);
    expect(result.failures!.map((f) => f.details)).toEqual([
      "project: /project/one/App.csproj",
      "project: /project/one/App.csproj",
      "project: /project/two/App.csproj::TargetFramework=net10.0",
      "project: /project/one/App.csproj",
      "project: /project/one/App.csproj",
    ]);
    expect(result.failures![3].message).toBe("different reason");
    expect(result.failures![4].severity).toBe("error");
  });

  it("successful warning-only builds retain warnings, project and supplied counts", async () => {
    const result = await parser.parse(
      makeCtx(
        "/project/App.cs(2,8): warning CS0618: obsolete [/project/App.csproj]\nBuild succeeded.\n    1 Warning(s)\n    0 Error(s)",
      ),
    );
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("0 errors, 1 warning");
    expect(result.failures).toMatchObject([
      { column: 8, severity: "warning", details: "project: /project/App.csproj" },
    ]);
  });

  it("retains real SDK 10.0.401 MSBuild project tags, mixed diagnostics and deduplicates the footer", async () => {
    const result = await parser.parse(
      makeCtx(
        "/project/src/App.cs(4,25): warning CS0618: 'App.Old()' is obsolete: 'use Replacement' [/project/Build.csproj]\n/project/src/App.cs(5,26): warning CS0618: 'App.Old()' is obsolete: 'use Replacement' [/project/Build.csproj]\n/project/src/App.cs(6,29): error CS0029: Cannot implicitly convert type 'int' to 'string' [/project/Build.csproj]\n\nBuild FAILED.\n\n/project/src/App.cs(4,25): warning CS0618: 'App.Old()' is obsolete: 'use Replacement' [/project/Build.csproj]\n/project/src/App.cs(5,26): warning CS0618: 'App.Old()' is obsolete: 'use Replacement' [/project/Build.csproj]\n/project/src/App.cs(6,29): error CS0029: Cannot implicitly convert type 'int' to 'string' [/project/Build.csproj]\n    2 Warning(s)\n    1 Error(s)\n\nTime Elapsed 00:00:01.07\n",
      ),
    );
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("1 error, 2 warnings");
    expect(result.failures).toMatchObject([
      {
        file: "src/App.cs",
        line: 4,
        column: 25,
        severity: "warning",
        rule: "CS0618",
        details: "project: /project/Build.csproj",
      },
      {
        file: "src/App.cs",
        line: 5,
        column: 26,
        severity: "warning",
        rule: "CS0618",
        details: "project: /project/Build.csproj",
      },
      {
        file: "src/App.cs",
        line: 6,
        column: 29,
        severity: "error",
        rule: "CS0029",
        details: "project: /project/Build.csproj",
      },
    ]);
  });
});
