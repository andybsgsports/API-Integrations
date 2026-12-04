"""Momentec create path (Andy, 2026-11-18): new styles, missing colours and
sizes under existing parents, and skip-and-list for anything that doesn't fit."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import momentec_create as mc  # noqa: E402
import vendor_pipeline as vp  # noqa: E402

from momentec_netsuite.models import MomentecSku  # noqa: E402

COLORS = {"navy": "11", "white": "12", "black": "13"}
SIZES = {"small": "21", "medium": "22", "s": "21", "m": "22"}


@pytest.fixture(autouse=True)
def _all_vendor_fields(monkeypatch):
    """These tests cover the full field set (VENDOR_CUSTOM_FIELDS=all); the
    default, minimal set is covered in test_field_policy.py."""
    import field_policy

    monkeypatch.setattr(field_policy, "MODE", "all")


class FakeOptions:
    available = True

    def color_candidates(self, full, _mainframe):
        cid = COLORS.get(full.lower())
        return [(cid, "option:name")] if cid else []

    def size_candidates(self, size):
        sid = SIZES.get(size.lower())
        return [sid] if sid else []


class FakeResolver:
    def __init__(self, retired=()):
        self.retired = {r.lower() for r in retired}

    def canonical_name(self, _list, name):
        return name

    def is_retired(self, _list, name):
        return name.lower() in self.retired

    def resolve(self, _list, name):
        return ("1", "existing")


def sku(color="NAVY (BA)", size="S", status="20", style="1234", code="N1",
        name="YOUTH B-CORE HOODIE", gtin="00190002000341"):
    return MomentecSku(
        parent_sku=style, item_sku=f"{style}.{code}.{size}", upc="190002000341",
        gtin=gtin, name=name, brand="10", division="ASI",
        description="* 100% polyester * Wicks moisture",
        category="Adult | TEES | TOPS FSG", msrp="24.80000", cost="12.40000",
        currency="USD", color=color, size=size, color_hex="", status=status,
        main_image_url="https://static.momentecbrands.com/product/x.jpg",
        swatch_image_url="", weight="0.38", case_pack_qty="36",
        country_of_origin="", size_chart_url="http://example.com/sizes",
        weight_unit="lb", ribbon="",
    )


def test_title_case_only_touches_all_caps_text():
    assert mc.title_case("SINGLE-PLY 7&quot; BASKETBALL SHORTS") == (
        'Single-Ply 7" Basketball Shorts')
    assert mc.title_case("YOUTH C2 LONG SLEEVE TEE") == "Youth C2 Long Sleeve Tee"
    assert mc.title_case("NexGen Wicking  Long Sleeve Tee") == (
        "NexGen Wicking Long Sleeve Tee")


def test_colour_drops_the_brand_tag_and_is_title_case():
    assert mc.color_name("NAVY/WHITE (BA)") == "Navy/White"
    assert mc.color_name("DARK GREEN") == "Dark Green"


def test_class_from_category_and_item_name():
    cp = mc.class_path
    assert cp("Adult | TEES | TOPS FSG") == "Tops : Tees"
    assert cp("Adult | POLOS | TOPS ASB") == "Tops : Polos"
    assert cp("Adult | BASEBALL | ON-FIELD TOPS", "Baseball Jersey") == "Uniforms : Jersey"
    assert cp("Adult | BASKETBALL | ON-FLD BOTTOMS", "Basketball Shorts") == (
        "Uniforms : Shorts")
    assert cp("Youth | BASEBALL | ON-FLD BOTTOMS", "Youth Baseball Knicker") == (
        "Uniforms : Pants")
    # A fleece BOTTOM is a sweatpant: never classed as a sweatshirt.
    assert cp("Adult | FLEECE | BOTTOMS ASB", "Closed Bottom Sweatpant") == (
        "Bottoms : Pants")
    assert cp("Adult | BOTTOMS | BOTTOMS FSG", "Mesh Shorts With Pockets") == (
        "Bottoms : Shorts")
    assert cp("Adult | FLEECE | TOPS ASB", "Fleece Hoodie") == "Tops : Hoods"
    assert cp("Adult | FLEECE | TOPS ASB", "Fleece Crew") == "Tops : Sweatshirts"
    assert cp("Adult | PULLOVERS | TOPS ASB") == "Outerwear : Pullovers"
    assert cp("Misc | HEADWEAR | HEADWEAR ASB") == "Uniforms : Headwear"
    assert cp("Adult | LIFESTYLE | TOPS ASB") == "Tops"
    assert cp("Misc | ACCESSORIES | ACCESSORIES FSG") == ""


@pytest.mark.parametrize("color", [
    "BT. ORANGE/WHITE", "COL BL/BLACK/WHITE", "HTHR GREY/LT CHARCOAL",
    "NBA NY KNICKS ROYAL/BT ORANGE", "PANTHER TEAL/BEIGE/PANTHER TEA",
    "GRAPH/SAFETY YELLOW (BA)", "BUCKHBUC",
])
def test_abbreviated_or_cut_off_colours_are_flagged(color, monkeypatch):
    monkeypatch.setattr(mc, "approved_color_names", lambda: {})
    assert mc.abbreviated_color(color)


def test_an_approved_full_name_is_used_and_no_longer_flagged(monkeypatch):
    monkeypatch.setattr(mc, "approved_color_names", lambda: {
        "BT. ORANGE/WHITE": "Burnt Orange/White",
        "NBA PDX TRAILBLAZERS BK/RED": "NBA Portland Trail Blazers Black/Red"})
    assert mc.abbreviated_color("BT. ORANGE/WHITE (BA)") == ""
    assert mc.color_name("BT. ORANGE/WHITE (BA)") == "Burnt Orange/White"
    # Extra spaces in the feed do not hide an approved name.
    assert mc.color_name("NBA  PDX TRAILBLAZERS BK/RED") == (
        "NBA Portland Trail Blazers Black/Red")
    # Anything not approved is still skipped and listed.
    assert mc.abbreviated_color("HG/LC/MS")
    assert mc.color_name("NAVY/WHITE (BA)") == "Navy/White"


def test_the_approved_names_file_is_clean():
    mc.approved_color_names.cache_clear()
    names = mc.approved_color_names()
    assert names["BT. ORANGE/WHITE"] == "Burnt Orange/White"
    assert names["COL BL/BLACK/WHITE"] == "Columbia Blue/Black/White"
    for feed, name in names.items():
        assert feed == " ".join(feed.upper().split())
        assert name == name.strip() and name
        # An approved name must itself be spelled out, or it defeats the point.
        assert "." not in name.replace("J. Navy", "") and "Bt " not in name
    assert "HG/LC/MS" not in names


@pytest.mark.parametrize("color", [
    "NAVY/WHITE (BA)", "RED", "DARK GREEN/WHITE", "ATHLETIC HEATHER",
    "NBA MIAMI HEAT BLACK/WHITE", "GRAPHITE/NEON ORANGE/GRAPHITE", "SKY BLUE",
])
def test_spelled_out_colours_are_not_flagged(color):
    assert mc.abbreviated_color(color) == ""


def test_nba_keeps_its_capitals():
    assert mc.color_name("NBA MIAMI HEAT BLACK/WHITE") == "NBA Miami Heat Black/White"


def test_a_style_netsuite_does_not_have_is_new():
    plan = mc.plan_style([sku(), sku(size="M")], [], FakeOptions(), {"20"})
    assert plan["kind"] == "new" and len(plan["missing"]) == 2


def test_only_active_status_rows_are_created():
    plan = mc.plan_style([sku(), sku(size="M", status="50")], [],
                         FakeOptions(), {"20"})
    assert [s.size for s in plan["missing"]] == ["S"]
    assert mc.plan_style([sku(status="50")], [], FakeOptions(), {"20"})["kind"] == (
        "complete")


PARENT = {"id": "900", "itemid": "1234", "color": None, "size": None}


def test_missing_size_is_added_under_the_existing_parent():
    rows = [PARENT, {"id": "901", "itemid": "1234-Navy-Small",
                     "color": "11", "size": "21", "parent": "900"}]
    plan = mc.plan_style([sku(), sku(size="M")], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "adopt" and plan["parent_id"] == "900"
    assert [s.size for s in plan["missing"]] == ["M"]


def test_nothing_missing_is_complete():
    rows = [PARENT, {"id": "901", "itemid": "x", "color": "11", "size": "21", "parent": "900"}]
    assert mc.plan_style([sku()], rows, FakeOptions(), {"20"})["kind"] == "complete"


def test_an_existing_item_the_feed_cannot_explain_skips_the_style():
    # Child 902 is some colour the feed match did not claim: the "missing"
    # SKU could be that same item under another spelling.
    rows = [PARENT,
            {"id": "901", "itemid": "x", "color": "11", "size": "21", "parent": "900"},
            {"id": "902", "itemid": "y", "color": "99", "size": "22", "parent": "900"}]
    plan = mc.plan_style([sku(), sku(size="M")], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "skip" and "could not be matched" in plan["reason"]
    assert plan["reason"].endswith(": y")   # names the item so it can be found


def test_a_closeout_row_still_explains_its_existing_item():
    rows = [PARENT,
            {"id": "901", "itemid": "x", "color": "11", "size": "21", "parent": "900"},
            {"id": "902", "itemid": "y", "color": "13", "size": "21", "parent": "900"}]
    feed = [sku(), sku(size="M"), sku(color="BLACK", code="B1", status="50")]
    plan = mc.plan_style(feed, rows, FakeOptions(), {"20"})
    assert plan["kind"] == "adopt"


def test_parent_is_found_through_the_children():
    # The parent (id 777) does not carry the vendor code, so it is not in the
    # rows at all; the existing child points at it.
    rows = [{"id": "901", "itemid": "x", "color": "11", "size": "21",
             "parent": "777"}]
    plan = mc.plan_style([sku(), sku(size="M")], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "adopt" and plan["parent_id"] == "777"


def test_duplicate_parents_use_the_one_holding_the_children():
    rows = [PARENT, dict(PARENT, id="899"),
            {"id": "901", "itemid": "x", "color": "11", "size": "21",
             "parent": "899"}]
    plan = mc.plan_style([sku(), sku(size="M")], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "adopt" and plan["parent_id"] == "899"


def test_children_under_two_parents_skip_the_style():
    rows = [{"id": "901", "itemid": "x", "color": "11", "size": "21", "parent": "1"},
            {"id": "902", "itemid": "y", "color": "12", "size": "21", "parent": "2"}]
    feed = [sku(), sku(color="WHITE", code="W1"), sku(size="M")]
    plan = mc.plan_style(feed, rows, FakeOptions(), {"20"})
    assert plan["kind"] == "skip" and "2 different parents" in plan["reason"]


def test_two_empty_parents_skip_the_style():
    rows = [PARENT, dict(PARENT, id="899")]
    plan = mc.plan_style([sku()], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "skip" and "none has children" in plan["reason"]


def test_child_is_born_in_andys_item_format():
    p = mc.child_payload(sku(), FakeResolver(), {}, parent_id="900")
    assert p["itemId"] == "1234-Navy-Small"
    assert p["externalId"] == "MTEC-1234.N1.S"
    assert p["displayName"] == p["description"] == "Youth B-Core Hoodie"
    assert p["cost"] == 10.54              # feed wholesale 12.40 less 15%
    assert p["basePrice"] == 24.8          # the feed's MSRP
    assert p["upc"] == "00190002000341"
    assert p["location"] == p["preferredLocation"] == "Badger Sporting Goods"
    assert p["manufacturer"] == "Augusta Sportswear"
    assert p["parentId"] == "900" and p["vendorName"] == "1234"
    assert "class" not in p   # the RESTlet's class lookup fails; set by id after
    assert p["fields"]["custitem_mtec_item_sku"] == "1234.N1.S"
    assert p["fields"]["custitem_mtec_size_guide"].startswith("https://")


def test_parent_carries_vendor_names_and_description():
    body = mc.parent_body("1234", [sku()], {}, {"location": {"id": "1"}})
    assert body["itemId"] == "1234" and body["matrixType"] == "PARENT"
    assert body["displayName"] == "Youth B-Core Hoodie"
    assert body["storeDescription"] == "- 100% polyester\n- Wicks moisture"
    assert body["itemVendor"]["items"][0]["preferredVendor"] is True
    assert body["manufacturer"] == "Augusta Sportswear"


def test_name_already_taken_is_a_skip_not_a_failure():
    class Client:
        def call_restlet(self, *_a):
            return {"results": [
                {"externalId": "MTEC-1", "status": "created", "id": 501},
                {"externalId": "MTEC-2", "status": "error",
                 "message": "This item already exists."},
                {"externalId": "MTEC-3", "status": "error",
                 "message": "That combination of options already exists"},
                {"externalId": "MTEC-4", "status": "error", "message": "boom"},
            ]}

    class Cfg:
        class netsuite:  # noqa: N801
            matrix_script_id = matrix_deploy_id = "1"

    payloads = [{"externalId": f"MTEC-{i}", "itemId": f"I{i}"} for i in (1, 2, 3, 4)]
    created, already, failures, taken, ids, call_f = mc.post_children(
        Client(), Cfg, payloads)
    assert (created, already, failures, taken, ids, call_f) == (
        1, 1, 1, ["I2"], ["501"], 0)


def test_netsuites_uniqueness_error_is_a_name_already_taken():
    """Sandbox pilot 5, style 2434: this wording failed the whole run."""
    class Client:
        def call_restlet(self, *_a):
            return {"results": [
                {"externalId": "MTEC-1", "status": "error",
                 "message": "Uniqueness error - there is already an item with "
                            "that name or name/parent combination."},
            ]}

    class Cfg:
        class netsuite:  # noqa: N801
            matrix_script_id = matrix_deploy_id = "1"

    out = mc.post_children(Client(), Cfg, [{"externalId": "MTEC-1",
                                            "itemId": "2434-Black-Large"}])
    assert out == (0, 0, 0, ["2434-Black-Large"], [], 0)


def test_a_failed_call_is_counted_apart_from_a_refused_child():
    class Client:
        def call_restlet(self, *_a):
            raise RuntimeError("timeout")

    class Cfg:
        class netsuite:  # noqa: N801
            matrix_script_id = matrix_deploy_id = "1"

    payloads = [{"externalId": f"MTEC-{i}", "itemId": f"I{i}"} for i in (1, 2)]
    assert mc.post_children(Client(), Cfg, payloads) == (0, 0, 0, [], [], 2)


@pytest.mark.parametrize("raw", [None, "", "0", "-5", "abc"])
def test_children_under_existing_parents_are_never_uncapped(raw):
    assert mc.adopt_cap(raw) == mc.DEFAULT_MAX_ADOPT_CHILDREN


def test_a_typed_cap_is_used_as_typed():
    assert mc.adopt_cap("25") == 25
    assert mc.adopt_cap("6000") == 6000


def test_a_few_refused_children_do_not_fail_the_run():
    assert not mc.too_many_child_failures(7, 7600)     # pilot 5
    assert not mc.too_many_child_failures(10, 40)
    assert mc.too_many_child_failures(11, 40)
    assert not mc.too_many_child_failures(76, 7600)    # 1%
    assert mc.too_many_child_failures(77, 7600)


def test_class_is_set_by_id_on_the_created_children(monkeypatch):
    sent: list = []
    monkeypatch.setattr(mc, "write_records",
                        lambda client, rtype, jobs, **kw: (
                            sent.extend(jobs), (len(jobs), 0))[1])
    assert mc.set_class(object(), ["501", "502"], "16") == 0
    assert sent == [("501", {"class": {"id": "16"}}), ("502", {"class": {"id": "16"}})]
    assert mc.set_class(object(), ["501"], None) == 0 and len(sent) == 2


def test_momentec_has_a_create_phase_that_is_not_in_the_chain():
    assert vp.PIPELINES["momentec"]["create"] == ["scripts/momentec_create.py"]
    nightly = (Path(__file__).resolve().parents[1]
               / ".github/workflows/nightly-pipeline.yml").read_text()
    assert 'NEXT="momentec";    NEXT_PHASES="update"' in nightly


def test_styles_are_fetched_in_batches_not_one_by_one():
    queries: list[str] = []

    class Client:
        def suiteql(self, q):
            queries.append(q)
            return [{"id": "1", "itemid": "x", "parent": "9", "vendorname": "a2",
                     "color": "11", "size": "21"}] if "'A2'" in q else []

    tokens = [f"A{i}" for i in range(90)]
    out = mc.fetch_style_items(Client(), tokens)
    style_queries = [q for q in queries if "vendorname IN" in q]
    assert len(style_queries) == 3                # 90 styles, 40 per query
    assert [r["id"] for r in out["A2"]] == ["1"]  # matched whatever the case
    assert out["A5"] == []


def test_on_list_answers_from_the_index():
    class Resolver:
        calls = 0

        def _norm_index(self, _list):
            Resolver.calls += 1
            return {"navywhite": ("1", "Navy/White")}

    r = Resolver()
    assert mc.on_list(r, "colors", "Navy/ White") is True
    assert mc.on_list(r, "colors", "Bt. Orange") is False
    assert mc.on_list(r, "colors", "") is False


def test_a_throttled_read_is_tried_again(monkeypatch):
    monkeypatch.setattr(mc.time, "sleep", lambda _s: None)
    calls = {"n": 0}

    def flaky(x):
        calls["n"] += 1
        if calls["n"] < 3:
            raise RuntimeError("429 Too Many Requests")
        return x * 2

    assert mc.with_retry(flaky, 4) == 8 and calls["n"] == 3


def test_other_errors_are_not_retried(monkeypatch):
    monkeypatch.setattr(mc.time, "sleep", lambda _s: None)
    calls = {"n": 0}

    def broken():
        calls["n"] += 1
        raise ValueError("bad query")

    with pytest.raises(ValueError):
        mc.with_retry(broken)
    assert calls["n"] == 1


def test_a_parent_carrying_option_values_is_not_read_as_a_child():
    # A matrix parent holds every colour and size its children use.
    parent = {"id": "900", "itemid": "1234", "parent": None,
              "color": "11, 12", "size": "21, 22"}
    child = {"id": "901", "itemid": "1234-Navy-Small", "parent": "900",
             "color": "11", "size": "21"}
    plan = mc.plan_style([sku(), sku(size="M")], [parent, child],
                         FakeOptions(), {"20"})
    assert plan["kind"] == "adopt" and plan["parent_id"] == "900"


def test_a_child_under_a_spacing_variant_colour_is_recognised():
    # The list spells it "Khaki/ Black" (id 77); the feed says KHAKI/BLACK.
    rows = [PARENT, {"id": "901", "itemid": "1234-Khaki/ Black-Small",
                     "parent": "900", "color": "77", "size": "21"}]
    feed = [sku(color="KHAKI/BLACK", code="K1")]
    index = {"khakiblack": ("77", "Khaki/ Black")}
    assert mc.plan_style(feed, rows, FakeOptions(), {"20"}, index)["kind"] == (
        "complete")
    assert mc.plan_style(feed, rows, FakeOptions(), {"20"})["kind"] == "skip"


def test_a_legacy_child_without_option_values_blocks_its_style():
    rows = [PARENT, {"id": "901", "itemid": "1234-BLK", "parent": "900",
                     "color": None, "size": None}]
    plan = mc.plan_style([sku()], rows, FakeOptions(), {"20"})
    assert plan["kind"] == "skip" and plan["reason"].endswith(": 1234-BLK")


def test_a_skipped_style_reports_each_item_the_feed_cannot_explain(tmp_path):
    plan = {"kind": "skip", "why": "Existing Items Not In The Feed",
            "missing": [object(), object()],
            "unclaimed": [{"id": 7, "itemid": "100-Kelly Green-Large",
                           "color_name": "Kelly Green", "size_name": "Large",
                           "isinactive": "F"}]}
    skus = [sku(color="NAVY", size="S"), sku(color="WHITE", size="M")]
    rows = mc.style_report_rows("100", plan, skus)
    assert len(rows) == 1
    assert rows[0][0] == "100"
    assert rows[0][3:10] == ["Existing Items Not In The Feed", 2, 7,
                             "100-Kelly Green-Large", "Kelly Green", "Large", "No"]
    assert rows[0][10] == "Navy; White"

    paths = mc.write_reports(tmp_path, rows, [["100", "100.1.S", "NAVY", "Small",
                                              "colour 'X' is cut off in the feed"]])
    assert [p.name for p in paths] == [mc.STYLE_REPORT, mc.SKU_REPORT]
    text = paths[0].read_text(encoding="utf-8")
    assert "Why Skipped" in text and "100-Kelly Green-Large" in text


def test_a_style_skipped_with_no_unmatched_item_still_gets_one_row():
    plan = {"kind": "skip", "why": "Items Under More Than One Parent",
            "missing": [object()], "unclaimed": []}
    rows = mc.style_report_rows("1566", plan, [sku()])
    assert len(rows) == 1 and rows[0][3] == "Items Under More Than One Parent"
    assert rows[0][5:10] == ["", "", "", "", ""]


def test_a_code_typed_in_mixed_case_is_asked_for_by_name():
    queries: list[str] = []

    class Client:
        def suiteql(self, q):
            queries.append(q)
            if "vendorname <> UPPER(vendorname)" in q:
                return [{"vendorname": "Es811"}, {"vendorname": "Other"}]
            return [{"id": "5", "itemid": "Es811-Black-SM/MD", "parent": "4",
                     "vendorname": "Es811", "color": "13", "size": "21"}
                    ] if "'Es811'" in q else []

    out = mc.fetch_style_items(Client(), ["ES811", "P500"])
    style_query = next(q for q in queries if "vendorname IN" in q)
    assert "'ES811'" in style_query and "'Es811'" in style_query
    assert "'Other'" not in style_query
    assert [r["id"] for r in out["ES811"]] == ["5"]
    assert out["P500"] == []


def test_a_confirmed_pairing_explains_an_item_named_differently():
    # Item 902 is "Kelly Green / LG-XL"; the feed says KELLY in L/XL. Without
    # the pairing the style is skipped; with it the item is claimed.
    rows = [PARENT,
            {"id": "901", "itemid": "x", "color": "11", "size": "21",
             "parent": "900", "color_name": "Navy", "size_name": "Small"},
            {"id": "902", "itemid": "y", "color": "98", "size": "97",
             "parent": "900", "color_name": "Kelly Green", "size_name": "LG/XL"}]
    skus = [sku(), sku(color="KELLY", size="Large/X-Large", code="K1"),
            sku(size="M")]
    assert mc.plan_style(skus, rows, FakeOptions(), {"20"})["kind"] == "skip"

    norm = mc.normalize_option_name
    pairs = {"color": {norm("Kelly Green"): norm("Kelly")},
             "size": {norm("LG/XL"): norm("Large/X-Large")}}
    plan = mc.plan_style(skus, rows, FakeOptions(), {"20"}, None, pairs)
    assert plan["kind"] == "adopt"
    assert [s.size for s in plan["missing"]] == ["M"]   # only the real gap


def test_a_pairing_does_not_claim_an_item_it_does_not_name():
    rows = [PARENT,
            {"id": "902", "itemid": "y", "color": "98", "size": "97",
             "parent": "900", "color_name": "Grey", "size_name": "Small"}]
    norm = mc.normalize_option_name
    pairs = {"color": {norm("Kelly Green"): norm("Kelly")}, "size": {}}
    plan = mc.plan_style([sku(color="BLUE GREY", code="B1")], rows,
                         FakeOptions(), {"20"}, None, pairs)
    assert plan["kind"] == "skip"


def test_the_confirmed_pairings_file_is_clean():
    mc.confirmed_pairings.cache_clear()
    pairs = mc.confirmed_pairings()
    norm = mc.normalize_option_name
    assert pairs["1565"]["color"][norm("Kelly Green")] == norm("Kelly")
    assert pairs["ES811"]["size"][norm("LG/XL")] == norm("Large/X-Large")
    assert "ES474" not in pairs          # left for Andy: its sizes are mixed up
    for style, kinds in pairs.items():
        assert style == style.strip().upper()
        assert set(kinds) == {"color", "size"}


def test_an_inactive_duplicate_of_a_matched_item_does_not_hold_the_style():
    # 901 is the live Navy/Small. 902 is an old inactive copy named
    # "Youth Small" that a pairing ties to the same feed size. The feed's
    # Navy/Small is covered by 901, so 902 must not block the style.
    norm = mc.normalize_option_name
    pairs = {"color": {}, "size": {norm("Youth Small"): norm("Small")}}
    live = {"id": "901", "itemid": "x", "color": "11", "size": "21",
            "parent": "900", "color_name": "Navy", "size_name": "Small"}
    old = {"id": "902", "itemid": "y", "color": "11", "size": "96",
           "parent": "900", "color_name": "Navy", "size_name": "Youth Small",
           "isinactive": "T"}
    skus = [sku(), sku(size="M")]
    plan = mc.plan_style(skus, [PARENT, live, old], FakeOptions(), {"20"},
                         None, pairs)
    assert plan["kind"] == "adopt"
    assert [s.size for s in plan["missing"]] == ["M"]

    # The same copy, still ACTIVE, keeps holding the style: two live items
    # for one colour and size is for a person to sort out.
    active = dict(old, isinactive="F")
    plan = mc.plan_style(skus, [PARENT, live, active], FakeOptions(), {"20"},
                         None, pairs)
    assert plan["kind"] == "skip"

    # And an inactive item with no pairing still holds it.
    plan = mc.plan_style(skus, [PARENT, live, old], FakeOptions(), {"20"})
    assert plan["kind"] == "skip"


def test_momentec_size_abbreviations_are_spelled_out():
    assert mc.normalize_size("YTH") == "Youth"
    assert mc.normalize_size("ADT") == "Adult"
    assert mc.normalize_size("L/XL") == "Large/X-Large"   # unchanged
    assert mc.normalize_size("OS") == mc.normalize_size("OS")
    assert "020000" not in mc.confirmed_pairings()         # no longer needed
