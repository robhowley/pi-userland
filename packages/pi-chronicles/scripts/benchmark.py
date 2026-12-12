#!/usr/bin/env python3
"""Reproducible synthetic workload, not a relevance benchmark or laptop claim."""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import math
import os
import platform
import random
from pathlib import Path
import statistics
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def elapsed_ms(fn):
    start = time.perf_counter_ns()
    value = fn()
    return (time.perf_counter_ns() - start) / 1_000_000, value


def summarize(values):
    ordered = sorted(values)
    return {"count": len(values), "medianMs": statistics.median(values),
            "p95Ms": ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)],
            "minMs": ordered[0], "maxMs": ordered[-1]}


def proc_memory(pid):
    result = {}
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith(("VmRSS:", "VmHWM:")):
                key, value, _ = line.split()
                result[{"VmRSS:": "rssBytes", "VmHWM:": "peakRssBytes"}[key]] = int(value) * 1024
        for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
            if line.startswith("Pss:"):
                result["pssBytes"] = int(line.split()[1]) * 1024
    except (FileNotFoundError, PermissionError):
        pass
    return result


def reader_memory_totals(memories):
    count = len(memories)
    rss = [memory["rssBytes"] for memory in memories if "rssBytes" in memory]
    pss = [memory["pssBytes"] for memory in memories if "pssBytes" in memory]
    return {"count": count, "sumRssBytes": sum(rss) if count and len(rss) == count else None,
            "sumPssBytes": sum(pss) if count and len(pss) == count else None,
            "rssSampleCount": len(rss), "pssSampleCount": len(pss), "perReader": memories}


def binary_identity(binary):
    argument = str(binary)
    sha256 = None
    # Match the Client's subprocess argument. A bare name can be found on PATH.
    try:
        if os.path.dirname(argument) and binary.is_file():
            digest = hashlib.sha256()
            with binary.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            sha256 = digest.hexdigest()
    except OSError:
        pass
    return {"binary": argument, "binarySha256": sha256}


