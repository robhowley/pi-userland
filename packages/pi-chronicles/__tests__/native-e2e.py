#!/usr/bin/env python3
"""Black-box native verification. Uses only synthetic logs and temporary indexes."""
from __future__ import annotations

import concurrent.futures
import base64
import json
import os
import platform
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "__tests__" / "fixtures"
MANIFEST = json.loads((FIXTURES / "expected.json").read_text())
PLATFORM = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}.get(platform.system(), platform.system().lower())
ARCH = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
BINARY_NAME = "pi-chronicles.exe" if PLATFORM == "win32" else "pi-chronicles"
DEFAULT_BIN = ROOT / "native" / "bin" / f"{PLATFORM}-{ARCH}" / BINARY_NAME
BINARY = Path(os.environ.get("PI_CHRONICLES_BIN", str(DEFAULT_BIN)))
if not BINARY.exists():
    BINARY = ROOT / "native" / "target" / "debug" / BINARY_NAME


def encoded(record: dict) -> bytes:
    return json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"


def header(session: str = "synthetic-e2e") -> dict:
    return {"type": "session", "version": 3, "id": session,
            "timestamp": "2026-12-04T00:00:00.000Z", "cwd": "/synthetic/project"}


def user(identifier: str, content: str, parent: str | None = None) -> dict:
    return {"type": "message", "id": identifier, "parentId": parent,
            "timestamp": "2026-12-04T00:00:01.000Z",
            "message": {"role": "user", "content": content, "timestamp": 1796342401000}}


