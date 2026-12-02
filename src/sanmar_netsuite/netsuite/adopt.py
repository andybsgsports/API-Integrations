"""Match SanMar feed SKUs to already-existing NetSuite items ("adoption").

Badger's catalog was migrated from a previous system: items carry
NetSuite-internal numeric external ids (not this integration's ``SANMAR-<key>``
convention), no UPC yet, and names of the form ``STYLE-COLOR-SIZE`` using
abbreviated colors. The stable link Andy identified is the **Vendor Name/Code**
(``vendorname``), which holds the SanMar style on both parents and children.

This module matches each feed SKU to its existing NetSuite item so a one-time
back-fill can stamp the UPC and ``SANMAR-<unique_key>`` external id onto it.

Matching, per style (items found via ``vendorname``):

1. **Option ids** (primary) — each child item points at the matrix color/size
   custom lists by internal id. The feed color is resolved to list-value ids by
   the list's *Name*, its *Abbreviation*, or an initial-pairs heuristic
   (``California Blue`` → ``cabl``), and the size by the spelled-out size name.
2. **Name parse** (fallback) — ``STYLE-COLOR-SIZE`` item names matched with the
   SanMar mainframe (abbreviated) color first, then the full color name.

The report also measures the direction that matters for the back-fill: how many
of the *existing* NetSuite child items were claimed by some feed SKU.

Everything here is read-only; it produces a report + mapping the caller acts on.
"""

from __future__ import annotations

import csv
import re
import weakref
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from ..models import StyleRecord
from ..transform.sizes import normalize_size
from .repository import _sql_escape

# BSG's matrix option lists and the item fields that reference them.
COLOR_LIST = "customlist_bsg_matrix_color"
SIZE_LIST = "customlist_bsg_matrix_size"
COLOR_FIELD = "custitem_bsg_color"
SIZE_FIELD = "custitem_bsg_size"

# Spelled sizes the migrated catalog uses as the trailing token in item names.
# Longest-first so "2X-Large" wins over "Large" when stripping the suffix.
_KNOWN_SIZES = (
    "5X-Large", "4X-Large", "3X-Large", "2X-Large", "X-Large", "X-Small",
    "5XL", "4XL", "3XL", "2XL",
    "One Size", "Small", "Medium", "Large", "XS", "XL",
)


def split_color_size(itemid: str, style: str) -> tuple[str, str] | None:
    """Parse ``STYLE-COLOR-SIZE`` into ``(color, size)``; None if it doesn't fit.

    The parent item (``itemid == style``) and any oddly-named row return None.
    """
    prefix = f"{style}-"
    # Letter case of the style is ignored: staff type "Lpc54Ls-Navy-Small".
    if not itemid.upper().startswith(prefix.upper()):
        return None
    rest = itemid[len(prefix):]
    for size in sorted(_KNOWN_SIZES, key=len, reverse=True):
        if rest.endswith(f"-{size}") and len(rest) > len(size) + 1:
            return rest[: -(len(size) + 1)], size
    return None


def rename_is_safe(current: str, new: str, feed_colors: set[str]) -> bool:
    """Only rename a list value whose current name is clearly an abbreviation.

    The color list is shared across every vendor and renames cascade to every
    item using the value, so refuse when the current name:

    * already equals the SanMar name up to case/whitespace (nothing to fix);
    * is itself a real SanMar color (``Black`` -> ``Black/ Black`` would
      mislabel every plain-black item — that match came from the mainframe
      name, not an abbreviation);
    * contains a space (multi-word names are real colors, often another
      vendor's, that the initials heuristic collides with: ``Team Grey`` vs
      ``Teal Green``, ``Royal Cardinal`` vs ``Royal Caribe``).
    """
    cur = current.strip()
    if not cur or not new.strip():
        return False
    if cur.replace(" ", "").casefold() == new.replace(" ", "").casefold():
        return False
    if cur.casefold() in feed_colors:
        return False
    if " " in cur:
        return False
    return True


def color_key(name: str) -> str:
    """Colour name reduced to what identifies it: case and spacing ignored.

    SanMar writes two-part colours with a space after the slash
    (``Black/ White``); the BSG list mostly has none (``Black/White``).
    Production link report, 2026-11-20: every unmatched slash colour was this.
    """
    return re.sub(r"\s*/\s*", "/", " ".join(name.split())).casefold()


#: Colour pairings a person has confirmed, one row per style: the NetSuite
#: colour on the existing items and the SanMar colour they really are.
PAIRINGS_FILE = Path(__file__).resolve().parents[3] / "data" / (
    "sanmar_confirmed_color_pairings.csv")


