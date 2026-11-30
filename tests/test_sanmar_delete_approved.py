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


class _Refused(Exception):
    def __init__(self, status, message, payload=None):
        super().__init__(f"NetSuite {status}: {message}")
        self.status = status
        self.payload = payload


def test_permission_refusal_is_told_apart_from_a_dependency_refusal():
    assert sd.is_permission_refusal(_Refused(403, "Forbidden", "Permission violation"))
    assert sd.is_permission_refusal(_Refused(401, "Unauthorized"))
    assert sd.is_permission_refusal(
        _Refused(400, "Bad Request", {"o:errorCode": "INSUFFICIENT_PERMISSION"}))
    assert not sd.is_permission_refusal(
        _Refused(400, "Bad Request", "This record cannot be deleted because it has "
                                     "dependent records."))


class _Client:
    """Stands in for NetSuite: two clean approved items, deletes refused."""

    def __init__(self, exc):
        self.exc = exc
        self.deletes = []
        self.updates = []

    def suiteql(self, sql):
        if sql.startswith("SELECT id, itemid, parent"):
            return [{"id": 5, "itemid": "A-Red-Large", "parent": 9, "isinactive": "F"},
                    {"id": 6, "itemid": "A-Red-Small", "parent": 9, "isinactive": "F"}]
        return []

    def delete_record(self, record_type, internal_id):
        self.deletes.append(internal_id)
        raise self.exc

    def update_record(self, record_type, internal_id, body, **kw):
        self.updates.append((internal_id, body))


def _run(monkeypatch, tmp_path, exc):
    from types import SimpleNamespace
    client = _Client(exc)
    monkeypatch.setattr(sd, "get_config", lambda: SimpleNamespace(
        sync=SimpleNamespace(dry_run=False), netsuite=None))
    monkeypatch.setattr(sd, "NetSuiteClient", lambda cfg: client)
    monkeypatch.setattr(sd, "load_approved", lambda: [
        {"id": "5", "item": "A-Red-Large"}, {"id": "6", "item": "A-Red-Small"}])
    monkeypatch.setattr(sd, "RESULT", tmp_path / "result.csv")
    return sd.main(), client, (tmp_path / "result.csv").read_text(encoding="utf-8")


def test_no_permission_stops_the_run_and_makes_nothing_inactive(monkeypatch, tmp_path, capsys):
    rc, client, result = _run(monkeypatch, tmp_path,
                              _Refused(403, "Forbidden", "Permission violation"))
    assert rc == 1
    assert client.deletes == ["5"]          # stopped after the first refusal
    assert client.updates == []             # nothing made inactive
    assert sd.NO_PERMISSION in result and sd.NOT_TRIED in result
    assert "STOPPED" in capsys.readouterr().out


def test_dependency_refusal_still_falls_back_to_inactive(monkeypatch, tmp_path):
    rc, client, result = _run(monkeypatch, tmp_path, _Refused(
        400, "Bad Request", "This record cannot be deleted because it has dependent records."))
    assert rc == 0
    assert client.deletes == ["5", "6"]
    assert client.updates == [("5", {"isInactive": True}), ("6", {"isInactive": True})]
    assert "Made Inactive" in result
