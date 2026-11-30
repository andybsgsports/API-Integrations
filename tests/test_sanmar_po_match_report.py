"""The Sanmar purchase order match report: read-only, and only clean when the orders agree."""

from __future__ import annotations

import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import sanmar_po_match_report as pm  # noqa: E402
import vendor_pipeline as vp  # noqa: E402

from sanmar_netsuite.netsuite.adopt import NsChild  # noqa: E402

NAMES = {"7": "Cardinal", "8": "Gold", "9": "Mgrn"}
FEED = {
    "K1": ("PC450", "Cardinal Red"), "K2": ("PC450", "Team Cardinal"),
    "K3": ("ST350", "Gold"), "K4": ("PC450", "Military Green"),
}


def _item(ns_id, style, color_id, size_id="1"):
    return NsChild(ns_id=ns_id, style=style, itemid=f"{style}-{ns_id}",
                   color_id=color_id, size_id=size_id)


SIZED = {"K1": ("PC450", "Cardinal Red", "Small"), "K1L": ("PC450", "Cardinal Red", "Large"),
         "K4": ("PC450", "Military Green", "2XL")}
SIZE_IDS = {"Small": ["10"], "Large": ["11"], "2XL": ["12"]}


def _size_ids(name):
    return SIZE_IDS.get(name, [])


def test_two_colors_on_one_order_are_settled_by_size():
    items = [_item("1", "PC450", "7", "10"), _item("2", "PC450", "7", "11"),
             _item("3", "PC450", "9", "12")]
    pos = {i.ns_id: [(10, "PO-A")] for i in items}
    rows = pm.pair(items, pos, {"PO-A": {"K1", "K1L", "K4"}}, SIZED, NAMES,
                   size_ids=_size_ids)
    card, mgrn = _row(rows, "PC450", "Cardinal"), _row(rows, "PC450", "Mgrn")
    assert (card["status"], card["sanmar_color"], card["method"]) == (
        pm.CLEAN, "Cardinal Red", "Settled By Size")
    assert (mgrn["status"], mgrn["sanmar_color"]) == (pm.CLEAN, "Military Green")


def test_same_sizes_in_both_colors_stay_unanswered():
    items = [_item("1", "PC450", "7", "10"), _item("2", "PC450", "9", "10")]
    pos = {i.ns_id: [(10, "PO-A")] for i in items}
    feed = {"A": ("PC450", "Cardinal Red", "Small"), "B": ("PC450", "Military Green", "Small")}
    rows = pm.pair(items, pos, {"PO-A": {"A", "B"}}, feed, NAMES, size_ids=_size_ids)
    assert {r["status"] for r in rows} == {pm.NO_EVIDENCE}


def test_a_size_the_color_was_not_ordered_in_is_not_a_fit():
    assert pm.by_size({"Cardinal": {"10"}}, {"Cardinal Red": [{"11"}]}) == {}
    assert pm.by_size({"Cardinal": {"10"}}, {"Cardinal Red": [set()]}) == {}


def _row(rows, style, color):
    return next(r for r in rows if (r["style"], r["ns_color"]) == (style, color))


def test_one_color_each_side_is_clean():
    items = [_item("1", "PC450", "7"), _item("2", "PC450", "7")]
    pos = {"1": [(10, "SE-PO1989")], "2": [(10, "SE-PO1989")]}
    rows = pm.pair(items, pos, {"SE-PO1989": {"K1", "K3", "ZZ"}}, FEED, NAMES)
    row = _row(rows, "PC450", "Cardinal")
    assert (row["status"], row["sanmar_color"], row["items"]) == (pm.CLEAN, "Cardinal Red", 2)


def test_orders_that_disagree_are_not_clean():
    items = [_item("1", "PC450", "7")]
    pos = {"1": [(10, "PO-A"), (11, "PO-B")]}
    rows = pm.pair(items, pos, {"PO-A": {"K1"}, "PO-B": {"K2"}}, FEED, NAMES)
    row = _row(rows, "PC450", "Cardinal")
    assert row["status"] == pm.CONFLICT and row["sanmar_color"] == ""