def load_confirmed_pairings(path: Path | None = None) -> dict[tuple[str, str], str]:
    """``(style, sanmar colour key) -> NetSuite colour name`` from the file.

    Only ever applied inside the named style, so a pairing for one style can
    never change how another style matches."""
    path = path or PAIRINGS_FILE
    out: dict[tuple[str, str], str] = {}
    try:
        with path.open(encoding="utf-8", newline="") as fh:
            for row in csv.DictReader(fh):
                style = (row.get("style") or "").strip()
                ns = (row.get("netsuite_color") or "").strip()
                sm = (row.get("sanmar_color") or "").strip()
                if style and ns and sm:
                    out[(style.upper(), color_key(sm))] = ns
    except OSError:
        pass
    return out


#: Size names the BSG list carries under more than one spelling. A feed size
#: on the left may sit on an item under any name on the right.
SIZE_ALIASES: dict[str, tuple[str, ...]] = {
    "one size": ("osfa", "one size fits all", "os"),
}

_TALL = " tall"

#: Fit letters SanMar appends to a size on fit-only styles (Red Kap work
#: shirts): ``LR`` is Large Regular, ``LL`` is Large Long.
_FIT_LETTERS = ("R", "L")


def fit_plain_sizes(raw_sizes: list[str]) -> dict[str, str]:
    """Feed size -> plain size, for a style sold in one fit only.

    SanMar sells some styles with the fit built into every size code: SP14 is
    ``SR, MR, LR, XLR, 2XLR`` (Regular) and SP14LONG is ``ML, LL, XLL, 2XLL``
    (Long). BSG's items carry the plain size (``Small``, ``Large``), so nothing
    lines up (production, 2026-11-30: 114 valid SP14 / SP14LONG / SP24LONG
    items read as unmatched).

    Returns a map only when EVERY size in the style is an unknown code that
    becomes a known size once the same trailing fit letter is removed. A style
    with any ordinary size, or with two fits, returns nothing, so a regular
    and a long cut can never be confused.
    """
    out: dict[str, str] = {}
    letters = set()
    for raw in raw_sizes:
        code = (raw or "").strip().upper()
        if len(code) < 2 or code[-1] not in _FIT_LETTERS:
            return {}
        if normalize_size(code) != (raw or "").strip():
            return {}  # an ordinary size the vocabulary already knows
        plain = normalize_size(code[:-1])
        if plain == code[:-1]:
            return {}  # removing the letter does not leave a known size
        letters.add(code[-1])
        out[normalize_size(raw)] = plain
    return out if len(letters) == 1 else {}


def heuristic_abbrev(full_color: str) -> str:
    """BSG-style abbreviation guess: first two letters of each word, joined.

    ``California Blue`` → ``cabl``; ``Forest Green`` → ``fogr``. Lower-cased for
    case-insensitive lookup. Single words come back as-is truncated is NOT
    attempted (whole word is a better key).
    """
    words = [w for w in full_color.split() if w]
    if len(words) < 2:
        return full_color.strip().lower()
    return "".join(w[:2] for w in words).lower()


