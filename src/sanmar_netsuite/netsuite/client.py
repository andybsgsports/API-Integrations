"""Low-level NetSuite SuiteTalk REST transport.

Handles Token-Based Authentication (OAuth 1.0a, HMAC-SHA256) signing and the
two REST surfaces we use:

* **record API** — ``/services/rest/record/v1/...`` for CRUD on item records.
* **SuiteQL** — ``/services/rest/query/v1/suiteql`` for lookups by custom field.

Network calls retry with exponential backoff on transient errors.
"""

from __future__ import annotations

import json
import logging
import re
import time
from typing import Any
from urllib.parse import urlencode

import requests
from requests_oauthlib import OAuth1
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential,
)

from ..config import NetSuiteConfig

log = logging.getLogger(__name__)


def _guard_production(config: NetSuiteConfig) -> None:
    """Refuse to talk to a production NetSuite account unless explicitly allowed.

    Sandbox-first safety: constructing a client against a non-sandbox realm
    raises unless ``NETSUITE_ALLOW_PRODUCTION_WRITES=true`` is set. This makes it
    impossible to accidentally point a run at production during testing.
    """
    if config.is_sandbox or config.allow_production_writes:
        return
    raise RuntimeError(
        f"Refusing to connect to a non-sandbox NetSuite account "
        f"(NETSUITE_ACCOUNT_ID={config.account_id!r}). This integration is "
        "locked to sandbox during testing. Use a sandbox realm (e.g. "
        "'1234567_SB1'), or set NETSUITE_ALLOW_PRODUCTION_WRITES=true to "
        "deliberately enable production access."
    )


def _internal_id_from_location(location: str) -> str:
    """Extract the trailing internal id from a REST ``Location`` header URL."""
    if not location:
        return ""
    return location.rstrip("/").rsplit("/", 1)[-1]


_REASON_LIMIT = 300


def error_reasons(payload: Any) -> str:
    """NetSuite's own reason(s) for refusing a request, as one short line.

    A refusal carries ``o:errorDetails``: a list of ``{"detail": ...}``. The
    title alone ("Bad Request") says nothing; the detail is what a person
    needs ("You may not use duplicate accounts on an item.", production
    2026-12-02). Anything that is not that shape gives "".
    """
    if not isinstance(payload, dict):
        return ""
    parts: list[str] = []

    def add(text: Any) -> None:
        if isinstance(text, str) and text.strip():
            text = " ".join(text.split())
            # Never carry a credential into a log, whatever NetSuite echoes.
            text = re.sub(r"(?i)\b(bearer|basic)\s+\S+", r"\1 [removed]", text)
            if text not in parts:
                parts.append(text)

    details = payload.get("o:errorDetails")
    if isinstance(details, list):
        for d in details:
            add(d.get("detail") if isinstance(d, dict) else None)
    if not parts:
        add(_restlet_reason(payload.get("error")))
    return " | ".join(parts)[:_REASON_LIMIT]


def _restlet_reason(error: Any) -> str:
    """A RESTlet's reason: ``{"error": {"code": ..., "message": ...}}``.

    RESTlets do not use ``o:errorDetails``. The message is sometimes itself a
    JSON string (``{"type": ..., "code": ..., "details": ...}``). Production
    2026-12-04 and 2026-12-08: failed matrix RESTlet calls logged only
    "NetSuite 400: Bad Request".
    """
    if isinstance(error, str):
        return error
    if not isinstance(error, dict):
        return ""
    code = error.get("code")
    message = error.get("message")
    if isinstance(message, str) and message.lstrip().startswith("{"):
        try:
            inner = json.loads(message)
        except ValueError:
            inner = None
        if isinstance(inner, dict):
            code = inner.get("code") or inner.get("name") or code
            message = inner.get("details") or inner.get("message") or message
    bits = [str(x) for x in (code, message) if isinstance(x, (str, int)) and str(x).strip()]
    return ": ".join(bits)


