from __future__ import annotations

import re

from sanmar_netsuite.models import SkuRecord, StyleRecord
from sanmar_netsuite.netsuite.adopt import (
    heuristic_abbrev,
    match_existing,
    rename_is_safe,
    split_color_size,
)


class FakeClient:
    """Routes the three query shapes the matcher issues.

    * color list  -> rows with id/name/abbreviation
    * size list   -> rows with id/name
    * per-style   -> item rows for `WHERE vendorname = '<style>'`
    """

    def __init__(self, colors=None, sizes=None, items_by_style=None) -> None:
        self.colors = colors or []
        self.sizes = sizes or []
        self.items_by_style = items_by_style or {}

    def suiteql(self, query: str, **_kw):
        if "customlist_bsg_matrix_color" in query:
            return self.colors
        if "customlist_bsg_matrix_size" in query:
            return self.sizes
        m = re.search(r"vendorname = '([^']*)'", query)
        return self.items_by_style.get(m.group(1) if m else "", [])


def _sku(style, color, mf_color, size, key, gtin="") -> SkuRecord:
    return SkuRecord(
        unique_key=key, inventory_key=key, size_index="1", style=style,
        color_name=color, mainframe_color=mf_color, size=size,
        description="d", gtin=gtin,
    )


def _style(style, *skus) -> StyleRecord:
    return StyleRecord(
        style=style, title="t", description="d", brand="b", category="c",
        product_status="Active", subcategory="", skus=list(skus),
    )


def test_split_color_size():
    assert split_color_size("2000-Crnslk-Large", "2000") == ("Crnslk", "Large")
    assert split_color_size("PC450-Ath Ro-2X-Large", "PC450") == ("Ath Ro", "2X-Large")
    assert split_color_size("2000", "2000") is None  # parent
    assert split_color_size("K420-Black-Small", "K420") == ("Black", "Small")


def test_heuristic_abbrev():
    assert heuristic_abbrev("California Blue") == "cabl"
    assert heuristic_abbrev("Forest Green") == "fogr"
    assert heuristic_abbrev("Ash") == "ash"  # single word: whole word


def test_option_match_by_heuristic_abbreviation():
    # NS item named 29M-Cabl-Small references color value 1016 ("Cabl") and
    # size value 21 ("Small"). Feed says California Blue / "California Blu".
    client = FakeClient(
        colors=[{"id": "1016", "name": "Cabl", "abbreviation": "Cabl"}],
        sizes=[{"id": "21", "name": "Small"}],
        items_by_style={"29M": [
            {"id": "9", "itemid": "29M", "color": "", "size": ""},  # parent
            {"id": "10", "itemid": "29M-Cabl-Small", "color": "1016", "size": "21"},
        ]},
    )
    styles = [_style("29M", _sku("29M", "California Blue", "California Blu", "S", "1",
                                 gtin="00012345678905"))]
    report = match_existing(client, styles)
    row = report.rows[0]
    assert row.ns_id == "10"
    assert row.method == "option:heur"
    # And the color list value is flagged for a full-name rename.
    assert report.color_renames["1016"] == ("Cabl", "California Blue")


def test_option_match_by_name_needs_no_rename():
    client = FakeClient(
        colors=[{"id": "7452", "name": "Classic Navy", "abbreviation": "Cn"}],
        sizes=[{"id": "22", "name": "Medium"}],
        items_by_style={"K420": [
            {"id": "30", "itemid": "K420-Cn-Medium", "color": "7452", "size": "22"},
        ]},
    )
    styles = [_style("K420", _sku("K420", "Classic Navy", "Cn", "M", "2"))]
    report = match_existing(client, styles)
    assert report.rows[0].ns_id == "30"
    assert report.rows[0].method == "option:name"
    assert report.color_renames == {}


