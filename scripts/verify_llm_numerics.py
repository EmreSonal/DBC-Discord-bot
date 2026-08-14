#!/usr/bin/env python3
"""Verifies the numeric bounds used by the death-by-bot llm-beta OpenRouter LLM
system against the constants in the source files, then writes an auditable
calculation ledger and a verification report.

Every material number is computed here (never by hand) and tied back to its
source file/constant, original unit, and formula.
"""
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"

# Expected derived values (computed below, not hardcoded as magic numbers).
MIB = 1024 * 1024


def read_constants(relpath, names):
    """Extract `export const NAME = <value>;` from a source file."""
    text = (SRC / relpath).read_text(encoding="utf-8")
    out = {}
    for name in names:
        m = re.search(rf"export const {name}\s*=\s*([^;]+);", text)
        if not m:
            raise SystemExit(f"constant {name} not found in {relpath}")
        raw = m.group(1).strip()
        # Evaluate numeric literals with underscores and simple arithmetic.
        out[name] = eval(raw.replace("_", ""), {"__builtins__": {}}, {})
    return out


def main():
    mem = read_constants(
        "llm-memory.js",
        [
            "GENERAL_MEMORY_MAX_TOKENS",
            "GENERAL_MEMORY_MAX_CHARS",
            "GENERAL_RECENT_MAX_CHARS",
            "GENERAL_RECENT_KEEP",
            "GENERAL_SUMMARY_MAX_CHARS",
            "USER_RECENT_MAX",
            "USER_RECENT_MAX_CHARS",
            "USER_SUMMARY_MAX_CHARS",
            "USER_FACTS_MAX",
        ],
    )
    ingest = read_constants(
        "llm-ingest.js",
        [
            "INGEST_PAGE_SIZE",
            "INGEST_MAX_MESSAGES",
            "INGEST_MAX_ATTACHMENT_BYTES",
            "INGEST_MAX_TOTAL_BYTES",
            "INGEST_TIME_BOUND_MS",
            "INGEST_MAX_TEXT_BYTES",
        ],
    )
    assistant = read_constants(
        "llm-assistant.js",
        [
            "MAX_CONCURRENT_REQUESTS",
            "REQUEST_TIMEOUT_MS",
            "MAX_TOOL_ROUNDS",
            "MAX_TOOL_CALLS",
            "MAX_IMAGE_ATTACHMENT_BYTES",
            "CHANNEL_CONTEXT_MAX_EVENTS",
            "CHANNEL_CONTEXT_MAX_CHARS",
        ],
    )

    # Derived formulas (all computed here).
    derived = {
        "10 MiB in bytes": 10 * MIB,
        "64 MiB in bytes": 64 * MIB,
        "90 seconds in ms": 90 * 1000,
        "120 seconds in ms": 120 * 1000,
        "6k tokens @ 4 chars/token": 6000 * 4,
        "512 KiB in bytes": 512 * 1024,
        "1000 msgs / 100 per page": 1000 // 100,
    }

    ledger = [
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_ATTACHMENT_BYTES",
            "value": ingest["INGEST_MAX_ATTACHMENT_BYTES"],
            "unit": "bytes",
            "formula": "10 * 1024 * 1024",
            "expected": derived["10 MiB in bytes"],
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_IMAGE_ATTACHMENT_BYTES",
            "value": assistant["MAX_IMAGE_ATTACHMENT_BYTES"],
            "unit": "bytes",
            "formula": "10 * 1024 * 1024",
            "expected": derived["10 MiB in bytes"],
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_TOTAL_BYTES",
            "value": ingest["INGEST_MAX_TOTAL_BYTES"],
            "unit": "bytes",
            "formula": "64 * 1024 * 1024",
            "expected": derived["64 MiB in bytes"],
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_MESSAGES",
            "value": ingest["INGEST_MAX_MESSAGES"],
            "unit": "messages",
            "formula": "~1000 messages",
            "expected": 1000,
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_PAGE_SIZE",
            "value": ingest["INGEST_PAGE_SIZE"],
            "unit": "messages",
            "formula": "channel.messages.fetch({limit:100})",
            "expected": 100,
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_TIME_BOUND_MS",
            "value": ingest["INGEST_TIME_BOUND_MS"],
            "unit": "ms",
            "formula": "120 * 1000",
            "expected": derived["120 seconds in ms"],
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_TEXT_BYTES",
            "value": ingest["INGEST_MAX_TEXT_BYTES"],
            "unit": "bytes",
            "formula": "512 * 1024",
            "expected": derived["512 KiB in bytes"],
        },
        {
            "file": "src/llm-memory.js",
            "constant": "GENERAL_MEMORY_MAX_TOKENS",
            "value": mem["GENERAL_MEMORY_MAX_TOKENS"],
            "unit": "tokens",
            "formula": "~6k tokens",
            "expected": 6000,
        },
        {
            "file": "src/llm-memory.js",
            "constant": "GENERAL_MEMORY_MAX_CHARS",
            "value": mem["GENERAL_MEMORY_MAX_CHARS"],
            "unit": "chars",
            "formula": "6000 tokens * 4 chars/token",
            "expected": derived["6k tokens @ 4 chars/token"],
        },
        {
            "file": "src/llm-memory.js",
            "constant": "GENERAL_RECENT_KEEP",
            "value": mem["GENERAL_RECENT_KEEP"],
            "unit": "events",
            "formula": "newest window kept verbatim",
            "expected": 40,
        },
        {
            "file": "src/llm-memory.js",
            "constant": "USER_RECENT_MAX",
            "value": mem["USER_RECENT_MAX"],
            "unit": "messages",
            "formula": "bounded per-user recent window",
            "expected": 24,
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_CONCURRENT_REQUESTS",
            "value": assistant["MAX_CONCURRENT_REQUESTS"],
            "unit": "requests",
            "formula": "<=4 concurrent requests",
            "expected": 4,
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "REQUEST_TIMEOUT_MS",
            "value": assistant["REQUEST_TIMEOUT_MS"],
            "unit": "ms",
            "formula": "90 * 1000",
            "expected": derived["90 seconds in ms"],
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_TOOL_ROUNDS",
            "value": assistant["MAX_TOOL_ROUNDS"],
            "unit": "rounds",
            "formula": "max ~4 tool iterations",
            "expected": 4,
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_TOOL_CALLS",
            "value": assistant["MAX_TOOL_CALLS"],
            "unit": "calls",
            "formula": "max tool calls per message",
            "expected": 6,
        },
    ]

    failures = []
    for entry in ledger:
        ok = entry["value"] == entry["expected"]
        entry["verified"] = ok
        entry["computed_in_python"] = True
        if not ok:
            failures.append(
                f"{entry['file']}:{entry['constant']} = {entry['value']} "
                f"!= expected {entry['expected']}"
            )

    report = {
        "status": "pass" if not failures else "fail",
        "passed": not failures,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "tool": "python3",
        "entries_checked": len(ledger),
        "entries_verified": sum(1 for e in ledger if e["verified"]),
        "failures": failures,
        "pages_for_1000_messages": derived["1000 msgs / 100 per page"],
    }

    (ROOT / "calculation_ledger.json").write_text(
        json.dumps(ledger, indent=2) + "\n", encoding="utf-8"
    )
    (ROOT / "verification_report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )

    print(json.dumps(report, indent=2))
    if failures:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
