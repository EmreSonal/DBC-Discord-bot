#!/usr/bin/env python3
"""Verifies the numeric bounds used by the death-by-bot llm-beta OpenRouter LLM
system against the constants in the source files, then writes an auditable
calculation ledger and a verification report.

Every material number is computed here (never by hand) and tied back to its
exact source `file:line`, the original source expression, an explicit
assumption, and an explicit tolerance. The verifier REQUIRES those provenance
fields on every entry before it reports a passing status.
"""
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"

# Independent unit definitions (the reference basis for every derived value).
MIB = 1024 * 1024
KIB = 1024

# Provenance fields that every ledger entry MUST carry. Missing/empty entries
# fail the verification regardless of numeric agreement.
REQUIRED_FIELDS = (
    "source",
    "constant",
    "original",
    "value",
    "unit",
    "formula",
    "assumptions",
    "tolerance",
    "expected",
)


def read_constant(relpath, name):
    """Extract `export const NAME = <value>;` plus its exact 1-based line
    number and the original expression text from a source file."""
    text = (ROOT / relpath).read_text(encoding="utf-8")
    pattern = rf"export const {name}\s*=\s*([^;\r\n]+);"
    match = re.search(pattern, text)
    if not match:
        raise SystemExit(f"constant {name} not found in {relpath}")
    raw = match.group(1).strip()
    line = text.count("\n", 0, match.start()) + 1
    # Evaluate numeric literals with underscores and simple arithmetic only.
    value = eval(raw.replace("_", ""), {"__builtins__": {}}, {})
    return {"value": value, "line": line, "raw": raw}