class OptionMaps:
    """Name/abbreviation → list-value-id lookups for the color and size lists."""

    def __init__(self, client) -> None:
        self.color_by_name: dict[str, list[str]] = {}
        self.color_by_abbrev: dict[str, list[str]] = {}
        self.color_by_key: dict[str, list[str]] = {}
        self.size_by_name: dict[str, list[str]] = {}
        self.color_info: dict[str, tuple[str, str]] = {}  # id -> (name, abbrev)
        self.available = False
        try:
            self._load(client)
            self.available = bool(self.color_by_name or self.color_by_abbrev)
        except Exception:  # noqa: BLE001 - lists unreadable -> name-parse only
            self.available = False

    def _load(self, client) -> None:
        try:
            rows = client.suiteql(f"SELECT id, name, abbreviation FROM {COLOR_LIST}")
        except Exception:  # noqa: BLE001 - abbreviation column may not project
            rows = client.suiteql(f"SELECT id, name FROM {COLOR_LIST}")
        for r in rows:
            vid = str(r["id"])
            raw_name = str(r.get("name") or "").strip()
            raw_abbrev = str(r.get("abbreviation") or "").strip()
            self.color_info[vid] = (raw_name, raw_abbrev)
            if raw_name:
                self.color_by_name.setdefault(raw_name.lower(), []).append(vid)
                self.color_by_key.setdefault(color_key(raw_name), []).append(vid)
            if raw_abbrev:
                self.color_by_abbrev.setdefault(raw_abbrev.lower(), []).append(vid)
        for r in client.suiteql(f"SELECT id, name FROM {SIZE_LIST}"):
            name = str(r.get("name") or "").strip().lower()
            if name:
                self.size_by_name.setdefault(name, []).append(str(r["id"]))

    def color_candidates(self, full_color: str, mainframe: str) -> list[tuple[str, str]]:
        """Ordered, deduped ``(list value id, method label)`` candidates."""
        full = full_color.strip().lower()
        mf = mainframe.strip().lower()
        out: list[tuple[str, str]] = []
        seen: set[str] = set()

        def add(ids: list[str] | None, method: str) -> None:
            for vid in ids or []:
                if vid not in seen:
                    seen.add(vid)
                    out.append((vid, method))

        add(self.color_by_name.get(full), "option:name")
        add(self.color_by_abbrev.get(mf), "option:abbrev")
        add(self.color_by_name.get(mf), "option:name")
        add(self.color_by_abbrev.get(full), "option:abbrev")
        # Same colour, different spacing ("Black/ White" vs "Black/White").
        add(self.color_by_key.get(color_key(full_color)), "option:name-spacing")
        heur = heuristic_abbrev(full_color)
        add(self.color_by_name.get(heur), "option:heur")
        add(self.color_by_abbrev.get(heur), "option:heur")
        return out

    def size_candidates(self, size_normalized: str) -> list[str]:
        name = size_normalized.strip().lower()
        out = list(self.size_by_name.get(name, []))
        for alias in SIZE_ALIASES.get(name, ()):
            out += [v for v in self.size_by_name.get(alias, []) if v not in out]
        return out

    def is_tall(self, size_id: str) -> bool:
        return any(size_id in ids for name, ids in self.size_by_name.items()
                   if name.endswith(_TALL))


@dataclass
class MatchRow:
    unique_key: str
    style: str
    color_name: str
    mainframe_color: str
    size: str
    gtin: str
    ns_id: str | None = None
    method: str = "unmatched"  # option:* | mainframe | fullcolor | unmatched


@dataclass
class NsChild:
    """One existing NetSuite child item under a style the feed carries."""

    ns_id: str
    style: str
    itemid: str
    color_id: str = ""
    size_id: str = ""
    upc: str = ""
    inactive: bool = False


@dataclass
class ReconcileReport:
    rows: list[MatchRow] = field(default_factory=list)
    dup_parents: dict[str, list[str]] = field(default_factory=dict)
    missing_styles: list[str] = field(default_factory=list)  # style has no NS items
    ns_children_total: int = 0  # existing NS child items across checked styles
    ns_children_claimed: int = 0  # ...of which some feed SKU matched
    # color list value id -> (current display name, SanMar full color name):
    # values matched via abbreviation/heuristic whose Name should become the
    # full color (renaming a list value cascades to every item using it).
    color_renames: dict[str, tuple[str, str]] = field(default_factory=dict)
    # Existing NetSuite child items no feed SKU matched (the link report says
    # why: which colour and size they carry).
    unclaimed: list[NsChild] = field(default_factory=list)
    # Every existing child a feed SKU did match, keyed by item id.
    claimed_items: dict[str, NsChild] = field(default_factory=dict)
    # Feed SKUs whose colour and size fit more than one NetSuite item:
    # unique_key -> every candidate item id. The first one is the match.
    ambiguous: dict[str, list[str]] = field(default_factory=dict)

    @property
    def matched(self) -> list[MatchRow]:
        return [r for r in self.rows if r.ns_id]

    @property
    def unmatched(self) -> list[MatchRow]:
        return [r for r in self.rows if not r.ns_id]

    def summary(self) -> str:
        total = len(self.rows)
        m = len(self.matched)
        by_method: dict[str, int] = {}
        for r in self.matched:
            by_method[r.method] = by_method.get(r.method, 0) + 1
        pct = (100.0 * m / total) if total else 0.0
        cov = (
            100.0 * self.ns_children_claimed / self.ns_children_total
            if self.ns_children_total
            else 0.0
        )
        lines = [
            f"reconcile: {m}/{total} feed SKUs matched ({pct:.1f}%)",
            *(f"  {meth}: {n}" for meth, n in sorted(by_method.items())),
            f"  unmatched feed SKUs: {len(self.unmatched)}",
            "",
            f"EXISTING NetSuite child items claimed: "
            f"{self.ns_children_claimed}/{self.ns_children_total} ({cov:.1f}%)"
            "   <- the back-fill coverage metric",
            f"  styles with no NS items: {len(self.missing_styles)}",
            f"  styles with duplicate parents: {len(self.dup_parents)}",
            f"  color list values to rename to full names: {len(self.color_renames)}",
        ]
        return "\n".join(lines)


