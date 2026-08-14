#!/usr/bin/env python3
"""Independent numerical verification for kanban task t_118c0821 (M2):
multimodal image-content ingestion during /llm-ingest.

Every material number is computed here (never by hand) and tied back to its
source (file/constant), original unit, formula, and independently recomputed
result. Writes M2-scoped ledger + report artifacts so they do not clobber the
project's canonical calculation_ledger.json / verification_report.json (owned
by scripts/verify_llm_numerics.py).
"""
import json
import os
import re
import shutil
import subprocess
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


def npm_bin():
    for candidate in ("npm", "npm.cmd"):
        path = shutil.which(candidate)
        if path:
            return [path]
    raise SystemExit("npm not found on PATH")


def run_npm_test():
    """Runs `npm test` and parses the TAP summary counts, computing totals."""
    proc = subprocess.run(
        npm_bin() + ["test"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = proc.stdout + proc.stderr

    def last(pattern):
        hits = re.findall(pattern, out)
        return int(hits[-1]) if hits else None

    tests = last(r"(?:tests)\s+(\d+)")
    passed = last(r"(?:pass)\s+(\d+)")
    failed = last(r"(?:fail)\s+(\d+)")
    skipped = last(r"(?:skipped)\s+(\d+)")
    if tests is None or passed is None or failed is None or skipped is None:
        raise SystemExit("could not parse npm test summary output")
    return {
        "total": tests,
        "pass": passed,
        "fail": failed,
        "skip": skipped,
        "exit_code": proc.returncode,
    }


def main():
    # M2 numeric constants (read from source, compared to independently
    # computed expected values).
    image_cap = read_constant("llm-ingest.js", "INGEST_MAX_IMAGE_DESCRIPTIONS")
    desc_cap = read_constant("llm-memory.js", "ATTACHMENT_DESCRIPTION_MAX_CHARS")
    image_bytes = read_constant("llm-assistant.js", "MAX_IMAGE_ATTACHMENT_BYTES")
    ingest_attachment_bytes = read_constant("llm-ingest.js", "INGEST_MAX_ATTACHMENT_BYTES")
    ten_mib = 10 * MIB

    # The baseline is the M1 task's final observed test count (t_74b1f957).
    m1_report_path = ROOT / "m1_verification_report.json"
    if m1_report_path.exists():
        m1_report = json.loads(m1_report_path.read_text(encoding="utf-8"))
        baseline = m1_report["observed_test_counts"]
    else:
        baseline = {"total": 183, "pass": 172, "skip": 11}

    observed = run_npm_test()
    delta_total = observed["total"] - baseline["total"]
    delta_pass = observed["pass"] - baseline["pass"]

    # The project's own numeric gate must still record a passing status (15/15).
    project_report = json.loads(
        (ROOT / "verification_report.json").read_text(encoding="utf-8")
    )
    gate_pass = (
        project_report.get("status") == "pass"
        and project_report.get("entries_checked") == 15
        and project_report.get("entries_verified") == 15
    )

    ledger = [
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_IMAGE_DESCRIPTIONS",
            "value": image_cap,
            "unit": "images/run",
            "formula": "per-run cap on images sent to the model",
            "expected": 50,
        },
        {
            "file": "src/llm-memory.js",
            "constant": "ATTACHMENT_DESCRIPTION_MAX_CHARS",
            "value": desc_cap,
            "unit": "chars",
            "formula": "hard cap on a persisted image description",
            "expected": 200,
        },
        {
            "file": "src/llm-assistant.js",
            "constant": "MAX_IMAGE_ATTACHMENT_BYTES (reused M1 bound)",
            "value": image_bytes,
            "unit": "bytes",
            "formula": "10 * 1024 * 1024",
            "expected": ten_mib,
        },
        {
            "file": "src/llm-ingest.js",
            "constant": "INGEST_MAX_ATTACHMENT_BYTES (image maxBytes default)",
            "value": ingest_attachment_bytes,
            "unit": "bytes",
            "formula": "10 * 1024 * 1024",
            "expected": ten_mib,
        },
        {
            "file": "tests/llm-ingest-images.test.js + tests/llm-residuals.test.js",
            "constant": "M2 + re-audit residuals regression test count delta",
            "value": delta_total,
            "unit": "tests",
            "formula": f"{observed['total']} (new) - {baseline['total']} (baseline)",
            "expected": 12,
        },
        {
            "file": "tests/llm-ingest-images.test.js + tests/llm-residuals.test.js",
            "constant": "M2 + re-audit residuals passing test count delta",
            "value": delta_pass,
            "unit": "tests",
            "formula": f"{observed['pass']} (new pass) - {baseline['pass']} (baseline pass)",
            "expected": 12,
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
        "task": "t_118c0821",
        "entries_checked": len(ledger),
        "entries_verified": sum(1 for e in ledger if e["verified"]),
        "failures": failures,
        "observed_test_counts": observed,
        "baseline_test_counts": baseline,
        "ingest_max_image_descriptions": image_cap,
        "attachment_description_max_chars": desc_cap,
        "max_image_attachment_bytes": image_bytes,
        "ten_mib_in_bytes": ten_mib,
    }

    (ROOT / "m2_calculation_ledger.json").write_text(
        json.dumps(ledger, indent=2) + "\n", encoding="utf-8"
    )
    (ROOT / "m2_verification_report.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )

    print(json.dumps(report, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