class NetSuiteError(RuntimeError):
    """Raised when NetSuite returns a non-success response.

    ``str()`` is "NetSuite <status>: <title>: <NetSuite's reason>", so every
    log line that prints the error shows why NetSuite refused. ``summary`` is
    the part before the reason; use :func:`is_rate_limited` (not a search of
    the text) to tell a 429, because a reason can contain any digits.
    """

    def __init__(self, status: int, message: str, payload: Any = None) -> None:
        self.summary = f"NetSuite {status}: {message}"
        self.reasons = error_reasons(payload)
        text = self.summary
        if self.reasons and self.reasons not in text:
            text = f"{text}: {self.reasons}"
        super().__init__(text)
        self.status = status
        self.payload = payload


#: NetSuite's code for "too many requests in flight on this account". It
#: arrives from a RESTlet as a 400, not a 429 (production, 2026-12-08: 98
#: matrix children not posted across two Momentec runs).
REQUEST_LIMIT_CODE = "SSS_REQUEST_LIMIT_EXCEEDED"
#: Waits before trying a refused RESTlet call again, in seconds.
REQUEST_LIMIT_WAITS = (5, 15, 30, 60)


def is_request_limit(exc: BaseException) -> bool:
    """True when NetSuite refused a call because the account was too busy.

    NetSuite turns the request away at the door: the script never starts, so
    nothing was written and the same call can be sent again.
    """
    if not isinstance(exc, NetSuiteError):
        return False
    return REQUEST_LIMIT_CODE in (exc.reasons or "") or REQUEST_LIMIT_CODE in str(exc.payload)


def is_rate_limited(exc: BaseException) -> bool:
    """True for NetSuite's "too many requests" (429) and nothing else.

    For a :class:`NetSuiteError` this goes by the status, never by the text:
    the reason NetSuite gives for an ordinary refusal can contain "429" (an
    id, a UPC). For any other exception the old test on the text is kept.
    """
    status = getattr(exc, "status", None)
    if isinstance(status, int):
        return status == 429
    return "429" in str(getattr(exc, "summary", None) or exc)


class _RetryableHTTP(RuntimeError):
    """Internal marker for 429/5xx responses worth retrying."""


class NetSuiteReadOnlyError(RuntimeError):
    """A write was attempted while ``NETSUITE_READ_ONLY`` is set."""