def positive_int(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sessions", type=positive_int, default=40)
    parser.add_argument("--entries", type=positive_int, default=500)
    parser.add_argument("--queries", type=positive_int, default=120)
    parser.add_argument("--output", type=Path, default=ROOT / "docs" / "benchmark.json")
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("chronicles_e2e", ROOT / "__tests__" / "native-e2e.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    Client, encoded, header, user = module.Client, module.encoded, module.header, module.user
    report = {"synthetic": True, **binary_identity(module.BINARY),
              "environment": {"platform": platform.platform(), "python": platform.python_version(),
                              "availableCpus": len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()},
              "method": "JSONL round-trip wall time; helper executable read before startup to compute SHA-256 when available; "
                        "OS file cache warm after import; mmap pages are not forced resident; no cache flushing; no model calls.",
              "sessions": args.sessions, "entriesPerSession": args.entries}
    clients = []
    with tempfile.TemporaryDirectory(prefix="pi-chronicles-benchmark-") as temporary:
        base = Path(temporary)
        logs, index = base / "sessions", base / "index"
        logs.mkdir()
        words = ["writer locking transaction checkpoint recovery", "memory mmap search tantivy archive",
                 "tool arguments nested output diagnostics", "model provider usage tokens cost",
                 "branch summary context edit compaction", "extension session lifecycle shutdown"]
        files = []
        for session in range(args.sessions):
            path = logs / f"session-{session:04d}.jsonl"
            files.append(path)
            with path.open("wb") as stream:
                stream.write(encoded(header(f"bench-{session:04d}")))
                for entry in range(args.entries):
                    record = user(f"entry-{entry:06d}",
                                  f"zzbenchmark item{entry % 79} topic{session % 11} "
                                  f"{words[entry % len(words)]}. " +
                                  "The session archive retains original evidence and resolves its source. " * 5,
                                  f"entry-{entry-1:06d}" if entry else None)
                    record["message"]["role"] = "user" if entry % 2 == 0 else "assistant"
                    if record["message"]["role"] == "assistant":
                        record["message"].update({"api": "synthetic", "provider": "synthetic",
                                                  "model": "benchmark-model", "stopReason": "stop"})
                    stream.write(encoded(record))
        report["sourceBytes"] = sum(path.stat().st_size for path in files)
        start = time.perf_counter_ns()
        writer = Client(index)
        clients.append(writer)
        writer.call("status")
        report["emptyHelperStartAndStatusMs"] = (time.perf_counter_ns() - start) / 1_000_000
        build_ms, result = elapsed_ms(lambda: writer.call("scan", roots=[str(logs)]))
        if result.get("errors"):
            raise RuntimeError(result)
        report["initialBuildMs"] = build_ms
        status = writer.call("status")
        assert status["entryCount"] == args.sessions * (args.entries + 1), status
        report["logicalEntries"] = status["entryCount"]
        report["indexBytes"] = status["sizeBytes"]
        report["importHelperMemory"] = proc_memory(writer.process.pid)
        report["schemaVersion"] = status["schemaVersion"]
        report["tantivyVersion"] = status["tantivyVersion"]
        noop_ms, noop = elapsed_ms(lambda: writer.call("scan", roots=[str(logs)]))
        report["unchangedScanMs"] = noop_ms
        assert noop.get("added", 0) == 0, noop
        start = time.perf_counter_ns()
        reader = Client(index)
        clients.append(reader)
        reader.call("status")
        report["existingIndexStartAndStatusMs"] = (time.perf_counter_ns() - start) / 1_000_000
        times = []
        for number in range(args.queries + 10):
            query = f"item{number % min(args.entries, 79)} topic{number % min(args.sessions, 11)}"
            took, result = elapsed_ms(lambda query=query: reader.call("search", query=query, limit=5))
            assert result["total"] > 0, result
            if number >= 10:
                times.append(took)
        report["warmSearch"] = summarize(times)
        report["readerMemoryAfterSearch"] = proc_memory(reader.process.pid)
        append_times = []
        for number in range(10):
            with files[0].open("ab") as stream:
                stream.write(encoded(user(f"append-{number}", f"zzappendbenchmark id{number}")))
            took, _ = elapsed_ms(lambda: writer.call("sync", paths=[str(files[0])]))
            append_times.append(took)
        report["singleRecordAppend"] = summarize(append_times)
        assert reader.call("search", query="zzappendbenchmark")["total"] == 10
        # A large opaque payload must not be tokenized or returned with a search hit.
        image = {"type": "image", "mimeType": "image/png",
                 "data": base64.b64encode(random.Random(0).randbytes(8 * 1024 * 1024)).decode()}
        large = user("image", "")
        large["message"]["content"] = [{"type": "text", "text": "zzlargeopaqueimage"}, image]
        image_file = logs / "image.jsonl"
        image_file.write_bytes(encoded(header("large-image")) + encoded(large))
        image_ms, _ = elapsed_ms(lambda: writer.call("sync", paths=[str(image_file)]))
        report["imageSourceBytes"] = image_file.stat().st_size
        report["imageImportMs"] = image_ms
        image_reader = Client(index)
        clients.append(image_reader)
        image_reader.call("status")
        image_times = []
        for _ in range(30):
            took, result = elapsed_ms(lambda: image_reader.call("search", query="zzlargeopaqueimage", limit=5))
            assert result["total"] == 1, result
            assert len(json.dumps(result)) < 10000
            image_times.append(took)
        report["largeImageRecordSearch"] = summarize(image_times)
        report["imageReaderMemory"] = proc_memory(image_reader.process.pid)
        hit = result["hits"][0]
        page_ms, page = elapsed_ms(lambda: image_reader.call("read", sourceId=hit["sourceId"], entryId=hit["entryId"], rawLimit=65536))
        assert len(page["raw"].encode()) <= 65536
        report["largeImage64KiBReadMs"] = page_ms
        report["imageReaderMemoryAfterPage"] = proc_memory(image_reader.process.pid)
        # Report PSS, not only the sum of RSS, when describing shared mapped pages.
        readers = [reader, image_reader]
        for _ in range(6):
            helper = Client(index)
            clients.append(helper)
            readers.append(helper)
            helper.call("search", query="item1 topic1", limit=5)
        memories = [proc_memory(helper.process.pid) for helper in readers]
        report["eightReaders"] = reader_memory_totals(memories)
        writer.call("status")
        report["finalIndexBytes"] = writer.call("status")["sizeBytes"]
        for helper in reversed(clients):
            helper.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