def test_rename_is_safe_rules():
    feed = {"black", "black/ black", "carolina blue", "teal green"}
    # Clean abbreviation -> full name: allowed.
    assert rename_is_safe("Cabl", "Carolina Blue", feed)
    # Current name IS a real SanMar color: never rename it to another color.
    assert not rename_is_safe("Black", "Black/ Black", feed)
    # Multi-word current names are real colors (maybe another vendor's).
    assert not rename_is_safe("Team Grey", "Teal Green", feed)
    assert not rename_is_safe("Royal Cardinal", "Royal Caribe", feed)
    # Whitespace/case-only differences: nothing worth renaming.
    assert not rename_is_safe("Black/Red", "Black/ Red", feed)
    assert not rename_is_safe("", "Carolina Blue", feed)


def test_real_color_never_added_to_rename_plan():
    # "Black/ Black" matches the value named "Black" via the mainframe name;
    # the guard must keep "Black" out of the rename plan because plain Black
    # is itself a SanMar color elsewhere in the feed.
    client = FakeClient(
        colors=[{"id": "1", "name": "Black", "abbreviation": ""}],
        sizes=[{"id": "23", "name": "Large"}],
        items_by_style={"BG100": [
            {"id": "70", "itemid": "BG100-Black-Large", "color": "1", "size": "23"},
        ]},
    )
    styles = [
        _style("BG100", _sku("BG100", "Black/ Black", "Black", "L", "1")),
        _style("2000", _sku("2000", "Black", "Black", "L", "2")),
    ]
    report = match_existing(client, styles)
    assert report.rows[0].ns_id == "70"  # the item match itself still works
    assert report.color_renames == {}   # ...but no rename is proposed


def test_name_parse_fallback_when_option_fields_absent():
    # Items without option ids still match via STYLE-COLOR-SIZE name parsing.
    client = FakeClient(
        colors=[], sizes=[],
        items_by_style={"2000": [
            {"id": "500", "itemid": "2000-Crnslk-Large"},
        ]},
    )
    styles = [_style("2000", _sku("2000", "Cornsilk", "Crnslk", "L", "3"))]
    report = match_existing(client, styles)
    assert report.rows[0].ns_id == "500"
    assert report.rows[0].method == "mainframe"


def test_ns_side_coverage_counts_existing_children():
    client = FakeClient(
        colors=[{"id": "1", "name": "Ash", "abbreviation": "Ash"}],
        sizes=[{"id": "21", "name": "Small"}, {"id": "23", "name": "Large"}],
        items_by_style={"2000": [
            {"id": "90", "itemid": "2000", "color": "", "size": ""},        # parent
            {"id": "91", "itemid": "2000-Ash-Small", "color": "1", "size": "21"},
            {"id": "92", "itemid": "2000-Ash-Large", "color": "1", "size": "23"},
        ]},
    )
    # Feed only carries Ash/Small -> one of two existing children claimed.
    styles = [_style("2000", _sku("2000", "Ash", "Ash", "S", "4"))]
    report = match_existing(client, styles)
    assert report.ns_children_total == 2
    assert report.ns_children_claimed == 1
    assert "1/2" in report.summary()


def test_unmatched_missing_and_dup_parents():
    styles = [
        _style("2000",
               _sku("2000", "Ash", "Ash", "L", "a"),         # matches by name parse
               _sku("2000", "Neon", "Neon", "S", "b")),       # no such child
        _style("NOPE", _sku("NOPE", "Black", "Black", "L", "c")),  # style absent
    ]
    client = FakeClient(items_by_style={
        "2000": [
            {"id": "1", "itemid": "2000"},
            {"id": "2", "itemid": "2000"},                    # duplicate parent
            {"id": "3", "itemid": "2000-Ash-Large"},
        ],
    })
    report = match_existing(client, styles)
    assert len(report.matched) == 1
    assert len(report.unmatched) == 2
    assert report.dup_parents.get("2000") == ["1", "2"]
    assert "NOPE" in report.missing_styles


# --- production link report follow-ups (2026-11-20) ------------------------

_COLORS = [{"id": "1", "name": "Black/White", "abbreviation": ""},
           {"id": "2", "name": "Black", "abbreviation": ""}]
_SIZES = [{"id": "10", "name": "Large"}, {"id": "11", "name": "Osfa"},
          {"id": "12", "name": "Large Tall"}, {"id": "13", "name": "One Size"}]


