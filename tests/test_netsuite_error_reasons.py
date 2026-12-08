"""A refused request says why: NetSuite's own reason goes into the error text."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from sanmar_netsuite.netsuite.client import (
    NetSuiteClient,
    NetSuiteError,
    error_reasons,
    is_rate_limited,
)

# Production 2026-12-02, item 70708: the log said only "NetSuite 400: Bad Request".
DUPLICATE_ACCOUNTS = {
    "type": "https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.1",
    "title": "Bad Request",
    "status": 400,
    "o:errorDetails": [{
        "detail": "Error while accessing a resource. You may not use duplicate "
                  "accounts on an item.",
        "o:errorCode": "USER_ERROR",
    }],
}


def _resp(status, payload=None, text="", reason=""):
    def _json():
        if payload is None:
            raise ValueError("not json")
        return payload
    return SimpleNamespace(status_code=status, content=b"x", json=_json,
                           text=text, reason=reason)


def test_refusal_text_carries_netsuites_reason():
    with pytest.raises(NetSuiteError) as caught:
        NetSuiteClient._json_or_error(_resp(400, DUPLICATE_ACCOUNTS))
    exc = caught.value
    assert str(exc) == ("NetSuite 400: Bad Request: Error while accessing a resource. "
                        "You may not use duplicate accounts on an item.")
    assert exc.summary == "NetSuite 400: Bad Request"
    assert exc.status == 400 and exc.payload is DUPLICATE_ACCOUNTS


def test_error_without_details_reads_as_before():
    assert str(NetSuiteError(404, "Not Found", {"title": "Not Found"})) == \
        "NetSuite 404: Not Found"
    assert str(NetSuiteError(500, "boom", "plain text body")) == "NetSuite 500: boom"
    with pytest.raises(NetSuiteError) as caught:
        NetSuiteClient._json_or_error(_resp(502, None, text="Bad Gateway"))
    assert str(caught.value) == "NetSuite 502: Bad Gateway"


def test_reasons_are_joined_deduplicated_and_capped():
    payload = {"o:errorDetails": [
        {"detail": "First   reason.\n"}, {"detail": "First reason."},
        {"detail": "Second reason."}, {"o:errorCode": "X"}, "junk"]}
    assert error_reasons(payload) == "First reason. | Second reason."
    assert len(error_reasons({"o:errorDetails": [{"detail": "x" * 900}]})) == 300
    assert error_reasons("text") == "" and error_reasons({"o:errorDetails": "no"}) == ""


def test_a_credential_never_reaches_the_text():
    payload = {"o:errorDetails": [{"detail": "Rejected header Bearer abc.DEF-123 here"}]}
    assert "abc.DEF-123" not in str(NetSuiteError(401, "Unauthorized", payload))


def test_rate_limit_goes_by_status_not_by_digits_in_the_reason():
    # An ordinary refusal whose reason happens to contain "429".
    payload = {"title": "Bad Request",
               "o:errorDetails": [{"detail": "Invalid reference key 14290."}]}
    refused = NetSuiteError(400, "Bad Request", payload)
    assert "429" in str(refused)
    assert not is_rate_limited(refused)
    assert is_rate_limited(NetSuiteError(429, "Too Many Requests"))
    # Anything that is not a NetSuiteError keeps the old text test.
    assert is_rate_limited(RuntimeError("HTTP 429 from the gateway"))
    assert not is_rate_limited(RuntimeError("connection reset"))


# Production 2026-12-04 and 2026-12-08: matrix RESTlet calls failed with only
# "NetSuite 400: Bad Request" in the log. RESTlets answer in another shape.
def test_a_restlet_refusal_carries_its_code_and_message():
    payload = {"error": {"code": "SSS_REQUEST_LIMIT_EXCEEDED",
                         "message": "Request limit exceeded"}}
    with pytest.raises(NetSuiteError) as caught:
        NetSuiteClient._json_or_error(_resp(400, payload, reason="Bad Request"))
    assert str(caught.value) == (
        "NetSuite 400: Bad Request: SSS_REQUEST_LIMIT_EXCEEDED: Request limit exceeded")


def test_a_restlet_message_that_is_itself_json_is_unpacked():
    payload = {"error": {"code": "JS_EXCEPTION", "message":
               '{"type":"error.SuiteScriptError","name":"UNEXPECTED_ERROR",'
               '"message":"An unexpected error occurred","stack":["x"]}'}}
    assert error_reasons(payload) == "UNEXPECTED_ERROR: An unexpected error occurred"


def test_a_plain_string_restlet_error_is_kept():
    assert error_reasons({"error": "script deployment not found"}) == (
        "script deployment not found")


def test_a_refusal_that_is_not_json_shows_what_came_back():
    with pytest.raises(NetSuiteError) as caught:
        NetSuiteClient._json_or_error(
            _resp(400, None, text="<html>Request  blocked</html>", reason="Bad Request"))
    assert str(caught.value) == "NetSuite 400: Bad Request: <html>Request blocked</html>"


def test_an_empty_refusal_says_netsuite_sent_no_reason():
    with pytest.raises(NetSuiteError) as caught:
        NetSuiteClient._json_or_error(_resp(400, None, text="", reason="Bad Request"))
    assert "NetSuite sent no reason" in str(caught.value)
    assert not is_rate_limited(caught.value)
