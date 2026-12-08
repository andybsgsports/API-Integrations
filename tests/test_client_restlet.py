from __future__ import annotations

import pytest

from sanmar_netsuite.config import NetSuiteConfig, NetSuiteFieldMap
from sanmar_netsuite.netsuite.client import NetSuiteClient


def _sandbox_config(**over) -> NetSuiteConfig:
    base = dict(
        account_id="1234567_SB1",
        consumer_key="ck",
        consumer_secret="cs",
        token_id="ti",
        token_secret="ts",
        rest_base="https://1234567-sb1.suitetalk.api.netsuite.com",
        restlet_base="https://1234567-sb1.restlets.api.netsuite.com",
        matrix_script_id="123",
        matrix_deploy_id="1",
        sanmar_vendor_id="",
        subsidiary_id="",
        income_account_id="",
        asset_account_id="",
        cogs_account_id="",
        price_level_base="1",
        price_level_case="",
        price_level_msrp="",
        fields=NetSuiteFieldMap.from_env(),
    )
    base.update(over)
    return NetSuiteConfig(**base)


class _FakeResp:
    status_code = 200
    content = b"{}"

    def __init__(self, payload):
        self._payload = payload

    def json(self):
        return self._payload


def test_call_restlet_builds_signed_url_and_returns_json(monkeypatch):
    client = NetSuiteClient(_sandbox_config())
    captured = {}

    def fake_request(method, url, *, json_body=None, headers=None):
        captured.update(method=method, url=url, body=json_body)
        return _FakeResp({"results": [{"externalId": "SANMAR-1", "status": "created", "id": 900}]})

    monkeypatch.setattr(client, "_request", fake_request)

    out = client.call_restlet("123", "1", {"items": [{"style": "2000"}]})

    assert captured["method"] == "POST"
    assert captured["url"] == (
        "https://1234567-sb1.restlets.api.netsuite.com"
        "/app/site/hosting/restlet.nl?script=123&deploy=1"
    )
    assert captured["body"] == {"items": [{"style": "2000"}]}
    assert out["results"][0]["status"] == "created"


def test_call_restlet_requires_script_and_deploy_ids():
    client = NetSuiteClient(_sandbox_config())
    with pytest.raises(RuntimeError, match="script/deploy ids"):
        client.call_restlet("", "", {"items": []})


class _StatusResp:
    reason = "Bad Request"
    content = b"{}"

    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload
        self.text = "err"

    def json(self):
        return self._payload


def test_suiteql_retries_transient_400(monkeypatch):
    """A transient SuiteQL 400 is retried and then succeeds (read-only, safe)."""
    client = NetSuiteClient(_sandbox_config())
    calls = {"n": 0}

    def fake_request(method, url, *, json_body=None, headers=None):
        calls["n"] += 1
        if calls["n"] == 1:
            return _StatusResp(400, {"title": "Bad Request"})
        return _StatusResp(200, {"items": [{"id": 1}], "hasMore": False})

    monkeypatch.setattr(client, "_request", fake_request)
    monkeypatch.setattr("sanmar_netsuite.netsuite.client.time.sleep", lambda *_: None)

    assert client.suiteql("SELECT id FROM item") == [{"id": 1}]
    assert calls["n"] == 2  # one retry


def test_request_builds_a_fresh_auth_object_each_call(monkeypatch):
    """Regression test: NetSuiteClient must not reuse one OAuth1 signer across
    requests. requests_oauthlib/oauthlib's Client stores the nonce/timestamp it
    generates as instance state during signing, so sharing one OAuth1 object
    across concurrent requests is a data race -- two threads can interleave
    inside sign() and end up with the same nonce/timestamp, which NetSuite
    rejects (seen as a near-total 400 failure rate once writes were run
    concurrently against a single shared auth instance). Each call must get its
    own OAuth1 instance."""
    client = NetSuiteClient(_sandbox_config())
    captured_auths = []

    class _Resp:
        status_code = 200
        content = b"{}"

        def json(self):
            return {}

    def fake_session_request(method, url, *, auth, json, headers, timeout):
        captured_auths.append(auth)
        return _Resp()

    monkeypatch.setattr(client._session, "request", fake_session_request)

    client._request("GET", "https://example.invalid/x")
    client._request("GET", "https://example.invalid/x")

    assert len(captured_auths) == 2
    assert captured_auths[0] is not captured_auths[1]


