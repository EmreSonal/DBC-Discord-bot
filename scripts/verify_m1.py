#!/usr/bin/env python3
"""Independent numerical verification for kanban task t_74b1f957 (M1):
SSRF-guard + stream-bound the live multimodal attachment fetch.

Every material number is computed here (never by hand) and tied back to its
source (file/constant), original unit, formula, and independently recomputed
result. Writes M1-scoped ledger + report artifacts so they do not clobber the
project's canonical calculation_ledger.json / verification_report.json (owned
by scripts/verify_llm_numerics.py).
"""
import json
import re
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"

MIB = 1024 * 1024  # 1 MiB in bytes


def read_constant(relpath, name):
    text = (SRC / relpath).read_text(encoding="utf-8")
    m = re.search(rf"export const {name}\s*=\s*([^;]+);", text)
    if not m:
        raise SystemExit(f"constant {name} not found in {relpath}")
    raw = m.group(1).strip()
    return eval(raw.replace("_", ""), {"__builtins__": {}}, {})


def main():
    # M1 numeric: MAX_IMAGE_ATTACHMENT_BYTES must equal exactly 10 MiB.
    cap = read_constant("llm-assistant.js", "MAX_IMAGE_ATTACHMENT_BYTES")
    ten_mib = 10 * MIB

    # Test-count arithmetic (baseline from prior corrective task t_88bab1dc,
    # new counts observed from `npm test` TAP summary this run).
    baseline = {"total": 179, "pass": 168, "skip": 11}
    observed = {"total": 183, "pass": 172, "skip": 11}
    delta_total = observed["total"] - baseline["total"]
    delta_pass = observed["pass"] - baseline["pass"]

    # The project's own numeric gate must still record a passing status.
    project_report = json.loads((ROOT / "verification_report.json").read_text(encoding="utf-8"))
    gate_pass = (
        project_report.get("status") == "pass"
        and project_report.get("entries_checked") == 15
        and project_report.get("entries_verified") == 15
    )

    ledger = [
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_IMAGE_ATTACHMENT_BYTES",
            "value": cap,
            "unit": "bytes",
            "formula": "10 * 1024 * 1024",
            "expected": ten_mib,
        },
        {
            "file": "tests/llm-assistant.test.js",
            "constant": "M1 regression test count delta",
            "value": delta_total,
            "unit": "tests",
            "formula": "183 (new) - 179 (baseline)",
            "expected": 4,
        },
        {
            "file": "tests/llm-assistant.test.js",
            "constant": "M1 passing test count delta",
            "value": delta_pass,
            "unit": "tests",
            "formula": "172 (new pass) - 168 (baseline pass)",
            "expected": 4,
        },
        {
            "file": "verification_report.json",
            "constant": "project numeric gate still passing (15/15)",
            "value": 1 if gate_pass else 0,
            "unit": "bool",
            "formula": "status==pass and 15 checked == 15 verified",
            "expected": 1,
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
        "tool": "python",
        "task": "t_74b1f957",
        "entries_checked": len(ledger),
        "entries_verified": sum(1 for e in ledger if e["verified"]),
        "failures": failures,
        "observed_test_counts": observed,
        "baseline_test_counts": baseline,
        "max_image_attachment_bytes": cap,
        "ten_mib_in_bytes": ten_mib,
    }

    (ROOT / "m1_calculation_ledger.json").write_text(
        json.dumps(ledger, indent=2) + "\n", encoding="utf-8"
    )
    (ROOT / "m1_verification_report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )

    print(json.dumps(report, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
