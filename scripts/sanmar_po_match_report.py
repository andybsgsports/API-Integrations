"""Sanmar purchase order match report: which Sanmar colour did we actually buy?

READ-ONLY. For the existing NetSuite items whose BSG colour does not match a
feed colour for their style (for example PC450 "Cardinal"), this asks Sanmar
what shipped on the purchase orders those items were bought on, and reports
the Sanmar colour each NetSuite colour turned out to be (Andy, 2026-11-23 and
2026-11-28).

How a pair is found. A NetSuite purchase order records BSG's item, not
Sanmar's colour. Sanmar's invoice for the same purchase order number lists the
part id of every line, and that part id is the feed's unique key. So, for one
purchase order and one style:

* the NetSuite side is the unmatched BSG colours of that style on the order;
* the Sanmar side is the invoiced part ids of that style that no NetSuite
  item is linked to yet.

When exactly one unmatched BSG colour faces exactly one unlinked Sanmar colour,
that order is evidence for the pair. When an order carries more than one of
either, the sizes can still settle it: a Sanmar colour fits a BSG colour only
if every size invoiced in it is a size that BSG colour was ordered in, and the
pair counts only when it is the single fit in both directions. A pair is
"Clean" only when every order
that gives evidence gives the same answer. Nothing is linked here: the output
is a sheet for Andy, and clean rows can then be added to the confirmed
pairings file the link step already reads.

It has no write call in it: NetSuite is read by SuiteQL only, and only
Sanmar's invoice read operation is called.

Env knobs: ``PO_MATCH_MAX_POS`` (most purchase orders to look up, default
600), ``PO_MATCH_PER_COLOR`` (most recent orders per style and colour, default
4), ``RECONCILE_STYLE_LIMIT`` (0 = all styles).
"""

from __future__ import annotations

import csv
import os
import re
import time
from collections import Counter
from pathlib import Path
from xml.sax.saxutils import escape

import requests
import sanmar_link_report as lr
from pricing_ownership import VENDOR_SANMAR
from sanmar_ws_probe import WS_BASE, _call, _creds, _tag

from sanmar_netsuite.config import get_config
from sanmar_netsuite.netsuite.adopt import OptionMaps, color_key, match_existing
from sanmar_netsuite.netsuite.client import NetSuiteClient
from sanmar_netsuite.sanmar import constants as C
from sanmar_netsuite.sanmar.parsers import parse_styles
from sanmar_netsuite.sanmar.sftp_client import SanMarSftp
from sanmar_netsuite.transform.sizes import normalize_size

LABEL = "PO MATCH REPORT"
INVOICE_PATH = "/promostandards/InvoiceServiceBindingV1_0_0"
INVOICE_NS = "http://www.promostandards.org/WSDL/Invoice/1.0.0/"
ID_CHUNK = 200
PAUSE_SECONDS = 0.25

CLEAN = "Clean"
CONFLICT = "Orders Disagree"
NO_EVIDENCE = "Orders Found, No Single Answer"
NO_INVOICE = "Orders Found, Sanmar Returned No Invoice"
NO_PO = "No Sanmar Purchase Order"


def unmatched_color_items(a: dict, vendor_items: set[str] | None) -> list:
    """Active items whose colour is the reason they did not match."""
    out = []
    for item, reason in a["unclaimed_rows"]:
        if item.inactive or not reason.startswith("colour"):
            continue
        if vendor_items is not None and item.ns_id not in vendor_items:
            continue
        out.append(item)
    return out


def purchase_orders(client, item_ids: list[str]) -> dict[str, list[tuple[int, str]]]:
    """item id -> [(transaction id, PO number)] for Sanmar purchase orders."""
    out: dict[str, list[tuple[int, str]]] = {}
    for i in range(0, len(item_ids), ID_CHUNK):
        chunk = ",".join(str(int(x)) for x in item_ids[i:i + ID_CHUNK])
        for r in client.suiteql(
            "SELECT DISTINCT tl.item AS item, t.id AS tid, t.tranid AS tranid "
            "FROM transactionline tl JOIN transaction t ON t.id = tl.transaction "
            f"WHERE t.type = 'PurchOrd' AND t.entity = {VENDOR_SANMAR} "
            f"AND tl.item IN ({chunk})"
        ):
            if r.get("tranid"):
                out.setdefault(str(r["item"]), []).append(
                    (int(r["tid"]), str(r["tranid"])))
    return out