def test_slash_spacing_matches():
    from sanmar_netsuite.netsuite.adopt import color_key
    assert color_key("Black/ White") == color_key("black / white") == "black/white"
    client = FakeClient(_COLORS, _SIZES, {"ST104": [
        {"id": "5", "itemid": "ST104-Black/White-Large", "color": "1", "size": "10"}]})
    report = match_existing(
        client, [_style("ST104", _sku("ST104", "Black/ White", "BlackWhite", "L", "k1"))])
    assert report.rows[0].ns_id == "5"
    assert report.rows[0].method == "option:name-spacing"
    assert report.color_renames == {}


def test_one_size_matches_osfa():
    client = FakeClient(_COLORS, _SIZES, {"CP80": [
        {"id": "6", "itemid": "CP80-Black-OSFA", "color": "2", "size": "11"}]})
    report = match_existing(
        client, [_style("CP80", _sku("CP80", "Black", "Black", "OSFA", "k1"))])
    assert report.rows[0].ns_id == "6"


def test_parent_item_is_never_the_match():
    client = FakeClient(_COLORS, _SIZES, {"J763": [
        {"id": "1", "itemid": "J763", "color": "2", "size": "10"},
        {"id": "2", "itemid": "J763-Black-Large", "color": "2", "size": "10"}]})
    report = match_existing(
        client, [_style("J763", _sku("J763", "Black", "Black", "L", "k1"))])
    assert report.rows[0].ns_id == "2"
    assert report.ambiguous == {}
    assert report.ns_children_total == 1
    assert report.unclaimed == []


def test_tall_only_style_matches_plain_size():
    items = {"TST350": [
        {"id": "7", "itemid": "TST350-Black-Large", "color": "2", "size": "10"}]}
    report = match_existing(
        FakeClient(_COLORS, _SIZES, items),
        [_style("TST350", _sku("TST350", "Black", "Black", "LT", "k1"))])
    assert report.rows[0].ns_id == "7"
    assert report.rows[0].method == "option:tall-style"


def test_tall_fallback_not_used_for_mixed_style():
    items = {"PC61": [
        {"id": "8", "itemid": "PC61-Black-Large", "color": "2", "size": "10"}]}
    report = match_existing(
        FakeClient(_COLORS, _SIZES, items),
        [_style("PC61", _sku("PC61", "Black", "Black", "L", "k1"),
                _sku("PC61", "Black", "Black", "LT", "k2"))])
    assert [r.ns_id for r in report.rows] == ["8", None]


def test_tall_only_style_matches_plain_size_beside_real_tall_items():
    # PC90HT in production: one colour sized "Large Tall", another plain "Large".
    colors = _COLORS + [{"id": "3", "name": "Navy", "abbreviation": ""}]
    items = {"PC90HT": [
        {"id": "20", "itemid": "PC90HT-Black-Large Tall", "color": "2", "size": "12"},
        {"id": "21", "itemid": "PC90HT-Navy-Large", "color": "3", "size": "10"}]}
    report = match_existing(
        FakeClient(colors, _SIZES, items),
        [_style("PC90HT", _sku("PC90HT", "Black", "Black", "LT", "k1"),
                _sku("PC90HT", "Navy", "Navy", "LT", "k2"))])
    assert [r.ns_id for r in report.rows] == ["20", "21"]
    assert report.rows[0].method != "option:tall-style"
    assert report.rows[1].method == "option:tall-style"


def test_real_tall_item_wins_over_a_plain_one_in_the_same_color():
    items = {"PC90HT": [
        {"id": "21", "itemid": "PC90HT-Black-Large", "color": "2", "size": "10"},
        {"id": "20", "itemid": "PC90HT-Black-Large Tall", "color": "2", "size": "12"}]}
    report = match_existing(
        FakeClient(_COLORS, _SIZES, items),
        [_style("PC90HT", _sku("PC90HT", "Black", "Black", "LT", "k1"))])
    assert report.rows[0].ns_id == "20"
    assert [i.ns_id for i in report.unclaimed] == ["21"]