def test_suiteql_gives_up_after_attempts(monkeypatch):
    """A persistent 400 still raises (after the bounded retries)."""
    from sanmar_netsuite.netsuite.client import NetSuiteError

    client = NetSuiteClient(_sandbox_config())
    calls = {"n": 0}

    def fake_request(method, url, *, json_body=None, headers=None):
        calls["n"] += 1
        return _StatusResp(400, {"title": "Bad Request"})

    monkeypatch.setattr(client, "_request", fake_request)
    monkeypatch.setattr("sanmar_netsuite.netsuite.client.time.sleep", lambda *_: None)

    with pytest.raises(NetSuiteError):
        client.suiteql("SELECT id FROM item")
    assert calls["n"] == 3  # bounded attempts, no infinite retry


# Production 2026-12-08: NetSuite refused matrix RESTlet calls with
# SSS_REQUEST_LIMIT_EXCEEDED and the children in those calls were not posted.
class _BusyResp:
    status_code = 400
    content = b"x"
    reason = "Bad Request"
    text = ""

    def json(self):
        return {"error": {"code": "SSS_REQUEST_LIMIT_EXCEEDED",
                          "message": "Request Limit Exceeded!"}}


def test_a_request_limit_refusal_is_waited_out_and_sent_again(monkeypatch):
    from sanmar_netsuite.netsuite import client as client_module

    client = NetSuiteClient(_sandbox_config())
    answers = [_BusyResp(), _BusyResp(), _FakeResp({"results": [{"status": "created"}]})]
    sent, waits = [], []

    def fake_request(method, url, *, json_body=None, headers=None):
        sent.append(json_body)
        return answers.pop(0)

    monkeypatch.setattr(client, "_request", fake_request)
    monkeypatch.setattr(client_module.time, "sleep", waits.append)

    out = client.call_restlet("123", "1", {"items": [1]})
    assert out["results"][0]["status"] == "created"
    assert len(sent) == 3 and all(b == {"items": [1]} for b in sent)
    assert waits == [5, 15]


def test_a_request_limit_that_does_not_clear_is_raised_with_its_reason(monkeypatch):
    from sanmar_netsuite.netsuite import client as client_module
    from sanmar_netsuite.netsuite.client import NetSuiteError, is_request_limit

    client = NetSuiteClient(_sandbox_config())
    calls, waits = [], []
    monkeypatch.setattr(client, "_request",
                        lambda *a, **k: calls.append(1) or _BusyResp())
    monkeypatch.setattr(client_module.time, "sleep", waits.append)

    with pytest.raises(NetSuiteError) as caught:
        client.call_restlet("123", "1", {})
    assert is_request_limit(caught.value)
    assert "Request Limit Exceeded" in str(caught.value)
    assert len(calls) == 5 and waits == [5, 15, 30, 60]


def test_any_other_restlet_refusal_is_not_sent_again(monkeypatch):
    from sanmar_netsuite.netsuite import client as client_module
    from sanmar_netsuite.netsuite.client import NetSuiteError, is_request_limit

    class _Refused(_BusyResp):
        def json(self):
            return {"error": {"code": "INVALID_FLD_VALUE", "message": "bad value"}}

    client = NetSuiteClient(_sandbox_config())
    calls, waits = [], []
    monkeypatch.setattr(client, "_request",
                        lambda *a, **k: calls.append(1) or _Refused())
    monkeypatch.setattr(client_module.time, "sleep", waits.append)

    with pytest.raises(NetSuiteError) as caught:
        client.call_restlet("123", "1", {})
    assert not is_request_limit(caught.value)
    assert len(calls) == 1 and waits == []
