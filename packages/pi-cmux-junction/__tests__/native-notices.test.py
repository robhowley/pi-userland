"""Focused attribution checks. Run with the release rustc and Python 3.11+."""

import importlib.util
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

    def test_check_rejects_missing_mapping_stale_version_and_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copytree(
                ROOT / "native",
                root / "native",
                ignore=shutil.ignore_patterns("target", "bin", "src", "tests"),
            )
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
                    ("Cargo.lock SHA-256:", "Wrong Cargo.lock SHA-256:"),
                ):
                    with self.subTest(old=old):
                        (root / "THIRD_PARTY_LICENSES.txt").write_text(
                            self.generated.replace(old, new, 1)
                        )
                        with self.assertRaisesRegex(SystemExit, "stale"):
                            notices.main()
                (root / "THIRD_PARTY_LICENSES.txt").write_text(self.generated)
                lock = root / "native/Cargo.lock"
                version = next(p["version"] for p in self.packages if "source" not in p)
                lock.write_text(
                    lock.read_text().replace(
                        f'version = "{version}"', f'version = "{version}-stale"'
                    )
                )
                with self.assertRaisesRegex(SystemExit, "stale"):
                    notices.main()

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