# --- fit-only styles: Red Kap Regular / Long (production, 2026-11-30) --------

_FIT_SIZES = [{"id": "30", "name": "Small"}, {"id": "31", "name": "Medium"},
              {"id": "32", "name": "Large"}, {"id": "33", "name": "X-Large"},
              {"id": "34", "name": "2X-Large"}]


def test_fit_plain_sizes_only_for_a_single_fit_style():
    from sanmar_netsuite.netsuite.adopt import fit_plain_sizes
    assert fit_plain_sizes(["SR", "MR", "LR", "XLR", "2XLR"]) == {
        "SR": "Small", "MR": "Medium", "LR": "Large", "XLR": "X-Large",
        "2XLR": "2X-Large"}
    assert fit_plain_sizes(["ML", "LL", "XLL", "2XLL"]) == {
        "ML": "Medium", "LL": "Large", "XLL": "X-Large", "2XLL": "2X-Large"}
    assert fit_plain_sizes(["LR", "LL"]) == {}          # two fits in one style
    assert fit_plain_sizes(["S", "M", "L", "XL"]) == {}  # ordinary sizes
    assert fit_plain_sizes(["LR", "L"]) == {}            # mixed with ordinary
    assert fit_plain_sizes(["32", "34"]) == {}
    assert fit_plain_sizes([]) == {}


def test_regular_fit_style_matches_plain_sizes():
    items = {"SP14": [
        {"id": "40", "itemid": "SP14-Black-Small", "color": "2", "size": "30"},
        {"id": "41", "itemid": "SP14-Black-2X-Large", "color": "2", "size": "34"}]}
    report = match_existing(
        FakeClient(_COLORS, _FIT_SIZES, items),
        [_style("SP14", _sku("SP14", "Black", "Black", "SR", "k1"),
                _sku("SP14", "Black", "Black", "2XLR", "k2"),
                _sku("SP14", "Black", "Black", "LR", "k3"))])
    assert [r.ns_id for r in report.rows] == ["40", "41", None]
    assert [r.method for r in report.rows[:2]] == ["option:fit-style"] * 2
    assert report.unclaimed == []


def test_long_fit_style_matches_plain_sizes():
    items = {"SP14LONG": [
        {"id": "42", "itemid": "SP14LONG-Black-Large", "color": "2", "size": "32"}]}
    report = match_existing(
        FakeClient(_COLORS, _FIT_SIZES, items),
        [_style("SP14LONG", _sku("SP14LONG", "Black", "Black", "LL", "k1"))])
    assert report.rows[0].ns_id == "42"
    assert report.rows[0].method == "option:fit-style"


def test_fit_fallback_not_used_when_a_style_has_ordinary_sizes():
    items = {"X1": [
        {"id": "43", "itemid": "X1-Black-Large", "color": "2", "size": "32"}]}
    report = match_existing(
        FakeClient(_COLORS, _FIT_SIZES, items),
        [_style("X1", _sku("X1", "Black", "Black", "L", "k1"),
                _sku("X1", "Black", "Black", "LL", "k2"))])
    assert [r.ns_id for r in report.rows] == ["43", None]


# --- confirmed colour pairings (Andy, 2026-11-23) ---------------------------

_PAIR_COLORS = [{"id": "723", "name": "Cardinal", "abbreviation": ""},
                {"id": "6155", "name": "Cardinal Red", "abbreviation": ""}]


