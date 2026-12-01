import { describe, it, expect } from "vitest";
import { resolveParser } from "../../extensions/structured-return/config/registry";

function detect(argv: string[]) {
  return resolveParser({ argv }).id;
}

describe("resolveParser priority", () => {
  const ids = [
    "ruff-json", "eslint-json", "vitest-json", "rspec-json", "minitest-text",
    "junit-xml", "cargo-build", "cargo-test", "dbt-json", "mypy-json",
    "tsc-text", "pylint-json", "shellcheck-json", "rubocop-json", "swiftc-text",
    "hadolint-json", "stylelint-json", "mocha-json", "unittest-text", "go-test-json",
    "ava-text", "pyright-json", "bandit-json", "javac-text", "dotnet-build-text",
    "clang-text", "node-test-text", "black-text", "markdownlint-json", "prettier-text",
    "vale-json", "tidy-text", "jsonlint-text", "npm-audit-json", "isort-text",
    "htmlhint-json", "checkstyle-xml", "tail-fallback",
  ];

  it("covers 38 committed explicit IDs", () => {
    expect(new Set(ids).size).toBe(38);
  });

  it.each(ids)("explicit %s wins over auto-detect", (parseAs) => {
    expect(resolveParser({
      parseAs,
      argv: ["ruff", "check", "--output-format=json"],
    }).id).toBe(parseAs);
  });

  it.each(["unknown", "custom", "./parsers/custom.mjs", "constructor", "toString", "__proto__"])(
    "unknown hint %s falls through to detection or fallback",
    (parseAs) => {
      expect(resolveParser({ parseAs, argv: ["ruff", "--output-format=json"] }).id).toBe("ruff-json");
      expect(resolveParser({ parseAs, argv: ["unknown-tool"] }).id).toBe("tail-fallback");
    },
  );

  it("uses the first matching detector", () => {
    expect(detect(["eslint", "-f", "json", "ruff", "--output-format=json"])).toBe("eslint-json");
  });

  it("falls back when nothing matches", () => {
    expect(detect(["unknown-tool"])).toBe("tail-fallback");
  });
});

describe("AUTO_DETECT", () => {
  describe("hasFlag correctness — no false positives from bare value tokens", () => {
    it("eslint -f json matches", async () => {
      expect(await detect(["eslint", "src/", "-f", "json"])).toBe("eslint-json");
    });

    it("eslint without -f json does not match", async () => {
      expect(await detect(["eslint", "src/"])).toBe("tail-fallback");
    });

    it("ruff --output-format=json (joined) matches", async () => {
      expect(await detect(["ruff", "check", "--output-format=json"])).toBe("ruff-json");
    });

    it("ruff --output-format json (split) matches", async () => {
      expect(await detect(["ruff", "check", "--output-format", "json"])).toBe("ruff-json");
    });

    it("ruff without --output-format does not match", async () => {
      expect(await detect(["ruff", "check"])).toBe("tail-fallback");
    });

    it("mocha --reporter=json matches", async () => {
      expect(await detect(["mocha", "--reporter=json"])).toBe("mocha-json");
    });

    it("mocha --reporter json (split) matches", async () => {
      expect(await detect(["mocha", "--reporter", "json"])).toBe("mocha-json");
    });

    it("mocha with json in path does NOT false-positive", async () => {
      expect(await detect(["mocha", "test/json/"])).toBe("tail-fallback");
    });

    it("rubocop --format=json matches", async () => {
      expect(await detect(["rubocop", "--format=json"])).toBe("rubocop-json");
    });

    it("rubocop --format progress does NOT false-positive", async () => {
      expect(await detect(["rubocop", "--format", "progress"])).toBe("tail-fallback");
    });

    it("hadolint --format json (split) matches", async () => {
      expect(await detect(["hadolint", "--format", "json", "Dockerfile"])).toBe("hadolint-json");
    });

    it("hadolint without --format does NOT match", async () => {
      expect(await detect(["hadolint", "Dockerfile"])).toBe("tail-fallback");
    });

    it("tsc --pretty false (split) matches", async () => {
      expect(await detect(["tsc", "--pretty", "false"])).toBe("tsc-text");
    });

    it("tsc --pretty=false (joined) matches", async () => {
      expect(await detect(["tsc", "--pretty=false"])).toBe("tsc-text");
    });

    it("tsc without --pretty does NOT match", async () => {
      expect(await detect(["tsc"])).toBe("tail-fallback");
    });

    it("mypy --output=json matches", async () => {
      expect(await detect(["mypy", "--output=json", "src/"])).toBe("mypy-json");
    });

    it("mypy --output html does NOT false-positive", async () => {
      expect(await detect(["mypy", "--output", "html", "src/"])).toBe("tail-fallback");
    });

    it("pylint --output-format=json matches", async () => {
      expect(await detect(["pylint", "--output-format=json", "src/"])).toBe("pylint-json");
    });

    it("shellcheck --format=json matches", async () => {
      expect(await detect(["shellcheck", "--format=json", "script.sh"])).toBe("shellcheck-json");
    });

    it("stylelint --formatter=json matches", async () => {
      expect(await detect(["stylelint", "--formatter=json", "src/"])).toBe("stylelint-json");
    });

    it("dbt run --log-format=json matches", async () => {
      expect(await detect(["dbt", "run", "--log-format=json"])).toBe("dbt-json");
    });

    it("dbt run --log-format json (split) matches", async () => {
      expect(await detect(["dbt", "run", "--log-format", "json"])).toBe("dbt-json");
    });

    it("dbt run without --log-format does NOT match", async () => {
      expect(await detect(["dbt", "run"])).toBe("tail-fallback");
    });
  });

  describe("remaining flag-based detectors", () => {
    it("rspec --format=json matches", async () => {
      expect(await detect(["rspec", "--format=json"])).toBe("rspec-json");
    });

    it("cargo build --message-format=json matches", async () => {
      expect(await detect(["cargo", "build", "--message-format=json"])).toBe("cargo-build");
    });

    it("pytest --junitxml matches junit-xml", async () => {
      expect(await detect(["pytest", "--junitxml=report.xml"])).toBe("junit-xml");
    });

    it("checkstyle -f xml matches checkstyle-xml", async () => {
      expect(await detect(["checkstyle", "-f", "xml", "src/"])).toBe("checkstyle-xml");
    });

    it("ktlint --reporter=checkstyle matches checkstyle-xml", async () => {
      expect(await detect(["ktlint", "--reporter=checkstyle", "src/"])).toBe("checkstyle-xml");
    });

    it("ktlint --reporter checkstyle (split) matches checkstyle-xml", async () => {
      expect(await detect(["ktlint", "--reporter", "checkstyle", "src/"])).toBe("checkstyle-xml");
    });
  });

  describe("non-flag-based detectors still work", () => {
    it("cargo test matches", async () => {
      expect(await detect(["cargo", "test"])).toBe("cargo-test");
    });

    it("go test -json matches", async () => {
      expect(await detect(["go", "test", "-json", "./..."])).toBe("go-test-json");
    });

    it("ava matches", async () => {
      expect(await detect(["ava"])).toBe("ava-text");
    });

    it("swiftc -typecheck matches", async () => {
      expect(await detect(["swiftc", "-typecheck", "main.swift"])).toBe("swiftc-text");
    });

    it("python3 -m unittest matches", async () => {
      expect(await detect(["python3", "-m", "unittest"])).toBe("unittest-text");
    });

    it("vitest --reporter=json matches", async () => {
      expect(await detect(["vitest", "run", "--reporter=json"])).toBe("vitest-json");
    });
  });
});
