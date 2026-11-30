"""The one script that deletes: only approved ids, only when nothing depends on them."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import sanmar_delete_approved as sd  # noqa: E402
import vendor_pipeline as vp  # noqa: E402

APPROVED = {"id": "5", "item": "ST350-Hot Coral-Large"}


def _now(**over):
    base = {"item": "ST350-Hot Coral-Large", "parent": "9", "inactive": False,
            "lines": 0, "qty": 0.0, "other_vendors": 0}
    base.update(over)
    return base


def test_clean_item_is_deleted():
    assert sd.decide(APPROVED, _now())[0] == sd.DELETE


def test_anything_else_is_skipped():
    assert sd.decide(APPROVED, None)[0] == sd.GONE
    assert sd.decide(APPROVED, _now(item="ST350-Gold-Large"))[0] == "Skip"
    assert sd.decide(APPROVED, _now(parent=None))[0] == "Skip"
    assert sd.decide(APPROVED, _now(lines=1))[0] == "Skip"
    assert sd.decide(APPROVED, _now(qty=2.0))[0] == "Skip"
    assert sd.decide(APPROVED, _now(other_vendors=1))[0] == "Skip"


def test_approved_file_is_small_and_well_formed():
    rows = sd.load_approved()
    assert 0 < len(rows) <= sd.DELETE_MAX
    assert len({r["id"] for r in rows}) == len(rows)
    assert all(r["id"].isdigit() and r["item"] for r in rows)


def test_runs_only_on_request():
    assert "delete-approved" not in vp.PHASES
    assert vp.PIPELINES["sanmar"]["delete-approved"] == [
        "scripts/sanmar_delete_approved.py"]


def test_no_other_script_deletes_records():
    hits = [p.name for p in (ROOT / "scripts").glob("*.py")
            if "delete_record(" in p.read_text(encoding="utf-8")]
    assert hits == ["sanmar_delete_approved.py"]