def test_confirmed_pairing_matches_only_in_its_style(tmp_path):
    from sanmar_netsuite.netsuite.adopt import load_confirmed_pairings
    f = tmp_path / "p.csv"
    f.write_text("style,netsuite_color,sanmar_color,confirmed_by,note\n"
                 "PC450,Cardinal,Cardinal Red,Andy,x\n")
    pairings = load_confirmed_pairings(f)
    assert pairings == {("PC450", "cardinal red"): "Cardinal"}
    items = {
        "PC450": [{"id": "5430", "itemid": "PC450-Cardinal-Large",
                   "color": "723", "size": "10"}],
        "PC54": [{"id": "9", "itemid": "PC54-Cardinal-Large",
                  "color": "723", "size": "10"}],
    }
    report = match_existing(
        FakeClient(_PAIR_COLORS, _SIZES, items),
        [_style("PC450", _sku("PC450", "Cardinal Red", "CardRed", "L", "k1"),
                _sku("PC450", "Team Cardinal", "TmCard", "L", "k2")),
         _style("PC54", _sku("PC54", "Cardinal Red", "CardRed", "L", "k3"))],
        pairings=pairings)
    by_key = {r.unique_key: r for r in report.rows}
    assert by_key["k1"].ns_id == "5430"
    assert by_key["k1"].method == "option:confirmed"
    assert by_key["k2"].ns_id is None
    assert by_key["k3"].ns_id is None
    assert report.color_renames == {}


def test_shipped_pairings_file_loads():
    from sanmar_netsuite.netsuite.adopt import load_confirmed_pairings
    assert load_confirmed_pairings()[("PC450", "cardinal red")] == "Cardinal"


class CaseClient(FakeClient):
    """NetSuite as it is: Vendor Name / Code matches exactly, letter case included."""

    def __init__(self, rows_by_vendor_name, **kw) -> None:
        super().__init__(**kw)
        self.rows_by_vendor_name = rows_by_vendor_name
        self.style_queries: list[str] = []

    def suiteql(self, query: str, **_kw):
        if "customlist_bsg_matrix_color" in query:
            return self.colors
        if "customlist_bsg_matrix_size" in query:
            return self.sizes
        if "SELECT DISTINCT vendorname" in query:
            return [{"vendorname": n} for n in self.rows_by_vendor_name
                    if n != n.upper()]
        self.style_queries.append(query)
        m = re.search(r"vendorname = '([^']*)'", query)
        names = [m.group(1)] if m else re.findall(
            r"'([^']*)'", query.split("vendorname IN", 1)[1])
        out = []
        for n in names:
            out.extend(self.rows_by_vendor_name.get(n, []))
        return out


def test_vendor_name_typed_in_mixed_case_is_still_found():
    # Production 2026-12-01: "Lpc54Ls" on the item, "LPC54LS" in the feed.
    client = CaseClient({
        "Lpc54Ls": [{"id": "7", "itemid": "Lpc54Ls-Navy-Small", "parent": "1"}],
        "LPC54LS": [{"id": "8", "itemid": "LPC54LS-Navy-Large", "parent": "1"}],
    })
    style = _style("LPC54LS",
                   _sku("LPC54LS", "Navy", "Navy", "S", "K1"),
                   _sku("LPC54LS", "Navy", "Navy", "L", "K2"))
    report = match_existing(client, [style], pairings={})
    assert {r.unique_key: r.ns_id for r in report.matched} == {"K1": "7", "K2": "8"}


def test_all_capitals_style_keeps_the_exact_lookup():
    client = CaseClient({
        "PC61": [{"id": "9", "itemid": "PC61-Navy-Small", "parent": "1"}],
    })
    style = _style("PC61", _sku("PC61", "Navy", "Navy", "S", "K1"))
    report = match_existing(client, [style], pairings={})
    assert [r.ns_id for r in report.matched] == ["9"]
    assert all("vendorname = 'PC61'" in q for q in client.style_queries)


def test_mixed_case_parent_item_is_never_the_match():
    client = CaseClient(
        {"St660": [
            {"id": "1", "itemid": "St660", "color": "20", "size": "10", "parent": None},
            {"id": "2", "itemid": "St660-Black-Small", "color": "20", "size": "10",
             "parent": "1"},
        ]},
        colors=[{"id": "20", "name": "Black", "abbreviation": "Bk"}],
        sizes=[{"id": "10", "name": "Small"}],
    )
    style = _style("ST660", _sku("ST660", "Black", "Black", "S", "K1"))
    report = match_existing(client, [style], pairings={})
    assert [r.ns_id for r in report.matched] == ["2"]


def test_split_color_size_ignores_the_style_letter_case():
    assert split_color_size("Lpc54Ls-Navy-Small", "LPC54LS") == ("Navy", "Small")
