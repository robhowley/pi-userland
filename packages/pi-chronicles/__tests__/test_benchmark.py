import contextlib
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "benchmark.py"
spec = importlib.util.spec_from_file_location("chronicles_benchmark", SCRIPT)
benchmark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(benchmark)


class BenchmarkTests(unittest.TestCase):
    def test_reader_memory_requires_complete_coverage_per_metric(self):
        cases = [
            ("no readers", [], (None, None, 0, 0)),
            ("missing", [{}, {}], (None, None, 0, 0)),
            ("partial RSS", [{"rssBytes": 8, "pssBytes": 4}, {"pssBytes": 2}], (None, 6, 1, 2)),
            ("partial PSS", [{"rssBytes": 8, "pssBytes": 4}, {"rssBytes": 4}], (12, None, 2, 1)),
            ("complete", [{"rssBytes": 8, "pssBytes": 4, "peakRssBytes": 16},
                          {"rssBytes": 4, "pssBytes": 2}], (12, 6, 2, 2)),
            ("measured zero", [{"rssBytes": 0, "pssBytes": 0}], (0, 0, 1, 1)),
        ]
        for name, samples, (rss, pss, rss_count, pss_count) in cases:
            with self.subTest(name=name):
                self.assertEqual(benchmark.reader_memory_totals(samples), {
                    "count": len(samples), "perReader": samples,
                    "sumRssBytes": rss, "sumPssBytes": pss,
                    "rssSampleCount": rss_count, "pssSampleCount": pss_count,
                })

    def test_binary_identity_uses_the_invocation_argument(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            native = base / "package" / "native"
            bundled = native / "bin" / "test-host" / "pi-chronicles"
            external = base / "pi-chronicles"
            bundled.parent.mkdir(parents=True)
            bundled.write_bytes(b"bundled")
            external.write_bytes(b"external")
            bundled_hash = hashlib.sha256(b"bundled").hexdigest()
            external_hash = hashlib.sha256(b"external").hexdigest()
            cwd = Path.cwd()
            os.chdir(base)
            try:
                for binary, digest in [
                    (bundled, bundled_hash),
                    (bundled.relative_to(base), bundled_hash),
                    (external, external_hash),
                    (Path(external.name), None),  # A same-named cwd file is not necessarily on PATH.
                    (native / "target" / "debug" / "pi-chronicles", None),
                ]:
                    with self.subTest(binary=binary):
                        self.assertEqual(benchmark.binary_identity(binary), {
                            "binary": str(binary), "binarySha256": digest,
                        })
            finally:
                os.chdir(cwd)

            with patch.object(Path, "open", side_effect=PermissionError):
                self.assertEqual(benchmark.binary_identity(external), {
                    "binary": str(external), "binarySha256": None,
                })

    def test_nonpositive_counts_fail_before_fixture_load_or_work(self):
        for flag in ("--sessions", "--entries", "--queries"):
            for value in ("0", "-1"):
                with (
                    self.subTest(flag=flag, value=value),
                    patch.object(sys, "argv", [str(SCRIPT), flag, value]),
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                    patch.object(importlib.util, "spec_from_file_location", side_effect=AssertionError) as loader,
                    patch.object(tempfile, "TemporaryDirectory", side_effect=AssertionError) as temporary,
                    patch.object(subprocess, "Popen", side_effect=AssertionError) as launch,
                ):
                    with self.assertRaises(SystemExit) as error:
                        runpy.run_path(str(SCRIPT), run_name="__main__")
                    self.assertEqual(error.exception.code, 2)
                    self.assertIn(f"argument {flag}: must be a positive integer", stderr.getvalue())
                    loader.assert_not_called()
                    temporary.assert_not_called()
                    launch.assert_not_called()