# One read per client (so per run), kept off the client object itself.
_VENDOR_NAME_VARIANTS: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()


def vendor_name_variants(client) -> dict[str, list[str]]:
    """Vendor Name / Code values that are not all capitals, by their capitals.

    The feed's style is in capitals ("LPC54LS"); staff sometimes type it as
    "Lpc54Ls". An exact match on ``vendorname`` then never finds the item, so
    it is neither matched nor listed as unmatched (production, 2026-12-01:
    189 unlinked Sanmar items in 73 styles). One read per run finds every
    such spelling, so each style's lookup can ask for them by name and stay
    an exact, indexed match. Unreadable -> no variants, the old behaviour.
    """
    try:
        cached = _VENDOR_NAME_VARIANTS.get(client)
    except TypeError:  # a client that cannot be weakly referenced
        cached = None
    if cached is not None:
        return cached
    out: dict[str, list[str]] = {}
    try:
        for r in client.suiteql(
            "SELECT DISTINCT vendorname FROM item WHERE vendorname IS NOT NULL "
            "AND vendorname <> UPPER(vendorname)"
        ):
            name = str(r.get("vendorname") or "")
            if name.strip():
                out.setdefault(name.strip().upper(), []).append(name)
    except Exception as exc:  # noqa: BLE001 - report the gap, keep exact matching
        print(f"NOTE: could not read mixed-case Vendor Name / Code values "
              f"({str(exc)[:120]}); items typed in mixed case are not matched")
    try:
        _VENDOR_NAME_VARIANTS[client] = out
    except TypeError:
        pass
    return out


def _style_where(client, style: str) -> str:
    """WHERE clause for a style's items: the style, plus other-case spellings."""
    names = [style]
    for other in vendor_name_variants(client).get(style.strip().upper(), []):
        if other not in names:
            names.append(other)
    if len(names) == 1:
        return f"vendorname = '{_sql_escape(style)}'"
    return "vendorname IN (" + ", ".join(f"'{_sql_escape(n)}'" for n in names) + ")"


def _fetch_style_items(client, style: str) -> list[dict]:
    """All items whose vendorname is the style in any letter case, with option
    ids if readable."""
    where = _style_where(client, style)
    try:
        return client.suiteql(
            f"SELECT id, itemid, {COLOR_FIELD} AS color, {SIZE_FIELD} AS size, "
            f"upccode, isinactive, parent FROM item WHERE {where}"
        )
    except Exception:  # noqa: BLE001 - extra columns unreadable -> core only
        pass
    try:
        return client.suiteql(
            f"SELECT id, itemid, {COLOR_FIELD} AS color, {SIZE_FIELD} AS size "
            f"FROM item WHERE {where}"
        )
    except Exception:  # noqa: BLE001 - option fields unreadable -> names only
        return client.suiteql(
            f"SELECT id, itemid FROM item WHERE {where}"
        )