def choose_orders(items: list, pos: dict[str, list[tuple[int, str]]],
                  color_name: dict[str, str], per_color: int,
                  max_pos: int) -> list[str]:
    """The newest few orders per style and colour, newest first overall."""
    by_pair: dict[tuple[str, str], set[tuple[int, str]]] = {}
    for item in items:
        key = (item.style, color_name.get(item.color_id, item.color_id))
        by_pair.setdefault(key, set()).update(pos.get(item.ns_id, []))
    picked: set[tuple[int, str]] = set()
    for orders in by_pair.values():
        picked.update(sorted(orders, reverse=True)[:per_color])
    return [tranid for _tid, tranid in sorted(picked, reverse=True)[:max_pos]]


def invoice_part_ids(xml: str) -> set[str]:
    """Every part id on the invoice lines of one getInvoices response."""
    return {p.strip() for p in _tag(xml, "partId") if p.strip()}


def fetch_invoice(po: str, pid: str, pw: str) -> tuple[set[str], str]:
    """(part ids, note) for one purchase order number. Read operation only."""
    shared = f"{INVOICE_NS}SharedObjects/"
    body = f"""<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:ns="{INVOICE_NS}" xmlns:shar="{shared}">
 <soapenv:Header/>
 <soapenv:Body>
  <ns:GetInvoicesRequest>
   <shar:wsVersion>1.0.0</shar:wsVersion>
   <shar:id>{escape(pid)}</shar:id>
   <shar:password>{escape(pw)}</shar:password>
   <shar:queryType>1</shar:queryType>
   <shar:referenceNumber>{escape(po)}</shar:referenceNumber>
  </ns:GetInvoicesRequest>
 </soapenv:Body>
</soapenv:Envelope>"""
    try:
        status, text = _call(f"{WS_BASE}{INVOICE_PATH}", "getInvoices", body)
    except requests.RequestException as exc:
        return set(), f"request failed: {str(exc)[:80]}"
    if status != 200:
        return set(), f"HTTP {status}"
    parts = invoice_part_ids(text)
    if not parts:
        note = (_tag(text, "description") or ["no invoice lines"])[0]
        return set(), re.sub(r"\s+", " ", note)[:80]
    return parts, ""


def by_size(ns_sizes: dict[str, set[str]],
            feed_sizes: dict[str, list[set[str]]]) -> dict[str, str]:
    """BSG colour -> Sanmar colour where the sizes on one order settle it.

    A Sanmar colour fits a BSG colour when every size invoiced in it is a size
    the BSG colour was ordered in. A pair counts only when it is the single
    fit in both directions, so two colours ordered in the same sizes are left
    unanswered.
    """
    fits: dict[str, list[str]] = {
        ns: [feed for feed, parts in feed_sizes.items()
             if parts and all(part & sizes for part in parts)]
        for ns, sizes in ns_sizes.items()
    }
    out = {}
    for ns, feeds in fits.items():
        if len(feeds) != 1:
            continue
        if sum(1 for other in fits.values() if feeds[0] in other) == 1:
            out[ns] = feeds[0]
    return out


def pair(items: list, pos: dict[str, list[tuple[int, str]]],
         invoices: dict[str, set[str]], feed_unlinked: dict[str, tuple],
         color_name: dict[str, str], size_ids=None) -> list[dict]:
    """One row per style and unmatched BSG colour, with what the orders show.

    ``feed_unlinked`` maps a feed unique key that no NetSuite item is linked
    to -> (style, Sanmar colour[, feed size]). ``size_ids`` turns a feed size
    into the BSG size ids it can sit under; with it, an order carrying more
    than one unmatched colour of a style can still be settled by size.
    """
    def name_of(item) -> str:
        return color_name.get(item.color_id, item.color_id)

    # purchase order -> style -> unmatched BSG colours on it -> their sizes
    on_order: dict[str, dict[str, dict[str, set[str]]]] = {}
    for item in items:
        for _tid, tranid in pos.get(item.ns_id, []):
            on_order.setdefault(tranid, {}).setdefault(
                item.style, {}).setdefault(name_of(item), set()).add(item.size_id)

    evidence: dict[tuple[str, str], Counter] = {}
    orders_for: dict[tuple[str, str], set[str]] = {}
    answered: dict[tuple[str, str], set[str]] = {}
    sized: set[tuple[str, str]] = set()
    for tranid, styles in on_order.items():
        for style, ns_colors in styles.items():
            for ns_color in ns_colors:
                orders_for.setdefault((style, ns_color), set()).add(tranid)
            if tranid not in invoices:
                continue
            for ns_color in ns_colors:
                answered.setdefault((style, ns_color), set()).add(tranid)
            feed_sizes: dict[str, list[set[str]]] = {}
            for k in invoices[tranid]:
                entry = feed_unlinked.get(k)
                if not entry or entry[0] != style:
                    continue
                sizes = (set(size_ids(entry[2]))
                         if size_ids and len(entry) > 2 else set())
                feed_sizes.setdefault(entry[1], []).append(sizes)
            if len(ns_colors) == 1 and len(feed_sizes) == 1:
                evidence.setdefault((style, next(iter(ns_colors))),
                                    Counter())[next(iter(feed_sizes))] += 1
            elif size_ids and ns_colors and feed_sizes:
                for ns_color, feed_color in by_size(ns_colors, feed_sizes).items():
                    evidence.setdefault((style, ns_color), Counter())[feed_color] += 1
                    sized.add((style, ns_color))

    counts = Counter((item.style, name_of(item)) for item in items)
    rows = []
    for (style, ns_color), n in sorted(counts.items()):
        key = (style, ns_color)
        votes = evidence.get(key, Counter())
        orders = sorted(orders_for.get(key, set()))
        if not orders:
            status, pick = NO_PO, ""
        elif len(votes) == 1:
            status, pick = CLEAN, next(iter(votes))
        elif len(votes) > 1:
            status, pick = CONFLICT, ""
        elif answered.get(key):
            status, pick = NO_EVIDENCE, ""
        else:
            status, pick = NO_INVOICE, ""
        rows.append({
            "style": style, "ns_color": ns_color, "items": n,
            "sanmar_color": pick, "status": status,
            "orders": orders,
            "evidence": "; ".join(f"{c} ({k} order{'s' if k != 1 else ''})"
                                  for c, k in votes.most_common()),
            "method": ("" if status != CLEAN else
                       "Settled By Size" if key in sized else "One Color Each Side"),
        })
    return rows


