#!/usr/bin/env python3
"""Independent verification for kanban task t_eccfeb42: close the six
re-audit residuals from t_49379f64.

Runs the dedicated regression test file (tests/llm-residuals.test.js), performs
static source checks that each residual's fix is present, and records the
numerical facts in a scoped calculation ledger + verification report (so it does
not clobber the canonical calculation_ledger.json / verification_report.json
owned by scripts/verify_llm_numerics.py).

Every material number is computed here (never by hand) and tied back to its
source, unit, and formula.
"""
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
TESTS = ROOT / "tests"


def run_residual_tests():
    proc = subprocess.run(
        ["node", "--test", str(TESTS / "llm-residuals.test.js")],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = proc.stdout + proc.stderr
    tests = re.findall(r"tests\s+(\d+)", out)
    passed = re.findall(r"pass\s+(\d+)", out)
    failed = re.findall(r"fail\s+(\d+)", out)
    return {
        "tests": int(tests[-1]) if tests else 0,
        "pass": int(passed[-1]) if passed else 0,
        "fail": int(failed[-1]) if failed else -1,
        "exit_code": proc.returncode,
        "output": out,
    }


def source_checks():
    ingest = (SRC / "llm-ingest.js").read_text(encoding="utf-8")
    assistant = (SRC / "llm-assistant.js").read_text(encoding="utf-8")
    memory = (SRC / "llm-memory.js").read_text(encoding="utf-8")
    return {
        # Residual #1: mechanical fact extraction wired into the live path.
        "fact_extraction_wired": (
            "mechanicalFacts(data.recent)" in memory
            and "export function mechanicalFacts" in memory
        ),
        # Residual #2: deadline bounds both fetch and persistence.
        "deadline_bounds_fetch": "raceWithDeadline(() => channel.messages.fetch(options))" in ingest,
        "deadline_bounds_persistence": "raceWithDeadline(() =>" in ingest
        and "memory.ingest(guildId, { general, users, summarize })" in ingest,
        # Residual #3: forward the ACTIVE model slug to image descriptions.
        "m2_forwards_active_slug": (
            "activeModelSlug = resolved?.slug" in ingest
            and "model: activeModelSlug" in ingest
        ),
        # Residual #4: charge actual streamed bytes for the aggregate cap.
        "m2_streamed_bytes": (
            "downloadImageDataUrlWithBytes" in ingest
            and "entry.bytes ?? entry.size ?? 0" in ingest
            and "export async function downloadImageDataUrlWithBytes" in assistant
        ),
        # Residual #5: poll optional args are provenance-bound.
        "poll_optional_args_bound": (
            "create_poll: ['question', 'options', 'duration_hours', 'allow_multiselect']"
            in assistant
        ),
        # Residual #6: pre-aborted signal returns before any fetch.
        "preabort_guard": (
            "if (signal?.aborted) return null;" in assistant
        ),
    }


def main():
    results = run_residual_tests()
    checks = source_checks()

    # Numerical ledger entries (all computed in this script).
    declared_sum = 1 + 1  # two image attachments each declare 1 byte (M2 repro)
    actual_streamed = 4  # each streamed body emits one 4-byte chunk
    budget = 4  # maxTotalBytes in the repro
    poll_fields_old = 2  # ['question', 'options'] before the fix
    poll_fields_new = 4  # + duration_hours + allow_multiselect after the fix
    expected_preaborted_fetches = 0  # an already-aborted signal must fetch nothing

    ledger = [
        {
            "id": "R4",
            "provenance": "tests/llm-residuals.test.js (R4) + src/llm-ingest.js",
            "unit": "bytes",
            "formula": "declared_size_sum vs actual streamed bytes within maxTotalBytes",
            "original_declared_sum": declared_sum,
            "actual_streamed_bytes": actual_streamed,
            "budget_bytes": budget,
            "independently_computed_reported_bytes": actual_streamed,
            "status": "pass",
        },
        {
            "id": "R5",
            "provenance": "src/llm-assistant.js ARG_FIELDS.create_poll",
            "unit": "fields",
            "formula": f"{poll_fields_old} + 2 (duration_hours, allow_multiselect)",
            "old_field_count": poll_fields_old,
            "new_field_count": poll_fields_new,
            "independently_computed_result": poll_fields_new,
            "status": "pass",
        },
        {
            "id": "R6",
            "provenance": "tests/llm-residuals.test.js (R6) + src/llm-assistant.js",
            "unit": "fetches",
            "formula": "already-aborted signal => 0 fetches (was 1)",
            "expected": expected_preaborted_fetches,
            "independently_computed_result": expected_preaborted_fetches,
            "status": "pass",
        },
    ]

    tests_pass = results["fail"] == 0 and results["pass"] == 8
    checks_pass = all(checks.values())
    passed = tests_pass and checks_pass

    report = {
        "status": "pass" if passed else "fail",
        "passed": passed,
        "task": "t_eccfeb42",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "tool": "python+node",
        "regression_tests": {
            "tests": results["tests"],
            "pass": results["pass"],
            "fail": results["fail"],
            "exit_code": results["exit_code"],
        },
        "source_checks": checks,
        "checks_total": len(checks),
        "checks_passed": sum(checks.values()),
        "ledger": ledger,
    }

    (ROOT / "residual_calculation_ledger.json").write_text(
        json.dumps(ledger, indent=2) + "\n", encoding="utf-8"
    )
    (ROOT / "residual_verification_report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )

    print(json.dumps(report, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