def match_existing(
    client, styles: Iterable[StyleRecord], *, style_limit: int = 0,
    pairings: dict[tuple[str, str], str] | None = None,
) -> ReconcileReport:
    """Match every SKU to an existing NetSuite item (option ids, then names)."""
    report = ReconcileReport()
    style_list = list(styles)
    if style_limit:
        style_list = style_list[:style_limit]

    options = OptionMaps(client)
    pairings = load_confirmed_pairings() if pairings is None else pairings

    # Every full color SanMar uses, for the rename guard: a list value whose
    # current name is one of these is a real color, not an abbreviation.
    feed_colors = {
        sku.color_name.strip().casefold()
        for style in style_list
        for sku in style.skus
        if sku.color_name and sku.color_name.strip()
    }

    for style in style_list:
        rows = _fetch_style_items(client, style.style)

        name_index: dict[tuple[str, str], list[str]] = {}
        opt_index: dict[tuple[str, str], list[str]] = {}
        children: set[str] = set()
        others: list[str] = []
        detail: dict[str, NsChild] = {}
        for r in rows:
            rid = str(r["id"])
            itemid = str(r.get("itemid", ""))
            color_id = str(r.get("color") or "")
            size_id = str(r.get("size") or "")
            detail[rid] = NsChild(
                ns_id=rid, style=style.style, itemid=itemid,
                color_id=color_id, size_id=size_id,
                upc=str(r.get("upccode") or "").strip(),
                inactive=str(r.get("isinactive") or "").upper() in {"T", "TRUE"},
            )
            parsed = split_color_size(itemid, style.style)
            if itemid.strip().upper() == style.style.strip().upper() and not r.get("parent"):
                # The style's own parent item. It can carry a colour and a
                # size too, and must never be the item a feed SKU links to.
                others.append(rid)
                continue
            if color_id and size_id:
                opt_index.setdefault((color_id, size_id), []).append(rid)
                children.add(rid)
            if parsed is not None:
                color, size = parsed
                name_index.setdefault(
                    (color.strip().lower(), size.strip().lower()), []
                ).append(rid)
                children.add(rid)
            elif not (color_id and size_id):
                others.append(rid)

        if not rows:
            report.missing_styles.append(style.style)
        if len(others) > 1:
            report.dup_parents[style.style] = others
        report.ns_children_total += len(children)

        # Tall-only style: every feed size is a Tall, so an item carrying the
        # plain size can only be the Tall. An item that does carry the Tall
        # size is tried first, so it always wins over a plain-sized one
        # (production, 2026-11-30: PC90HT has both kinds; the plain-sized
        # colours were left unmatched while the rule required no Tall item).
        tall_style = bool(style.skus) and all(
            normalize_size(k.size).lower().endswith(_TALL) for k in style.skus
        )
        # Fit-only style (Red Kap Regular / Long): see fit_plain_sizes.
        fit_plain = fit_plain_sizes([k.size for k in style.skus])

        claimed: set[str] = set()
        for sku in style.skus:
            size_n = normalize_size(sku.size)
            row = MatchRow(
                unique_key=sku.unique_key,
                style=style.style,
                color_name=sku.color_name,
                mainframe_color=sku.mainframe_color,
                size=size_n,
                gtin=sku.gtin,
            )
            # 1) option-id match (robust to naming differences)
            if options.available and opt_index:
                size_ids = options.size_candidates(size_n)
                via_tall = False
                if tall_style and size_n.lower().endswith(_TALL):
                    # A tall-only style whose items carry the plain size
                    # (TST350 "Large" is SanMar's "LT"). Safe only because
                    # nothing in the style is a regular cut.
                    plain = size_n[: -len(_TALL)]
                    extra = [v for v in options.size_candidates(plain)
                             if v not in size_ids]
                    via_tall = bool(extra)
                    size_ids = size_ids + extra
                via_fit = False
                if size_n in fit_plain:
                    extra = [v for v in options.size_candidates(fit_plain[size_n])
                             if v not in size_ids]
                    via_fit = bool(extra)
                    size_ids = size_ids + extra
                confirmed_ns = pairings.get(
                    (style.style.upper(), color_key(sku.color_name)))
                confirmed = [
                    (vid, "option:confirmed")
                    for vid in options.color_by_name.get(
                        (confirmed_ns or "").lower(), [])
                ]
                for color_id, method in confirmed + options.color_candidates(
                    sku.color_name, sku.mainframe_color
                ):
                    hit = None
                    for size_id in size_ids:
                        hit = opt_index.get((color_id, size_id))
                        if hit:
                            break
                    if hit:
                        row.ns_id = hit[0]
                        row.method = method
                        if via_tall and size_id in extra:
                            row.method = "option:tall-style"
                        if via_fit and size_id in extra:
                            row.method = "option:fit-style"
                        if len(hit) > 1:
                            report.ambiguous[sku.unique_key] = list(hit)
                        # Matched via abbreviation/heuristic => the list value's
                        # Name isn't the full color yet; propose the rename.
                        cur_name, _ = options.color_info.get(color_id, ("", ""))
                        if (
                            method != "option:confirmed"
                            and cur_name.strip().lower()
                            != sku.color_name.strip().lower()
                            and rename_is_safe(
                                cur_name, sku.color_name, feed_colors
                            )
                        ):
                            report.color_renames[color_id] = (
                                cur_name,
                                sku.color_name.strip(),
                            )
                        break
            # 2) fallback: parse the item name
            if row.ns_id is None:
                for color, method in (
                    (sku.mainframe_color, "mainframe"),
                    (sku.color_name, "fullcolor"),
                ):
                    ids = name_index.get((color.strip().lower(), size_n.strip().lower()))
                    if ids:
                        row.ns_id = ids[0]
                        row.method = method
                        if len(ids) > 1:
                            report.ambiguous[sku.unique_key] = list(ids)
                        break
            if row.ns_id:
                claimed.add(row.ns_id)
            report.rows.append(row)

        report.ns_children_claimed += len(claimed & children)
        for rid in sorted(children, key=lambda x: (len(x), x)):
            if rid in claimed:
                report.claimed_items[rid] = detail[rid]
            else:
                report.unclaimed.append(detail[rid])

    return report