STYLE_MISSING = "Style Is Not In The Sanmar Feed"
SIZE_PROBLEM = "Color Is In The Feed Under The Same Name; The Size Does Not Line Up"
COLOR_PROBLEM = "Color Name Is Not In The Feed For This Style"


def diagnose(items: list, feed: dict[str, dict[str, tuple[str, list[str]]]],
             color_name: dict[str, str], size_name: dict[str, str]) -> list[dict]:
    """Why each unmatched item really is unmatched.

    "Colour not matched" in the link report only means no item of that colour
    matched in its style. That is also what happens when the colour is fine
    and every size fails to line up (long and tall styles, production
    2026-11-30: SP24LONG Black was Sanmar's Black). This tells the two apart.

    ``feed`` is style -> colour key -> (Sanmar colour name, feed sizes).
    """
    out = []
    for item in items:
        ns_color = color_name.get(item.color_id, item.color_id)
        colors = feed.get(item.style)
        if colors is None:
            why, same, sizes = STYLE_MISSING, "", []
        elif color_key(ns_color) in colors:
            same, sizes = colors[color_key(ns_color)]
            why = SIZE_PROBLEM
        else:
            why, same, sizes = COLOR_PROBLEM, "", []
        out.append({
            "style": item.style, "ns_id": item.ns_id, "itemid": item.itemid,
            "ns_color": ns_color,
            "ns_size": size_name.get(item.size_id, item.size_id),
            "diagnosis": why, "feed_color": same, "feed_sizes": sizes,
            "feed_colors": sorted(c for c, _s in colors.values()) if colors else [],
        })
    return out


def feed_index(styles: list) -> dict[str, dict[str, tuple[str, list[str]]]]:
    out: dict[str, dict[str, tuple[str, list[str]]]] = {}
    for style in styles:
        colors = out.setdefault(style.style, {})
        for sku in style.skus:
            name, sizes = colors.setdefault(color_key(sku.color_name),
                                            (sku.color_name, []))
            size = normalize_size(sku.size)
            if size not in sizes:
                sizes.append(size)
    return out


def write_diagnosis(rows: list[dict], out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    p = out_dir / "sanmar_link_po_match_diagnosis.csv"
    with p.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["Style", "NetSuite Item Id", "NetSuite Item", "BSG Color",
                    "BSG Size", "Why It Is Unmatched", "Sanmar Color With The Same Name",
                    "Sanmar Sizes For That Color", "Sanmar Colors For The Style"])
        for r in rows:
            w.writerow([r["style"], r["ns_id"], r["itemid"], r["ns_color"],
                        r["ns_size"], r["diagnosis"], r["feed_color"],
                        "; ".join(r["feed_sizes"]), "; ".join(r["feed_colors"][:60])])
    return p