def test_two_unmatched_colors_on_one_order_give_no_answer():
    items = [_item("1", "PC450", "7"), _item("2", "PC450", "9")]
    pos = {"1": [(10, "PO-A")], "2": [(10, "PO-A")]}
    rows = pm.pair(items, pos, {"PO-A": {"K1", "K4"}}, FEED, NAMES)
    assert {r["status"] for r in rows} == {pm.NO_EVIDENCE}


def test_two_sanmar_colors_on_the_invoice_give_no_answer():
    items = [_item("1", "PC450", "7")]
    rows = pm.pair(items, {"1": [(10, "PO-A")]}, {"PO-A": {"K1", "K2"}}, FEED, NAMES)
    assert rows[0]["status"] == pm.NO_EVIDENCE


def test_no_order_and_no_invoice_are_told_apart():
    items = [_item("1", "PC450", "7"), _item("2", "ST350", "8")]
    rows = pm.pair(items, {"2": [(10, "PO-A")]}, {}, FEED, NAMES)
    assert _row(rows, "PC450", "Cardinal")["status"] == pm.NO_PO
    assert _row(rows, "ST350", "Gold")["status"] == pm.NO_INVOICE


def test_newest_orders_are_chosen_per_color_and_capped():
    items = [_item("1", "PC450", "7")]
    pos = {"1": [(1, "OLD"), (5, "NEW"), (3, "MID")]}
    assert pm.choose_orders(items, pos, NAMES, per_color=2, max_pos=10) == ["NEW", "MID"]
    assert pm.choose_orders(items, pos, NAMES, per_color=3, max_pos=1) == ["NEW"]


def test_part_ids_are_read_from_the_invoice():
    xml = ("<ns2:InvoiceLineItem><ns2:productId>PC450</ns2:productId>"
           "<ns2:partId>1083742</ns2:partId></ns2:InvoiceLineItem>"
           "<ns2:InvoiceLineItem><ns2:partId> 1083743 </ns2:partId></ns2:InvoiceLineItem>")
    assert pm.invoice_part_ids(xml) == {"1083742", "1083743"}


def test_only_active_color_mismatches_with_a_sanmar_vendor_line():
    keep = _item("1", "PC450", "7")
    gone = NsChild(ns_id="2", style="PC450", itemid="x", color_id="7", size_id="1",
                   inactive=True)
    other = _item("3", "PC450", "7")
    a = {"unclaimed_rows": [
        (keep, "colour not matched to a feed colour for this style"),
        (gone, "inactive in NetSuite"),
        (other, "colour not matched to a feed colour for this style"),
        (_item("4", "PC450", "7"), "size not matched to a feed size for this style"),
    ]}
    assert pm.unmatched_color_items(a, {"1", "2", "4"}) == [keep]


def test_script_has_no_netsuite_write_call():
    tree = ast.parse((ROOT / "scripts" / "sanmar_po_match_report.py").read_text())
    called = {n.func.attr for n in ast.walk(tree)
              if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)}
    assert not called & {"post", "patch", "put", "delete", "upsert", "restlet",
                         "update_record", "create_record"}


def test_po_match_runs_only_on_request():
    assert "po-match" not in vp.PHASES
    assert "po-match" in vp.ON_REQUEST_PHASES
    assert vp.PIPELINES["sanmar"]["po-match"] == ["scripts/sanmar_po_match_report.py"]


def test_diagnosis_tells_a_size_problem_from_a_color_problem():
    feed = {"SP24LONG": {"black": ("Black", ["Large Long", "X-Large Long"])},
            "PC450": {"cardinal red": ("Cardinal Red", ["Small"])}}
    items = [_item("1", "SP24LONG", "20", "10"), _item("2", "PC450", "7", "10"),
             _item("3", "GONE", "7", "10")]
    names = {"20": "Black", "7": "Cardinal"}
    rows = {r["ns_id"]: r for r in pm.diagnose(items, feed, names, {"10": "Large"})}
    assert rows["1"]["diagnosis"] == pm.SIZE_PROBLEM
    assert rows["1"]["feed_sizes"] == ["Large Long", "X-Large Long"]
    assert rows["1"]["ns_size"] == "Large"
    assert rows["2"]["diagnosis"] == pm.COLOR_PROBLEM
    assert rows["2"]["feed_colors"] == ["Cardinal Red"]
    assert rows["3"]["diagnosis"] == pm.STYLE_MISSING