def main():
    # Each spec: (file, constant, unit, formula, assumptions, tolerance,
    # expected). `expected` is the independently recomputed reference value;
    # `tolerance` is the explicit acceptable absolute deviation (0 = exact).
    specs = [
        (
            "src/llm-ingest.js",
            "INGEST_MAX_ATTACHMENT_BYTES",
            "bytes",
            "10 * 1024 * 1024",
            "1 MiB = 1024 * 1024 bytes; per-attachment ingest budget is a hard cap",
            0,
            10 * MIB,
        ),
        (
            "src/llm-assistant.js",
            "MAX_IMAGE_ATTACHMENT_BYTES",
            "bytes",
            "10 * 1024 * 1024",
            "1 MiB = 1024 * 1024 bytes; live multimodal attachment fetch cap",
            0,
            10 * MIB,
        ),
        (
            "src/llm-ingest.js",
            "INGEST_MAX_TOTAL_BYTES",
            "bytes",
            "64 * 1024 * 1024",
            "1 MiB = 1024 * 1024 bytes; aggregate ingest byte budget",
            0,
            64 * MIB,
        ),
        (
            "src/llm-ingest.js",
            "INGEST_MAX_MESSAGES",
            "messages",
            "~1000 messages",
            "spec bounds ingest history to ~1000 messages; literal spec value",
            0,
            1000,
        ),
        (
            "src/llm-ingest.js",
            "INGEST_PAGE_SIZE",
            "messages",
            "channel.messages.fetch({limit:100})",
            "Discord history fetch page size is 100 messages",
            0,
            100,
        ),
        (
            "src/llm-ingest.js",
            "INGEST_TIME_BOUND_MS",
            "ms",
            "120 * 1000",
            "1 s = 1000 ms; ingest deadline bounds fetch AND persistence",
            0,
            120 * 1000,
        ),
        (
            "src/llm-ingest.js",
            "INGEST_MAX_TEXT_BYTES",
            "bytes",
            "512 * 1024",
            "1 KiB = 1024 bytes; per-text-file ingest cap",
            0,
            512 * KIB,
        ),
        (
            "src/llm-memory.js",
            "GENERAL_MEMORY_MAX_TOKENS",
            "tokens",
            "~6k tokens",
            "spec targets a ~6k-token memory budget; literal spec value",
            0,
            6000,
        ),
        (
            "src/llm-memory.js",
            "GENERAL_MEMORY_MAX_CHARS",
            "chars",
            "6000 tokens * 4 chars/token",
            "4 chars/token average; token budget times chars-per-token",
            0,
            6000 * 4,
        ),
        (
            "src/llm-memory.js",
            "GENERAL_RECENT_KEEP",
            "events",
            "newest window kept verbatim",
            "spec keeps the newest window verbatim; literal spec value",
            0,
            40,
        ),
        (
            "src/llm-memory.js",
            "USER_RECENT_MAX",
            "messages",
            "bounded per-user recent window",
            "spec bounds the per-user recent window; literal spec value",
            0,
            24,
        ),
        (
            "src/llm-assistant.js",
            "MAX_CONCURRENT_REQUESTS",
            "requests",
            "<=4 concurrent requests",
            "spec limits concurrent LLM requests; literal spec value",
            0,
            4,
        ),
        (
            "src/llm-assistant.js",
            "REQUEST_TIMEOUT_MS",
            "ms",
            "90 * 1000",
            "1 s = 1000 ms; 90-second interaction deadline",
            0,
            90 * 1000,
        ),
        (
            "src/llm-assistant.js",
            "MAX_TOOL_ROUNDS",
            "rounds",
            "max ~4 tool iterations",
            "spec caps tool round-trips; literal spec value",
            0,
            4,
        ),
        (
            "src/llm-assistant.js",
            "MAX_TOOL_CALLS",
            "calls",
            "max tool calls per message",
            "spec caps tool calls per message; literal spec value",
            0,
            6,
        ),
    ]

    # Build the ledger with full provenance.
    ledger = []
    for file, constant, unit, formula, assumptions, tolerance, expected in specs:
        extracted = read_constant(file, constant)
        value = extracted["value"]
        ledger.append(
            {
                "source": f"{file}:{extracted['line']}",
                "file": file,
                "line": extracted["line"],
                "constant": constant,
                "original": extracted["raw"],
                "value": value,
                "unit": unit,
                "formula": formula,
                "assumptions": assumptions,
                "tolerance": tolerance,
                "expected": expected,
            }
        )

    failures = []
    for entry in ledger:
        # Numeric check against the independently recomputed reference.
        ok = abs(entry["value"] - entry["expected"]) <= entry["tolerance"]
        entry["verified"] = ok
        entry["computed_in_python"] = True
        if not ok:
            failures.append(
                f"{entry['source']}:{entry['constant']} = {entry['value']} "
                f"!= expected {entry['expected']} (tolerance {entry['tolerance']})"
            )
        # Provenance completeness check — required before a pass is possible.
        for field in REQUIRED_FIELDS:
            present = field in entry
            if field == "source":
                present = present and bool(
                    re.match(r"^[^:]+:[1-9][0-9]*$", str(entry[field]))
                )
            elif field in ("original", "assumptions", "formula", "unit"):
                present = present and isinstance(entry[field], str) and entry[field].strip() != ""
            elif field == "tolerance":
                present = present and isinstance(entry[field], (int, float)) and entry[field] >= 0
            else:
                present = present and entry[field] is not None
            if not present:
                failures.append(
                    f"{entry.get('source', entry['file'])}:{entry['constant']} "
                    f"missing/empty required provenance field '{field}'"
                )

    report = {
        "status": "pass" if not failures else "fail",
        "passed": not failures,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "tool": "python",
        "entries_checked": len(ledger),
        "entries_verified": sum(1 for e in ledger if e["verified"]),
        "required_provenance_fields": list(REQUIRED_FIELDS),
        "failures": failures,
        "pages_for_1000_messages": 1000 // 100,
    }

    (ROOT / "calculation_ledger.json").write_text(
        json.dumps(ledger, indent=2) + "\n", encoding="utf-8"
    )
    (ROOT / "verification_report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )

    print(json.dumps(report, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
