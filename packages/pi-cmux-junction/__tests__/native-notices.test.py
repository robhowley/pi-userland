"""Focused attribution checks. Run with the release rustc and Python 3.11+."""

import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "native_notices", ROOT / "scripts/native-notices.py"
)
notices = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notices)


class NativeNoticesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.generated = notices.generate()
        cls.packages = tomllib.loads((ROOT / "native/Cargo.lock").read_text())[
            "package"
        ]
        cls.registry = sorted(
            (p for p in cls.packages if "source" in p), key=lambda p: p["name"]
        )

    def test_locked_dependency_coverage_and_shared_terms(self):
        lock = tomllib.loads((ROOT / "native/Cargo.lock").read_text())
        expected = {(p["name"], p["version"]) for p in lock["package"] if "source" in p}
        native = self.generated.split("1. LOCKED NATIVE CARGO COMPONENTS")[1].split(
            "2. RUST STANDARD LIBRARY"
        )[0]
        actual = set(
            re.findall(r"^([\w-]+) ([\d][^\n]*)\nLicense expression:", native, re.M)
        )
        self.assertEqual(actual, expected)
        self.assertEqual(
            self.generated.count(
                "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION"
            ),
            1,
        )
        self.assertIn("LLVM Exceptions to the Apache 2.0 License", self.generated)
        self.assertIn("library/core/src/unicode/unicode_data.rs", self.generated)
        self.assertIn("2019 The Crossbeam Project Developers", self.generated)
        self.assertEqual(
            (ROOT / "THIRD_PARTY_LICENSES.txt").read_text(), self.generated
        )

    def test_check_rejects_changed_notices_inventory_and_compiler_but_not_own_version(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copytree(
                ROOT / "native",
                root / "native",
                ignore=shutil.ignore_patterns("target", "bin", "src", "tests"),
            )
            shutil.copyfile(ROOT / "package.json", root / "package.json")
            with (
                patch.object(notices, "ROOT", root),
                patch.object(sys, "argv", ["native-notices.py", "--check"]),
            ):
                for old, new in (
                    (
                        f"{self.registry[0]['name']} {self.registry[0]['version']}",
                        "omitted-component 0.0.0",
                    ),
                    ("Rust release:", "Wrong Rust release:"),
                    (
                        "Locked third-party inventory SHA-256:",
                        "Wrong inventory SHA-256:",
                    ),
                ):
                    with self.subTest(old=old):
                        (root / "THIRD_PARTY_LICENSES.txt").write_text(
                            self.generated.replace(old, new, 1)
                        )
                        with self.assertRaisesRegex(SystemExit, "stale"):
                            notices.main()
                (root / "THIRD_PARTY_LICENSES.txt").write_text(self.generated)
                lock = root / "native/Cargo.lock"
                package_json = root / "package.json"
                package = json.loads(package_json.read_text())
                version = package["version"]
                package["version"] = "99.0.0"
                package_json.write_text(json.dumps(package))
                manifest = root / "native/Cargo.toml"
                manifest.write_text(
                    manifest.read_text().replace(
                        f'version = "{version}"', 'version = "99.0.0"', 1
                    )
                )
                own_name = tomllib.loads(manifest.read_text())["package"]["name"]
                lock.write_text(
                    lock.read_text().replace(
                        f'name = "{own_name}"\nversion = "{version}"',
                        f'name = "{own_name}"\nversion = "99.0.0"',
                        1,
                    )
                )
                self.assertEqual(
                    [
                        p
                        for p in tomllib.loads(lock.read_text())["package"]
                        if "source" in p
                    ],
                    [p for p in self.packages if "source" in p],
                )
                # Release Please updates all three own versions without changing attribution.
                notices.main()
                self.assertEqual(notices.generate(), self.generated)

                original = lock.read_text()
                blocks = original.split("[[package]]")
                lock.write_text(
                    "[[package]]".join(
                        block
                        for block in blocks
                        if f'name = "{self.registry[0]["name"]}"' not in block
                    )
                )
                with self.assertRaisesRegex(SystemExit, "stale"):
                    notices.main()
                lock.write_text(original)

                check_output = notices.subprocess.check_output

                def different_compiler(args, **kwargs):
                    output = check_output(args, **kwargs)
                    return (
                        output.replace("rustc ", "rustc changed-", 1)
                        if "-vV" in args
                        else output
                    )

                with patch.object(
                    notices.subprocess, "check_output", different_compiler
                ):
                    with self.assertRaisesRegex(SystemExit, "stale"):
                        notices.main()

    def test_inventory_fingerprint_tracks_external_identity_only(self):
        baseline = notices.inventory_digest(self.packages)
        self.assertEqual(
            notices.inventory_digest(list(reversed(self.packages))), baseline
        )
        for key in ("name", "version", "source", "checksum"):
            with self.subTest(key=key):
                changed = [dict(p) for p in self.packages]
                next(p for p in changed if "source" in p)[key] += "changed"
                self.assertNotEqual(notices.inventory_digest(changed), baseline)

    def test_rejects_unverified_registry_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            package = self.registry[0]
            archive = (
                Path(directory)
                / f"registry/cache/test/{package['name']}-{package['version']}.crate"
            )
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"not a registry archive")
            with patch.dict(os.environ, {"CARGO_HOME": directory}):
                with self.assertRaisesRegex(ValueError, "Registry checksum mismatch"):
                    notices.generate()


if __name__ == "__main__":
    unittest.main()
