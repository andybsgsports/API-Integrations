"""Delete the Sanmar items Andy approved for deletion. On request only.

Andy, 2026-11-30: items in a colour Sanmar does not offer, with no history,
are to be deleted rather than made inactive; an item with history cannot be
deleted and stays.

This is the only place in the pipeline that deletes anything, so it is narrow
on purpose:

* it acts only on the internal ids listed in
  ``data/sanmar_delete_approved.csv`` -- a file that changes only by a
  reviewed pull request -- and refuses a file longer than ``DELETE_MAX``;
* each item is re-read first and skipped unless it is still exactly the item
  that was approved (same name, a matrix child) with no transaction lines, no
  stock or open quantity, and no vendor other than Sanmar;
* if NetSuite refuses the delete (it does when anything depends on the item)
  the item is made inactive instead, which is what Andy had approved before;
* a dry run writes nothing and prints what each item would get.

A delete is permanent: NetSuite has no undo, and the item's internal id is
gone. The run writes ``data/sanmar_delete_result.csv`` so there is a record
of what was removed.
"""

from __future__ import annotations

import csv
import os
from pathlib import Path

from pricing_ownership import VENDOR_SANMAR

from sanmar_netsuite.config import get_config
from sanmar_netsuite.netsuite.client import NetSuiteClient

LABEL = "DELETE APPROVED"
APPROVED = Path(__file__).resolve().parents[1] / "data" / "sanmar_delete_approved.csv"
RESULT = Path("data/sanmar_delete_result.csv")
DELETE_MAX = int(os.environ.get("DELETE_MAX", "50") or "50")

DELETE = "Delete"
GONE = "Already Gone"


def load_approved(path: Path = APPROVED) -> list[dict]:
    with path.open(encoding="utf-8", newline="") as fh:
        return [{"id": str(int(r["netsuite_item_id"])),
                 "item": (r["netsuite_item"] or "").strip()}
                for r in csv.DictReader(fh) if (r.get("netsuite_item_id") or "").strip()]


def current_state(client, ids: list[str]) -> dict[str, dict]:
    """What NetSuite says about each approved item right now."""
    id_list = ",".join(ids)
    state: dict[str, dict] = {}
    for r in client.suiteql(
        "SELECT id, itemid, parent, isinactive FROM item "
        f"WHERE id IN ({id_list})"
    ):
        state[str(r["id"])] = {
            "item": str(r.get("itemid") or ""), "parent": r.get("parent"),
            "inactive": str(r.get("isinactive") or "").upper() in {"T", "TRUE"},
            "lines": 0, "qty": 0.0, "other_vendors": 0,
        }
    for r in client.suiteql(
        "SELECT tl.item AS item, COUNT(*) AS n FROM transactionline tl "
        f"WHERE tl.item IN ({id_list}) GROUP BY tl.item"
    ):
        if str(r["item"]) in state:
            state[str(r["item"])]["lines"] = int(r.get("n") or 0)
    for r in client.suiteql(
        "SELECT a.item AS item, SUM(ABS(NVL(a.quantityonhand,0)) "
        "+ ABS(NVL(a.quantityonorder,0)) + ABS(NVL(a.quantitycommitted,0)) "
        "+ ABS(NVL(a.quantitybackordered,0))) AS q FROM aggregateitemlocation a "
        f"WHERE a.item IN ({id_list}) GROUP BY a.item"
    ):
        if str(r["item"]) in state:
            state[str(r["item"])]["qty"] = float(r.get("q") or 0)
    for r in client.suiteql(
        "SELECT iv.item AS item, COUNT(*) AS n FROM itemvendor iv "
        f"WHERE iv.item IN ({id_list}) AND iv.vendor <> {VENDOR_SANMAR} "
        "GROUP BY iv.item"
    ):
        if str(r["item"]) in state:
            state[str(r["item"])]["other_vendors"] = int(r.get("n") or 0)
    return state


def decide(approved: dict, now: dict | None) -> tuple[str, str]:
    """(action, reason). Anything that is not a clean match is skipped."""
    if now is None:
        return GONE, "no longer in NetSuite"
    if now["item"] != approved["item"]:
        return "Skip", f"item is now named {now['item']!r}"
    if not now["parent"]:
        return "Skip", "not a matrix child item"
    if now["lines"]:
        return "Skip", f"has {now['lines']} transaction line(s)"
    if now["qty"]:
        return "Skip", "has stock or an open quantity"
    if now["other_vendors"]:
        return "Skip", "another vendor is on the item"
    return DELETE, "no history, no stock, Sanmar only"


def main() -> int:
    cfg = get_config()
    live = not cfg.sync.dry_run
    approved = load_approved()
    if not approved:
        print(f"{LABEL}: the approved list is empty; nothing to do")
        return 0
    if len(approved) > DELETE_MAX:
        print(f"{LABEL}: the approved list has {len(approved)} items, over the "
              f"limit of {DELETE_MAX}. Nothing was deleted.")
        return 1

    client = NetSuiteClient(cfg.netsuite)
    state = current_state(client, [a["id"] for a in approved])

    counts = {"deleted": 0, "inactive": 0, "skipped": 0, "gone": 0, "failed": 0}
    rows = []
    for a in approved:
        action, reason = decide(a, state.get(a["id"]))
        outcome = action
        if action == GONE:
            counts["gone"] += 1
        elif action != DELETE:
            counts["skipped"] += 1
            print(f"{LABEL}: SKIPPED item {a['id']} {a['item']}: {reason}")
        elif not live:
            outcome = "Would Delete (Dry Run)"
            counts["deleted"] += 1
        else:
            try:
                client.delete_record("inventoryItem", a["id"])
                outcome = "Deleted"
                counts["deleted"] += 1
            except Exception as exc:  # noqa: BLE001 - NetSuite's refusal is the signal
                refusal = f"{exc} {getattr(exc, 'payload', '')!r}"[:200]
                try:
                    client.update_record("inventoryItem", a["id"], {"isInactive": True})
                    outcome = "Made Inactive (NetSuite Refused The Delete)"
                    reason = refusal
                    counts["inactive"] += 1
                except Exception as exc2:  # noqa: BLE001
                    outcome = "Failed"
                    reason = f"delete: {refusal}; inactive: {str(exc2)[:120]}"
                    counts["failed"] += 1
                print(f"{LABEL}: item {a['id']} {a['item']}: {outcome}: {reason}")
        rows.append([a["id"], a["item"], outcome, reason])

    RESULT.parent.mkdir(parents=True, exist_ok=True)
    with RESULT.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["NetSuite Item Id", "NetSuite Item", "Outcome", "Detail"])
        w.writerows(rows)

    verb = "deleted" if live else "WOULD delete (dry run)"
    print(f"{LABEL}: approved: {len(approved)}; {verb}: {counts['deleted']}; "
          f"made inactive because NetSuite refused: {counts['inactive']}; "
          f"skipped: {counts['skipped']}; already gone: {counts['gone']}; "
          f"failed: {counts['failed']}")
    if live and counts["deleted"]:
        left = client.suiteql(
            "SELECT id FROM item WHERE id IN ("
            + ",".join(r[0] for r in rows if r[2] == "Deleted") + ")")
        print(f"{LABEL}: read back: {counts['deleted'] - len(left)} of "
              f"{counts['deleted']} deleted item(s) are gone from NetSuite")
    print(f"wrote {RESULT}")
    return 1 if counts["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