def write_csvs(rows: list[dict], items: list, pos: dict, color_name: dict,
               out_dir: Path) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    p = out_dir / "sanmar_link_po_match_pairs.csv"
    with p.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["Style", "NetSuite Color (Unmatched)", "Items",
                    "Sanmar Color On The Invoices", "Status", "How",
                    "What The Orders Showed", "Sanmar Purchase Orders"])
        for r in rows:
            w.writerow([r["style"], r["ns_color"], r["items"], r["sanmar_color"],
                        r["status"], r.get("method", ""), r["evidence"],
                        "; ".join(r["orders"][:12])])
    paths.append(p)

    status_of = {(r["style"], r["ns_color"]): r["status"] for r in rows}
    p = out_dir / "sanmar_link_po_match_items.csv"
    with p.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["Style", "NetSuite Item Id", "NetSuite Item", "BSG Color",
                    "Sanmar Purchase Orders For This Item", "Color Status"])
        for item in items:
            name = color_name.get(item.color_id, item.color_id)
            w.writerow([item.style, item.ns_id, item.itemid, name,
                        "; ".join(t for _i, t in sorted(pos.get(item.ns_id, []),
                                                        reverse=True)[:8]),
                        status_of.get((item.style, name), "")])
    paths.append(p)
    return paths


def main() -> int:
    cfg = get_config()
    limit = int(os.environ.get("RECONCILE_STYLE_LIMIT", "0") or "0")
    max_pos = int(os.environ.get("PO_MATCH_MAX_POS", "600") or "600")
    per_color = int(os.environ.get("PO_MATCH_PER_COLOR", "4") or "4")

    custno, user, pw, which = _creds()
    if not (custno and user and pw):
        print(f"{LABEL}: no Sanmar web service login available; nothing was run")
        return 1
    print(f"Sanmar web service login: {which}")

    catalog = Path(cfg.sftp.download_dir) / C.FILE_SDL_N
    if not catalog.exists():
        catalog = SanMarSftp(cfg.sftp).download(C.FILE_SDL_N)
    styles = parse_styles(catalog)

    client = NetSuiteClient(cfg.netsuite)
    report = match_existing(client, styles, style_limit=limit)
    options = OptionMaps(client)
    vendor_items = lr.sanmar_vendor_items(client)
    a = lr.analyse(report, options, vendor_items)
    color_name = a["color_name"]

    items = unmatched_color_items(a, vendor_items)
    feed_unlinked = {r.unique_key: (r.style, r.color_name, r.size)
                     for r in report.unmatched}
    print(f"{LABEL}: active Sanmar items with an unmatched color: {len(items):,}")

    pos = purchase_orders(client, [i.ns_id for i in items])
    with_po = sum(1 for i in items if pos.get(i.ns_id))
    print(f"{LABEL}: of those, on at least one Sanmar purchase order: {with_po:,}")

    orders = choose_orders(items, pos, color_name, per_color, max_pos)
    print(f"{LABEL}: purchase orders to look up at Sanmar: {len(orders):,} "
          f"(newest {per_color} per style and color, limit {max_pos})")

    invoices: dict[str, set[str]] = {}
    misses: Counter[str] = Counter()
    for po in orders:
        parts, note = fetch_invoice(po, user, pw)
        if parts:
            invoices[po] = parts
        else:
            misses[note] += 1
        time.sleep(PAUSE_SECONDS)
    print(f"{LABEL}: invoices returned: {len(invoices):,} of {len(orders):,}")
    for note, n in misses.most_common(5):
        print(f"{LABEL}:   no invoice ({n:,}): {note}")

    rows = pair(items, pos, invoices, feed_unlinked, color_name,
                size_ids=options.size_candidates)
    by_status = Counter(r["status"] for r in rows)
    items_by_status: Counter[str] = Counter()
    for r in rows:
        items_by_status[r["status"]] += r["items"]
    print(f"{LABEL}: style and color pairs checked: {len(rows):,}")
    for status in (CLEAN, CONFLICT, NO_EVIDENCE, NO_INVOICE, NO_PO):
        print(f"{LABEL}:   {status}: {by_status[status]:,} pairs, "
              f"{items_by_status[status]:,} items")
    by_sizes = [r for r in rows if r.get("method") == "Settled By Size"]
    print(f"{LABEL}:   of the Clean pairs, settled by size: {len(by_sizes):,} pairs, "
          f"{sum(r['items'] for r in by_sizes):,} items")
    for r in [r for r in rows if r["status"] == CLEAN][:20]:
        print(f"{LABEL}:   {r['style']} {r['ns_color']} = {r['sanmar_color']} "
              f"({r['evidence']})")

    for path in write_csvs(rows, items, pos, color_name, Path("data")):
        print(f"wrote {path}")

    why_rows = diagnose(items, feed_index(styles), color_name, a["size_name"])
    why = Counter(r["diagnosis"] for r in why_rows)
    print(f"{LABEL}: why the {len(why_rows):,} items are unmatched:")
    for reason in (COLOR_PROBLEM, SIZE_PROBLEM, STYLE_MISSING):
        print(f"{LABEL}:   {reason}: {why[reason]:,}")
    print(f"wrote {write_diagnosis(why_rows, Path('data'))}")
    print(f"{LABEL}: read-only, nothing was written to NetSuite or Sanmar")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