class Client:
    def __init__(self, index: Path):
        self.process = subprocess.Popen([str(BINARY), "--index-dir", str(index)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1)
        self.responses: queue.Queue = queue.Queue()
        self.errors: list[str] = []
        self.sequence = 0
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self._stderr = threading.Thread(target=self._read_errors, daemon=True)
        self._stderr.start()

    def _read(self):
        try:
            for line in self.process.stdout:
                self.responses.put(json.loads(line))
        except Exception as error:
            self.responses.put(error)
        finally:
            self.responses.put(EOFError("native helper exited"))

    def _read_errors(self):
        for line in self.process.stderr:
            self.errors.append(line)

    def send(self, op: str, **args):
        self.sequence += 1
        self.process.stdin.write(json.dumps({"id": self.sequence, "op": op, **args}) + "\n")
        self.process.stdin.flush()
        return self.sequence

    def receive(self, timeout: float = 120):
        try:
            value = self.responses.get(timeout=timeout)
        except queue.Empty:
            raise AssertionError("native request timed out: " + "".join(self.errors)[-4000:])
        if isinstance(value, Exception):
            raise AssertionError(f"{value}: {''.join(self.errors)[-4000:]}")
        return value

    def request(self, op: str, **args):
        identifier = self.send(op, **args)
        value = self.receive()
        assert value.get("id") == identifier, value
        return value

    def call(self, op: str, **args):
        value = self.request(op, **args)
        assert value.get("ok") is True, value
        return value["result"]

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        for stream in [self.process.stdout, self.process.stderr]:
            stream.close()

    def kill(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=10)
        self.process.stdin.close()


class NativeE2E(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pi-chronicles-e2e-")
        self.base = Path(self.temp.name)
        self.index = self.base / "index"
        self.logs = self.base / "sessions"
        self.logs.mkdir()
        self.clients: list[Client] = []
        self.client = self.open_client()

    def tearDown(self):
        for client in reversed(self.clients):
            client.close()
        self.temp.cleanup()

    def open_client(self):
        client = Client(self.index)
        self.clients.append(client)
        return client

    def make_log(self, name="one", records=None):
        path = self.logs / f"{name}.jsonl"
        path.write_bytes(b"".join(encoded(item) for item in (records or [header(name)])))
        return path

    def search(self, query, **kwargs):
        return self.client.call("search", query=query, **kwargs)

    def read_all(self, hit, limit=127):
        parts = []
        offset = 0
        while True:
            record = self.client.call("read", sourceId=hit["sourceId"], entryId=hit["entryId"],
                                      rawOffset=offset, rawLimit=limit)
            self.assertEqual(record["rawEncoding"], "utf8")
            parts.append(record["raw"])
            if record.get("nextRawOffset") is None:
                break
            self.assertGreater(record["nextRawOffset"], offset)
            offset = record["nextRawOffset"]
        joined = "".join(parts)
        self.assertEqual(len(joined.encode()), record["totalRawBytes"])
        return joined

    def test_complete_schema_search_and_lossless_raw(self):
        for source in FIXTURES.glob("*.jsonl"):
            shutil.copyfile(source, self.logs / source.name)
        self.client.call("scan", roots=[str(self.logs)])
        count = sum(len(path.read_bytes().splitlines()) for path in self.logs.glob("*.jsonl"))
        self.assertEqual(self.client.call("status")["entryCount"], count)
        for marker in MANIFEST["searchMarkers"]:
            with self.subTest(category=marker["category"]):
                result = self.search(marker["searchText"], limit=50)
                if marker["searchable"]:
                    self.assertGreater(result["total"], 0, marker)
                else:
                    self.assertEqual(result["total"], 0, marker)
        self.assertEqual(self.search(MANIFEST["opaqueImageData"])["total"], 0)
        # Every physical record, including unknowns and legacy records, must round-trip.
        for path in self.logs.glob("*.jsonl"):
            expected = [line.decode() for line in path.read_bytes().splitlines()]
            session_id = json.loads(expected[0])["id"]
            hits = self.search("", filters={"sessionId": session_id}, limit=50)["hits"]
            self.assertEqual(len(hits), len(expected))
            for hit in hits:
                self.assertEqual(self.read_all(hit), expected[hit["line"] - 1])

    def test_incremental_append_partial_utf8_restart_and_idempotency(self):
        project = self.base / "project"
        project.mkdir()
        agent = self.base / "agent"
        agent.mkdir()
        path = self.make_log(records=[dict(header(), cwd=str(project)), user("one", "zzfirstentry")])
        policy = {"agentDir": str(agent), "cwd": str(project), "projectTrusted": True}

        def sync():
            return self.client.call("sync", paths=[str(path)], historyPolicy=policy)["sources"][0]

        committed = sync()["offset"]
        stamp = self.client.call("status")["opstamp"]
        payload = encoded(user("two", "zzsecondentry " + "東京 🦀" * 20_000, "one"))[:-1] + b"\r\n"
        at = 0
        for end in (payload.index("東".encode()) + 1, len(payload) // 2, len(payload) - 1):
            with path.open("ab") as stream:
                stream.write(payload[at:end])
            at = end
            partial = sync()
            self.assertEqual((partial["status"], partial["added"], partial["offset"], partial["pendingBytes"]),
                             ("indexed", 0, committed, end))
            stamp += 3  # One delete/add checkpoint transaction, no entry documents.
            self.assertEqual(self.client.call("status")["opstamp"], stamp)
            self.assertEqual(self.search("zzsecondentry")["total"], 0)
        self.client.close()
        self.client = self.open_client()
        unchanged = sync()
        self.assertEqual((unchanged["status"], unchanged["offset"], unchanged["pendingBytes"]),
                         ("unchanged", committed, at))
        self.assertEqual(self.client.call("status")["opstamp"], stamp)
        with path.open("ab") as stream:
            stream.write(b"\n")
        completed = sync()
        self.assertEqual((completed["status"], completed["added"], completed["offset"], completed["pendingBytes"]),
                         ("indexed", 1, committed + len(payload), 0))
        finished = self.client.call("status")
        self.assertEqual(finished["entryCount"], 3)
        self.assertGreater(finished["opstamp"], stamp)
        self.assertEqual(sync()["status"], "unchanged")
        self.assertEqual(self.client.call("status")["opstamp"], finished["opstamp"])
        hit = self.search("zzsecondentry")["hits"][0]
        self.assertEqual((hit["byteOffset"], hit["byteLength"]), (committed, len(payload)))
        self.assertEqual(self.read_all(hit, 65521), payload[:-1].decode())

    def test_oversized_partial_append_does_not_advance_the_checkpoint(self):
        path = self.make_log()
        initial = self.client.call("sync", paths=[str(path)])["sources"][0]
        ceiling = 256 * 1024 * 1024
        with path.open("ab") as stream:
            stream.truncate(initial["offset"] + ceiling)
        partial = self.client.call("sync", paths=[str(path)])["sources"][0]
        self.assertEqual((partial["status"], partial["offset"], partial["pendingBytes"]),
                         ("indexed", initial["offset"], ceiling))
        before = self.client.call("status")
        with path.open("ab") as stream:
            stream.write(b"x")
        report = self.client.call("sync", paths=[str(path)])["sources"][0]
        self.assertEqual(report["status"], "error")
        self.assertIn("RECORD_TOO_LARGE", report["error"])
        after = self.client.call("status")
        self.assertEqual((after["opstamp"], after["entryCount"]), (before["opstamp"], 1))

    def test_parallel_writers_and_already_open_readers(self):
        path = self.make_log(records=[header(), user("one", "zzparallelfirst")])
        self.client.call("sync", paths=[str(path)])
        others = [self.open_client() for _ in range(7)]
        for client in others:
            self.assertEqual(client.call("search", query="zzparallelsecond")["total"], 0)
        with path.open("ab") as stream:
            stream.write(encoded(user("two", "zzparallelsecond", "one")))
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            jobs = [pool.submit(client.call, "sync", paths=[str(path)]) for client in [self.client, *others]]
            for job in jobs:
                job.result(timeout=120)
        for client in [self.client, *others]:
            self.assertEqual(client.call("status")["entryCount"], 3)
            self.assertEqual(client.call("search", query="zzparallelsecond")["total"], 1)
        more = [self.make_log(f"independent-{i}", [header(f"parallel-{i}"), user("same", f"zzsource{i}")]) for i in range(8)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            jobs = [pool.submit(client.call, "sync", paths=[str(source)]) for client, source in zip([self.client, *others], more)]
            for job in jobs:
                job.result(timeout=120)
        self.assertEqual(self.client.call("status")["entryCount"], 19)

    def test_empty_rewrite_retains_archive_then_reconciles(self):
        path = self.make_log(records=[header(), user("old", "zzbeforeoverwrite")])
        self.client.call("sync", paths=[str(path)])
        path.write_bytes(b"")
        self.client.call("sync", paths=[str(path)])
        self.assertEqual(self.search("zzbeforeoverwrite")["total"], 1)
        path.write_bytes(encoded(header()) + encoded(user("new", "zzafteroverwrite")))
        for _ in range(20):
            self.client.call("sync", paths=[str(path)])
            if self.search("zzafteroverwrite")["total"] == 1:
                break
            time.sleep(0.2)
        self.assertEqual(self.search("zzafteroverwrite")["total"], 1)
        self.assertEqual(self.search("zzbeforeoverwrite")["total"], 0)
        self.assertEqual(self.client.call("status")["entryCount"], 2)

    def test_rewrite_timer_continuity_across_helper_restart(self):
        project = self.base / "project"
        project.mkdir()
        agent = self.base / "agent"
        agent.mkdir()
        policy = {"agentDir": str(agent), "cwd": str(project), "projectTrusted": True}

        for mode in ("incomplete", "malformed", "uninterrupted"):
            with self.subTest(mode=mode):
                head = dict(header(mode), cwd=str(project))
                old = user("message", "zzbefore" + mode)
                new = user("message", "zzafter" + mode)
                path = self.make_log(mode, [head, old])

                def sync():
                    return self.client.call("sync", paths=[str(path)], historyPolicy=policy)["sources"][0]

                def assert_archive(present, absent):
                    hits = self.search(present["message"]["content"])["hits"]
                    self.assertEqual(len(hits), 1)
                    self.assertEqual(self.read_all(hits[0]), encoded(present)[:-1].decode())
                    self.assertEqual(self.search(absent["message"]["content"])["total"], 0)

                seeded = sync()
                replacement = encoded(head) + encoded(new)
                path.write_bytes(replacement)
                self.assertEqual(sync()["status"], "rewrite_pending")
                assert_archive(old, new)
                time.sleep(1.05)

                opstamp = self.client.call("status")["opstamp"]
                if mode != "uninterrupted":
                    bad_tail = b'{"type":' if mode == "incomplete" else b'{"type":\n'
                    path.write_bytes(replacement + bad_tail)
                    sync()
                    assert_archive(old, new)

                prior = self.client.process
                self.client.close()
                self.assertEqual(prior.returncode, 0)
                self.client = self.open_client()
                self.assertNotEqual(self.client.process.pid, prior.pid)

                if mode != "uninterrupted":
                    reset_opstamp = self.client.call("status")["opstamp"]
                    path.write_bytes(replacement)
                    first = sync()
                    assert_archive(old, new)
                    self.assertGreater(reset_opstamp, opstamp)
                    self.assertEqual(first["retryAfterMs"], 1000)
                    time.sleep(1.05)

                settled = sync()
                self.assertTrue(settled["rewritten"], settled)
                self.assertEqual(settled["offset"], len(replacement))
                self.assertEqual(settled["sourceId"], seeded["sourceId"])
                assert_archive(new, old)

    def test_forced_scan_detects_preserved_stat_middle_edit(self):
        rows = [header(), user("first", "a" * 6000), user("middle", "zzoldmiddlevalue"), user("last", "b" * 6000)]
        path = self.make_log(records=rows)
        self.client.call("sync", paths=[str(path)])
        original = path.stat()
        raw = path.read_bytes().replace(b"zzoldmiddlevalue", b"zznewmiddlevalue")
        path.write_bytes(raw)
        os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))
        for _ in range(20):
            self.client.call("scan", roots=[str(self.logs)], force=True)
            if self.search("zznewmiddlevalue")["total"] == 1:
                break
            time.sleep(0.2)
        self.assertEqual(self.search("zznewmiddlevalue")["total"], 1)
        self.assertEqual(self.search("zzoldmiddlevalue")["total"], 0)

    def test_missing_sources_and_explicit_forget(self):
        path = self.make_log(records=[header(), user("one", "zzpreserveafterdelete")])
        self.client.call("sync", paths=[str(path)])
        hit = self.search("zzpreserveafterdelete")["hits"][0]
        path.unlink()
        self.client.call("sync", paths=[str(path)])
        self.client.call("scan", roots=[str(self.logs)])
        self.assertEqual(self.search("zzpreserveafterdelete")["total"], 1)
        self.client.call("forget", sourceId=hit["sourceId"])
        self.assertEqual(self.search("zzpreserveafterdelete")["total"], 0)
        self.assertEqual(self.client.call("status")["entryCount"], 0)

    def test_filters_ancestry_and_json_field(self):
        shutil.copyfile(FIXTURES / "full-v3.jsonl", self.logs / "full.jsonl")
        self.client.call("scan", roots=[str(self.logs)])
        result = self.search("zzchroniclenestedarguments", filters={"role": "toolResult", "tool": "fixture_read"})
        self.assertEqual(result["total"], 1)
        hit = result["hits"][0]
        read = self.client.call("read", sourceId=hit["sourceId"], entryId=hit["entryId"], ancestors=50)
        self.assertTrue(read["ancestors"])
        self.assertTrue(all(a["sourceId"] == hit["sourceId"] for a in read["ancestors"]))
        self.assertGreater(self.search("data.message.usage.input:120")["total"], 0)
        self.assertEqual(self.search("zzchroniclenestedarguments", filters={"role": "user"})["total"], 0)

    def test_fractional_date_filters_before_count_and_pagination(self):
        token = "zzfractionaldate"
        timestamps = {
            "numeric-lower": ("malformed", -1),
            "lower-before": ("1969-12-31T23:59:59.999500000Z", None),
            "lower-at": ("1969-12-31T23:59:59.999500001Z", None),
            "lower-after": ("1969-12-31T23:59:59.999500002Z", None),
            "millis": ("1970-01-01T00:00:00.000Z", None),
            "numeric-upper": (None, 1),
            "upper-before": ("1970-01-01T00:00:00.001500000Z", None),
            "upper-at": ("1970-01-01T00:00:00.001500001Z", None),
            "upper-after": ("1970-01-01T00:00:00.001500002Z", None),
            "undated": ("malformed", None),
        }
        records = [header()]
        for name, (original, numeric) in timestamps.items():
            # Rank out-of-range candidates ahead of eligible ones.
            content = (token + " ") * 8 if name in {"lower-before", "upper-at"} else token
            record = user(name, content)
            record.pop("timestamp")
            record["message"].pop("timestamp")
            if original is not None:
                record["timestamp"] = original
            if numeric is not None:
                record["message"]["timestamp"] = numeric
            records.append(record)
        path = self.make_log(records=records)
        self.client.call("sync", paths=[str(path)])

        after = "1970-01-01T00:59:59.999500001+01:00"
        before = timestamps["upper-at"][0]
        included = {"lower-at", "lower-after", "millis", "numeric-upper", "upper-before"}
        control = self.search(token)
        control_ids = [hit["entryId"] for hit in control["hits"]]
        self.assertEqual(set(control_ids), set(timestamps))
        self.assertNotIn(control_ids[0], included)
        for filters, expected in [
            ({"after": after}, included | {"upper-at", "upper-after"}),
            ({"before": before}, included | {"numeric-lower", "lower-before"}),
            ({"after": after, "before": timestamps["lower-after"][0]}, {"lower-at"}),
            ({"after": "1970-01-01T00:00:00.001500003Z",
              "before": "1970-01-01T00:00:00.001500004Z"}, set()),
            ({"after": "1969-12-31T23:59:59.999Z", "before": "1970-01-01T00:00:00.001Z"},
             {"numeric-lower", "lower-before", "lower-at", "lower-after", "millis"}),
        ]:
            with self.subTest(filters=filters):
                result = self.search(token, filters=filters)
                self.assertEqual(result["total"], len(expected))
                self.assertEqual({hit["entryId"] for hit in result["hits"]}, expected)

        ranked = [name for name in control_ids if name in included]
        for offset in (0, 2, 4, 6):
            with self.subTest(offset=offset):
                page = self.search(token, filters={"after": after, "before": before}, limit=2, offset=offset)
                self.assertEqual(page["total"], len(included))
                self.assertEqual([hit["entryId"] for hit in page["hits"]], ranked[offset:offset + 2])

        for invalid_before in (timestamps["lower-at"][0], timestamps["lower-before"][0]):
            with self.subTest(invalid_before=invalid_before):
                response = self.client.request("search", query=token,
                                               filters={"after": after, "before": invalid_before})
                self.assertFalse(response["ok"])
                self.assertEqual(response["error"]["code"], "INVALID_ARGUMENT")
                self.assertIn("after must be earlier than before", response["error"]["message"])

    def test_fractional_date_filters_keep_posix_projection(self):
        token = "zzprojecteddate"
        leap = "2016-12-31T23:59:60.000500001Z"
        normal = "2017-01-01T00:00:00.000500002Z"
        far = "9999-12-31T23:59:59.999500001Z"
        path = self.make_log(records=[header(), *[
            dict(user(name, token), timestamp=timestamp)
            for name, timestamp in (("leap", leap), ("normal", normal), ("far", far))
        ]])
        self.client.call("sync", paths=[str(path)])
        for after, before, expected in [
            ("2017-01-01T00:00:00.000500001Z", normal, "leap"),
            (far, "9999-12-31T23:59:59.999500001999Z", None),
            (far, "9999-12-31T23:59:59.999500002999Z", "far"),
        ]:
            with self.subTest(after=after, before=before):
                result = self.client.request("search", query=token, filters={"after": after, "before": before})
                if expected is None:
                    self.assertFalse(result["ok"])
                    self.assertEqual(result["error"]["code"], "INVALID_ARGUMENT")
                else:
                    self.assertTrue(result["ok"], result)
                    self.assertEqual(result["result"]["total"], 1)
                    self.assertEqual([hit["entryId"] for hit in result["result"]["hits"]], [expected])

    def test_bounded_pages_and_invalid_requests_leave_helper_usable(self):
        text = "zzlargepage " + ("東京 🦀" * 30000)
        path = self.make_log(records=[header(), user("big", text)])
        self.client.call("sync", paths=[str(path)])
        hit = self.search("zzlargepage")["hits"][0]
        self.assertLess(len(hit["snippet"].encode()), 10000)
        page = self.client.call("read", sourceId=hit["sourceId"], entryId=hit["entryId"], rawLimit=64)
        self.assertLessEqual(len(page["raw"].encode()), 64)
        self.assertIsNotNone(page.get("nextRawOffset"))
        for op, args in [
            ("search", {"query": "unclosed\"quote"}),
            ("search", {"query": "x", "filters": {"bogus": "x"}}),
            ("search", {"query": "x" * 10000}),
            ("invalid_operation", {}),
        ]:
            with self.subTest(op=op, args=str(args)[:100]):
                self.assertFalse(self.client.request(op, **args)["ok"])
        self.assertEqual(self.client.call("status")["entryCount"], 2)

    def test_process_kill_mid_ingest_and_replay_is_exactly_once(self):
        path = self.make_log(records=[header(), user("existing", "zzprecrash")])
        self.client.call("sync", paths=[str(path)])
        with path.open("ab") as stream:
            for number in range(6000):
                stream.write(encoded(user(f"crash-{number}", f"zzcrashreplay payload {number} " + "a " * 30)))
        self.client.send("sync", paths=[str(path)])
        time.sleep(0.05)
        self.client.kill()
        self.client = self.open_client()
        self.client.call("sync", paths=[str(path)])
        self.client.call("sync", paths=[str(path)])
        self.assertEqual(self.client.call("status")["entryCount"], 6002)
        self.assertEqual(self.search("zzcrashreplay")["total"], 6000)
        self.assertEqual(self.search("zzprecrash")["total"], 1)

    def test_raw_chunk_boundaries_and_non_utf8_records(self):
        # The UTF-8 text and opaque bytes span several independently stored64KiB chunks.
        payload = user("image", "")
        payload["message"]["content"] = [
            {"type": "text", "text": "zzchunkedimage " + "東京🦀" * 9000},
            {"type": "image", "mimeType": "image/png", "data": base64.b64encode(bytes(range(256)) * 1500).decode()},
        ]
        path = self.make_log(records=[header(), payload])
        malformed = b"zzmalformedraw \xff\xfe " + b"payload " * 15000
        with path.open("ab") as stream:
            stream.write(malformed + b"\n")
            stream.write(encoded(user("after-bad", "zzvalidafterbadrecord")))
        self.client.call("sync", paths=[str(path)])
        image_hit = self.search("zzchunkedimage")["hits"][0]
        self.assertEqual(self.read_all(image_hit, 65521), encoded(payload)[:-1].decode())
        bad_hit = self.search("zzmalformedraw")["hits"][0]
        pieces = []
        offset = 0
        while True:
            page = self.client.call("read", sourceId=bad_hit["sourceId"], entryId=bad_hit["entryId"], rawOffset=offset, rawLimit=65521)
            self.assertEqual(page["rawEncoding"], "base64")
            pieces.append(base64.b64decode(page["raw"]))
            if page.get("nextRawOffset") is None:
                break
            offset = page["nextRawOffset"]
        self.assertEqual(b"".join(pieces), malformed)
        self.assertEqual(self.search("zzvalidafterbadrecord")["total"], 1)
        self.assertEqual(self.client.call("status")["entryCount"], 4)


if __name__ == "__main__":
    if not BINARY.is_file():
        raise SystemExit("Build the helper first with npm run build:native or set PI_CHRONICLES_BIN.")
    unittest.main(verbosity=2)