class NetSuiteClient:
    RECORD_PATH = "/services/rest/record/v1"
    QUERY_PATH = "/services/rest/query/v1"
    RESTLET_PATH = "/app/site/hosting/restlet.nl"

    def __init__(self, config: NetSuiteConfig, *, timeout: int = 60) -> None:
        if not config.rest_base:
            raise RuntimeError(
                "NETSUITE_ACCOUNT_ID (or NETSUITE_REST_BASE) is not configured."
            )
        _guard_production(config)
        self._config = config
        self._timeout = timeout
        self._session = requests.Session()

    def _new_auth(self) -> OAuth1:
        """Build a fresh OAuth1 signer for one request.

        ``requests_oauthlib``/``oauthlib``'s ``Client`` stores the nonce and
        timestamp it generates as instance state during signing, so reusing one
        ``OAuth1`` object across concurrent requests is a data race: two
        threads can interleave inside ``sign()`` and end up sharing a
        nonce/timestamp pair, which NetSuite then rejects (seen as near-total
        400s once writes were parallelized). Constructing a new, cheap OAuth1
        object per request removes the shared mutable state entirely.
        """
        config = self._config
        return OAuth1(
            client_key=config.consumer_key,
            client_secret=config.consumer_secret,
            resource_owner_key=config.token_id,
            resource_owner_secret=config.token_secret,
            realm=config.account_id.upper(),
            signature_method="HMAC-SHA256",
        )

    # ── core request with retry/backoff ──────────────────────────────────────
    @retry(
        retry=retry_if_exception_type(
            (_RetryableHTTP, requests.ConnectionError, requests.Timeout)
        ),
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=2, min=2, max=16),
        reraise=True,
    )
    def _request(
        self,
        method: str,
        url: str,
        *,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
    ) -> requests.Response:
        if self._config.read_only and not self._is_read(method, url):
            # Raised before anything is sent. Not retried (not a retryable type).
            raise NetSuiteReadOnlyError(
                f"NETSUITE_READ_ONLY is set: refused {method} "
                f"{url.split('?')[0]} -- nothing was sent to NetSuite."
            )
        merged_headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if headers:
            merged_headers.update(headers)
        resp = self._session.request(
            method,
            url,
            auth=self._new_auth(),
            json=json_body,
            headers=merged_headers,
            timeout=self._timeout,
        )
        if resp.status_code == 429 or resp.status_code >= 500:
            log.warning("Retryable NetSuite response %s for %s %s", resp.status_code, method, url)
            raise _RetryableHTTP(f"{resp.status_code} {resp.reason}")
        return resp

    def _is_read(self, method: str, url: str) -> bool:
        """A request that cannot change NetSuite: a GET to the record/query
        API, or a SuiteQL query (a POST, but read-only by definition). A
        RESTlet call is never counted as a read, whatever its method -- a
        RESTlet can do anything."""
        if self.RESTLET_PATH in url:
            return False
        if method.upper() == "GET":
            return True
        return method.upper() == "POST" and f"{self.QUERY_PATH}/suiteql" in url

    def _url(self, path: str) -> str:
        return f"{self._config.rest_base}{path}"

    @staticmethod
    def _json_or_error(resp: requests.Response) -> dict[str, Any]:
        if resp.status_code in (200, 201):
            return resp.json() if resp.content else {}
        if resp.status_code == 204:
            return {}
        try:
            detail = resp.json()
        except ValueError:
            detail = resp.text
        if isinstance(detail, dict):
            # The title ("Bad Request") goes first; NetSuiteError adds the
            # reason from o:errorDetails itself.
            message = (detail.get("title")
                       or (None if error_reasons(detail) else detail.get("o:errorDetails"))
                       or getattr(resp, "reason", None) or resp.text or "refused")
        else:
            # Not JSON: say so, and show the start of what did come back, so
            # "Bad Request" is never the whole story.
            body = " ".join(str(resp.text or "").split())[:_REASON_LIMIT]
            reason = getattr(resp, "reason", None) or ""
            if body and reason and body != reason:
                message = f"{reason}: {body}"
            elif body:
                message = body
            else:
                message = (f"{reason or 'refused'} "
                           f"(NetSuite sent no reason; empty response)")
        raise NetSuiteError(resp.status_code, str(message), detail)

    # ── record API ───────────────────────────────────────────────────────────
    def get_record(self, record_type: str, internal_id: str) -> dict[str, Any]:
        url = self._url(f"{self.RECORD_PATH}/{record_type}/{internal_id}")
        return self._json_or_error(self._request("GET", url))

    def create_record(self, record_type: str, body: dict[str, Any]) -> str:
        """Create a record; return the new internal id (from the Location header)."""
        url = self._url(f"{self.RECORD_PATH}/{record_type}")
        resp = self._request("POST", url, json_body=body)
        if resp.status_code not in (200, 201, 204):
            self._json_or_error(resp)  # raises
        return _internal_id_from_location(resp.headers.get("Location", ""))

    def delete_record(self, record_type: str, internal_id: str) -> None:
        """DELETE a record by internal id. Permanent: NetSuite has no undo.

        NetSuite itself refuses when the record has dependent records
        (transactions, for an item); that refusal is raised like any other.
        """
        url = self._url(f"{self.RECORD_PATH}/{record_type}/{internal_id}")
        resp = self._request("DELETE", url)
        if resp.status_code not in (200, 204):
            self._json_or_error(resp)  # raises

    def update_record(
        self, record_type: str, internal_id: str, body: dict[str, Any], *, replace: bool = False
    ) -> None:
        """PATCH (default) or PUT a record by internal id."""
        method = "PUT" if replace else "PATCH"
        url = self._url(f"{self.RECORD_PATH}/{record_type}/{internal_id}")
        resp = self._request(method, url, json_body=body)
        if resp.status_code not in (200, 204):
            self._json_or_error(resp)  # raises

    def upsert_by_external_id(
        self, record_type: str, external_id: str, body: dict[str, Any]
    ) -> str:
        """Upsert via the external-id endpoint (``eid:``). Returns internal id."""
        url = self._url(f"{self.RECORD_PATH}/{record_type}/eid:{external_id}")
        resp = self._request("PUT", url, json_body=body)
        if resp.status_code not in (200, 201, 204):
            self._json_or_error(resp)  # raises
        return _internal_id_from_location(resp.headers.get("Location", "")) or external_id

    # ── RESTlet ──────────────────────────────────────────────────────────────
    def call_restlet(
        self,
        script_id: str,
        deploy_id: str,
        body: Any,
        *,
        method: str = "POST",
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call a deployed RESTlet, returning its JSON response.

        The RESTlet lives on the ``restlets`` host (not the SuiteTalk REST host)
        and is addressed by ``script``/``deploy`` query params, which TBA signs
        as part of the request. ``params`` adds extra query params (e.g. a GET
        ``taskId=`` for a status check). Used to create matrix children and to
        drive CSV imports — the item operations the record API can't do.
        """
        if not self._config.restlet_base:
            raise RuntimeError("NETSUITE_RESTLET_BASE (or account id) is not configured.")
        if not script_id or not deploy_id:
            raise RuntimeError(
                "RESTlet script/deploy ids are not configured (see docs)."
            )
        query = {"script": script_id, "deploy": deploy_id}
        if params:
            query.update(params)
        url = f"{self._config.restlet_base}{self.RESTLET_PATH}?{urlencode(query)}"
        # "Request Limit Exceeded" means the account was too busy to take the
        # call at all. Wait and send it again rather than losing the batch.
        for wait in (*REQUEST_LIMIT_WAITS, None):
            try:
                return self._json_or_error(self._request(method, url, json_body=body))
            except NetSuiteError as exc:
                if wait is None or not is_request_limit(exc):
                    raise
                log.warning(
                    "NetSuite request limit reached on a RESTlet call; "
                    "waiting %ss and trying again", wait)
                print(f"  NetSuite was too busy (request limit); waiting {wait}s "
                      f"and trying the call again")
                time.sleep(wait)
        raise AssertionError("unreachable")  # loop always returns or raises

    # ── SuiteQL ──────────────────────────────────────────────────────────────
    def suiteql(self, query: str, *, limit: int = 1000, offset: int = 0) -> list[dict[str, Any]]:
        """Run a SuiteQL query, returning all item rows (paging transparently).

        SuiteQL is read-only, so a *transient* NetSuite 400 (Bad Request under
        load -- which the same query succeeds on moments later) is retried a few
        times with backoff. Without this a single blip fails a whole nightly run;
        this is what took down the S&S / SanMar / Momentec scheduled runs on the
        same morning while manual re-runs of the identical queries passed.
        """
        items: list[dict[str, Any]] = []
        while True:
            params = urlencode({"limit": limit, "offset": offset})
            url = self._url(f"{self.QUERY_PATH}/suiteql?{params}")
            data = self._suiteql_page(url, query)
            items.extend(data.get("items", []))
            if not data.get("hasMore"):
                break
            offset += limit
        return items

    def _suiteql_page(self, url: str, query: str, *, attempts: int = 3) -> dict[str, Any]:
        """Fetch one SuiteQL page, retrying a transient 400 (safe -- read-only)."""
        for i in range(attempts):
            resp = self._request(
                "POST", url, json_body={"q": query}, headers={"Prefer": "transient"}
            )
            try:
                return self._json_or_error(resp)
            except NetSuiteError as exc:
                if exc.status != 400 or i == attempts - 1:
                    raise
                log.warning(
                    "Transient SuiteQL 400 (attempt %d/%d); backing off", i + 1, attempts
                )
                time.sleep(2 ** i)  # 1s, 2s
        raise AssertionError("unreachable")  # loop always returns or raises
