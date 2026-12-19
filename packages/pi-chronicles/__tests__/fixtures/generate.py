#!/usr/bin/env python3
"""Reproduce synthetic Pi fixtures; no user sessions, randomness, or dependencies."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
START = datetime(2026, 12, 4, tzinfo=timezone.utc)
BASE_MS = int(START.timestamp() * 1000)
MARKERS: list[dict] = []


def marker(category: str, *, search: bool = True) -> str:
    search_text = "zzchronicle" + category.replace("_", "")
    MARKERS.append({"category": category, "searchText": search_text, "searchable": search})
    return search_text


def iso(n: int) -> str:
    return (START + timedelta(seconds=n)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def usage() -> dict:
    return {
        "input": 120, "output": 30, "cacheRead": 50, "cacheWrite": 10,
        "cacheWrite1h": 4, "reasoning": 5, "totalTokens": 210,
        "cost": {"input": 0.00012, "output": 0.00009, "cacheRead": 0.000005,
                 "cacheWrite": 0.0000125, "total": 0.0002275, "totalFromProvider": True},
    }


def header(identifier: str, version: int | None = 3, **extra) -> dict:
    value = {"type": "session", "id": identifier, "timestamp": iso(0),
             "cwd": "/synthetic/projects/π-chronicles", **extra}
    if version is not None:
        value["version"] = version
    return value


rows = [header("chronicles-fixture-v3", parentSession="/synthetic/sessions/origin.jsonl")]


def entry(entry_type: str, *, parent: str | None = "PREVIOUS", **fields) -> dict:
    n = len(rows)
    value = {"type": entry_type, "id": f"{n:08x}",
             "parentId": (rows[-1].get("id") if n > 1 else None) if parent == "PREVIOUS" else parent,
             "timestamp": iso(n), **fields}
    rows.append(value)
    return value


def message(role: str, **fields) -> dict:
    return {"role": role, "timestamp": BASE_MS + len(rows) * 1000, **fields}


def assistant(content: list, **fields) -> dict:
    return message("assistant", content=content, api="openai-responses", provider="synthetic",
                   model="fixture-model", usage=usage(), stopReason=fields.pop("stopReason", "stop"), **fields)


system = entry("message", message=message("system", content=[{
    "type": "text", "text": marker("system_content"), "textSignature": marker("text_signature", search=False),
}], sections={"preamble": marker("system_section"), "cwd": "/synthetic/projects/π-chronicles"},
    toolsAdded=[{"name": "fixture_read", "description": marker("tool_declaration"),
                 "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}]))
entry("model_change", provider="synthetic", modelId=marker("selected_model"))
entry("thinking_level_change", thinkingLevel="high")
user = entry("message", message=message("user", content=marker("user_string") + " café 東京 🦀 e\u0301"))
call = entry("message", message=assistant([
    {"type": "thinking", "thinking": marker("thinking"), "thinkingSignature": marker("thinking_signature", search=False), "redacted": False},
    {"type": "text", "text": marker("assistant_text")},
    {"type": "toolCall", "id": "call-fixture-read", "name": "fixture_read", "namespace": "filesystem",
     "arguments": {"path": "/synthetic/" + marker("tool_arguments") + ".txt", "options": {"verbose": True, "limit": 3}},
     "thoughtSignature": marker("tool_signature", search=False)},
    {"type": "toolCall", "id": "call-invalid-json", "name": "fixture_bad", "arguments": {},
     "argumentsError": marker("arguments_error") + ': model returned {"incomplete":'},
], responseModel="physical-fixture-model", responseId="response-fixture-one", providerThinkingLevel="medium",
    thinkingLevel="high", diagnostics=[{"type": "synthetic_diagnostic", "timestamp": BASE_MS + 5000,
        "error": {"name": "SyntheticError", "message": marker("diagnostic_error"), "stack": "synthetic stack", "code": "TEST"},
        "details": {"attempt": 1, "note": marker("diagnostic_details")}}],
    stopReason="toolUse", rawStopReason="tool_calls", endTurn=False, durationMs=12.5,
    futureAssistantField={"comment": marker("future_assistant_field")}))
result = entry("message", message=message("toolResult", toolCallId="call-fixture-read", toolName="fixture_read",
    content=[{"type": "text", "text": marker("tool_result")}],
    details={"path": "/synthetic/example.txt", "deep": [{"note": marker("tool_details")}]},
    usage=usage(), nestedCalls={"complete": False, "calls": [
        {"id": "nested-one", "name": "fixture_stat", "arguments": {"path": marker("nested_arguments")}, "status": "ok", "durationMs": 0.75},
        {"id": "nested-two", "name": "fixture_large", "argumentsBytes": 123456, "status": "error", "error": marker("nested_error"), "durationMs": 1},
        {"id": "nested-three", "name": "fixture_pending", "arguments": {}, "status": "unfinished"},
    ]}, isError=False, durationMs=3.5))
entry("message", message=message("toolResult", toolCallId="call-invalid-json", toolName="fixture_bad",
    content=[{"type": "text", "text": marker("tool_error")}], isError=True))
image_base64 = base64.b64encode(b"synthetic-image-payload-not-a-real-image").decode()
entry("message", message=message("user", content=[
    {"type": "text", "text": marker("user_blocks")},
    {"type": "image", "mimeType": "image/png", "data": image_base64},
]))
entry("message", message=message("toolResult", toolCallId="call-image", toolName="fixture_image",
    content=[{"type": "text", "text": marker("tool_image_text")},
             {"type": "image", "mimeType": "image/png", "data": image_base64}], isError=False))
entry("message", message=message("system", content=marker("system_patch_content"),
    sections={"preamble": None, "skills": marker("system_patch_section")}, toolsRemoved=[{"name": "fixture_read"}]))
entry("usage", kind="cache_warm", provider="synthetic", model="fixture-model", usage=usage(), note=marker("usage_note"))
entry("usage", kind="future_usage_operation", provider="synthetic", model="fixture-model", usage=usage(), note=marker("future_usage"))
entry("message", message=message("bashExecution", command="printf " + marker("bash_command"),
    output=marker("bash_output"), exitCode=0, cancelled=False, truncated=False, excludeFromContext=False))
entry("message", message=message("bashExecution", command="printf " + marker("excluded_bash_command"),
    output=marker("excluded_bash_output"), cancelled=True, truncated=True,
    fullOutputPath="/synthetic/" + marker("bash_output_path") + ".log",
    fullOutputError=marker("bash_output_error"), excludeFromContext=True))
custom = entry("custom", customType="fixture.extension-state", data={"text": marker("custom_data"),
    "data": marker("nested_plain_data"), "nested": [{"flag": True, "null": None, "amount": 42}]})
entry("custom_message", customType="fixture.visible", content=marker("custom_message_string"),
    display=True, details={"note": marker("custom_message_details")} )
entry("custom_message", customType="fixture.hidden", content=[{"type": "text", "text": marker("hidden_custom_message")},
    {"type": "image", "mimeType": "image/png", "data": image_base64}], display=False)
original = entry("message", message=message("user", content=marker("original_before_edit")))
entry("context_edit", targetId=original["id"], replacement={"content": marker("replacement_content")})
entry("context_edit", targetId=result["id"], replacement={"content": [{"type": "text", "text": marker("replacement_block")}]})
entry("context_edit", targetId=custom["id"], replacement=None, futureInvalidTargetExplanation="Synthetic malformed semantic target: retain raw, do not apply projection")
entry("context_edit", targetId=original["id"], replacement=None)
compaction = entry("compaction", summary=marker("compaction_summary"), firstKeptEntryId=result["id"],
    tokensBefore=12345, details={"readFiles": ["/synthetic/read.txt"], "modifiedFiles": ["/synthetic/modified.txt"],
        "note": marker("compaction_details")}, usage=usage(), fromHook=False,
    systemMessage=message("system", content=marker("compaction_system"), sections={"skills": marker("checkpoint_section")},
                          toolsAdded=[{"name": "fixture_write", "description": "checkpoint tool", "parameters": {"type": "object"}}]))
left_branch = entry("message", message=assistant([{"type": "text", "text": marker("abandoned_branch")}]))
entry("branch_summary", parent=user["id"], fromId=left_branch["id"], summary=marker("branch_summary"),
    details={"readFiles": [], "modifiedFiles": [], "note": marker("branch_details")}, usage=usage(), fromHook=True)
entry("message", message=message("user", content=marker("alternate_branch")))
entry("label", targetId=user["id"], label=marker("label_set"))
entry("label", targetId=user["id"])
entry("session_info", name=marker("name_set"))
entry("session_info")
entry("session_info", name="Synthetic chronicles schema fixture")
entry("message", parent=None, message=message("user", content=marker("second_root")))
entry("message", message=message("custom", customType="fixture.direct-custom-role", content=marker("custom_role"), display=False, details={"x": 1}))
entry("message", message=message("branchSummary", fromId=user["id"], summary=marker("legacy_branch_role")))
entry("message", message=message("compactionSummary", tokensBefore=999, summary=marker("legacy_compaction_role")))
entry("message", message=message("futureRole", content=marker("future_role"), futureMetadata={"nested": marker("future_role_data")}))
entry("future_entry", futurePayload={"text": marker("future_entry"), "data": marker("future_entry_data"), "list": [1, True, None]},
    futureRawNumbers={"negative": -17, "fraction": 0.125})
entry("message", message=assistant([
    {"type": "thinking", "thinking": "", "redacted": True, "thinkingSignature": marker("redacted_signature", search=False)},
    {"type": "text", "text": marker("assistant_deferred")},
], stopReason="deferred", deferred={"provider": "synthetic", "modelId": "fixture-model", "api": "openai-responses",
    "id": "deferred-fixture", "expiresAt": BASE_MS + 86400000, "pollAfterMs": 1000, "data": {"note": marker("deferred_data")}}))
for reason in ["pending", "stop", "length", "error", "aborted"]:
    extra = {"errorMessage": marker("assistant_error")} if reason == "error" else {}
    entry("message", message=assistant([{"type": "text", "text": marker("stop_" + reason)}], stopReason=reason, **extra))
rows[-1]["id"] = "00000000-0000-4000-8000-000000000044"

v1 = [header("chronicles-fixture-v1", None),
    {"type": "model_change", "timestamp": iso(1), "provider": "synthetic", "modelId": "legacy-model"},
    {"type": "message", "timestamp": iso(2), "message": {"role": "user", "content": marker("legacy_v1_user"), "timestamp": BASE_MS + 2000}},
    {"type": "message", "timestamp": iso(3), "message": assistant([{"type": "text", "text": marker("legacy_v1_assistant")}])},
    {"type": "compaction", "timestamp": iso(4), "summary": marker("legacy_v1_compaction"), "firstKeptEntryIndex": 2, "tokensBefore": 400},
]
v2 = [header("chronicles-fixture-v2", 2),
    {"type": "message", "id": "b0000001", "parentId": None, "timestamp": iso(1), "message": {"role": "user", "content": marker("legacy_v2_user"), "timestamp": BASE_MS + 1000}},
    {"type": "message", "id": "b0000002", "parentId": "b0000001", "timestamp": iso(2), "message": {
        "role": "hookMessage", "customType": "fixture.legacy-hook", "content": marker("legacy_hook_role"), "display": True,
        "details": {"note": marker("legacy_hook_details")}, "timestamp": BASE_MS + 2000}},
]
fork = [header("chronicles-fixture-fork", parentSession="/synthetic/sessions/full-v3.jsonl"), copy.deepcopy(system), copy.deepcopy(user)]
fork[2]["parentId"] = system["id"]
fork.append({"type": "message", "id": "f0000001", "parentId": user["id"], "timestamp": iso(100),
             "message": {"role": "user", "content": marker("fork_unique"), "timestamp": BASE_MS + 100000}})

fixtures = {"full-v3.jsonl": rows, "legacy-v1.jsonl": v1, "legacy-v2.jsonl": v2, "fork-v3.jsonl": fork}
manifest = {"synthetic": True, "generatedBy": "generate.py", "inspectedPiVersion": "1.6.1", "sessionVersion": 3,
    "fixtures": {}, "searchMarkers": MARKERS,
    "opaqueImageData": image_base64,
    "importantRefs": {"system": system["id"], "user": user["id"], "assistantToolCall": call["id"],
        "toolResult": result["id"], "originalBeforeEdit": original["id"], "compaction": compaction["id"],
        "abandonedBranch": left_branch["id"]},
    "expectations": {
        "allBranchesRemainSearchable": True, "originalsSurviveContextEdits": True,
        "forkedEntryIdsAreSourceScoped": True, "legacyRawRecordsRemainUnmodified": True,
        "imageDataAndSignaturesAreRawOnly": True, "ordinaryDataPropertiesAreSearchable": True,
        "activeLeafCannotBeInferredAfterUnrecordedTreeNavigation": True,
    }}
for name, records in fixtures.items():
    text = "".join(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n" for record in records)
    data = text.encode("utf-8")
    (ROOT / name).write_bytes(data)
    manifest["fixtures"][name] = {
        "lineCount": len(records), "entryCount": len(records) - 1, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
        "sessionId": records[0]["id"], "version": records[0].get("version", 1),
        "types": sorted(set(record["type"] for record in records)),
        "roles": sorted(set(record["message"]["role"] for record in records if record["type"] == "message")),
        "rootEntryIds": [record.get("id") for record in records[1:] if record.get("parentId", "ABSENT") is None],
    }
for item in MARKERS:
    item["occurrences"] = [
        {"file": name, "line": n, "entryId": record.get("id")}
        for name, records in fixtures.items() for n, record in enumerate(records, start=1)
        if item["searchText"] in json.dumps(record, ensure_ascii=False)
    ]
(ROOT / "expected.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
life_header = header("chronicles-lifecycle")
life_user = {"type": "message", "id": "a0000001", "parentId": None, "timestamp": iso(1),
             "message": {"role": "user", "content": "zzlifecycleoriginal", "timestamp": BASE_MS + 1000}}
life_answer = {"type": "message", "id": "a0000002", "parentId": "a0000001", "timestamp": iso(2),
               "message": {"role": "assistant", "content": [{"type": "text", "text": "zzlifecycleappended"}],
                           "api": "openai-responses", "provider": "synthetic", "model": "fixture-model",
                           "usage": usage(), "stopReason": "stop", "timestamp": BASE_MS + 2000}}


def jsonline(record: dict) -> str:
    return json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"


initial = jsonline(life_header) + jsonline(life_user)
complete = initial + jsonline(life_answer)
changed = complete.replace("zzlifecycleoriginal", "zzlifecyclerevisedx")
assert len(changed.encode()) == len(complete.encode())
answer_line = jsonline(life_answer)
split = answer_line.index("zzlifecycleappended") + len("zzlifecycle")
lifecycle = {
    "synthetic": True,
    "instructions": "Apply in a temporary directory. The caller chooses sync/scan operations and asserts committed state; fixture never mutates real sessions.",
    "scenarios": [
        {"name": "first-write-and-idempotent-append", "path": "active.jsonl", "steps": [
            {"action": "missing", "expectedCompleteRecords": 0, "note": "Path can precede file creation."},
            {"action": "write", "text": initial, "expectedCompleteRecords": 2},
            {"action": "unchanged", "expectedCompleteRecords": 2},
            {"action": "append", "text": answer_line, "expectedCompleteRecords": 3},
            {"action": "unchanged", "expectedCompleteRecords": 3},
        ]},
        {"name": "incomplete-final-record-across-restart", "path": "partial.jsonl", "steps": [
            {"action": "write", "text": initial + answer_line[:split], "expectedCompleteRecords": 2},
            {"action": "restart", "note": "Checkpoint must stop before incomplete bytes."},
            {"action": "append", "text": answer_line[split:], "expectedCompleteRecords": 3},
        ]},
        {"name": "same-size-source-edit", "path": "rewrite.jsonl", "steps": [
            {"action": "write", "text": complete, "expectedCompleteRecords": 3},
            {"action": "rewrite-preserving-size-and-mtime", "text": changed, "force": True,
             "expectedCompleteRecords": 3, "note": "Detect with force reconciliation even when the stat fast path is unchanged."},
        ]},
        {"name": "source-truncation-and-replacement", "path": "replace.jsonl", "steps": [
            {"action": "write", "text": complete, "expectedCompleteRecords": 3},
            {"action": "write", "text": "", "note": "Transient migration rewrite; do not permanently destroy the last usable committed source."},
            {"action": "write", "text": initial, "expectedCompleteRecords": 2},
            {"action": "replace-inode", "text": complete, "expectedCompleteRecords": 3},
        ]},
        {"name": "malformed-complete-record", "path": "damaged.jsonl", "steps": [
            {"action": "write", "text": initial + '{"type":"message",BROKEN}\n' + answer_line,
             "expectedCompleteRecords": 3, "note": "Report malformed physical line; do not invent a record or lose preceding valid entries."},
        ]},
    ],
}
(ROOT / "lifecycle.json").write_text(json.dumps(lifecycle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"Generated {len(fixtures)} synthetic fixtures; {sum(len(x) for x in fixtures.values())} lines; {len(MARKERS)} markers.")
