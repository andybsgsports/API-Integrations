"""Read-only test: can SanMar tell us which colour shipped on a purchase order?

NetSuite purchase orders record BSG's item and BSG's colour name, not SanMar's.
For the Sanmar items whose NetSuite colour does not match a feed colour (for
example PC450 "Cardinal"), the colour that was actually ordered can only come
from SanMar. Andy confirmed one by hand -- SE-PO1989 was Cardinal Red -- which
makes that purchase order the known answer this test is checked against.

What this does, in order:

1. asks the server which order / shipment / invoice services exist (GET ?wsdl,
   no login needed) and prints each live service's operations;
2. for each purchase order number given, calls only the read operations
   (order status, shipment notification, invoices) and prints the product,
   part and colour fields that come back.

It never calls an order-submission operation, writes nothing, and does not
touch NetSuite. Credentials are never printed.
"""

from __future__ import annotations

import os
import re
from xml.sax.saxutils import escape

import requests
from sanmar_ws_probe import WS_BASE, _call, _creds, _service_ns, _tag, introspect_wsdl

PO_NUMBERS = [p.strip() for p in os.environ.get(
    "SANMAR_PO_NUMBERS", "SE-PO1989").split(",") if p.strip()]

# Spellings SanMar's documents have used; the server says which are real.
CANDIDATE_PATHS = [
    "/promostandards/OrderStatusServiceBinding",
    "/promostandards/OrderStatusServiceBindingV2",
    "/promostandards/OrderShipmentNotificationServiceBinding",
    "/promostandards/InvoiceServiceBinding",
    "/promostandards/InvoiceServiceBindingV1_0_0",
    "/SanMarWebService/InvoicePort",
    "/SanMarWebService/SanMarInvoiceServicePort",
    "/SanMarWebService/SanMarPOServicePort",
    "/SanMarWebService/SanMarOrderStatusServicePort",
    "/SanMarWebService/SanMarPackingSlipService",
]

# Operations this probe may call. Anything that submits or changes an order
# is deliberately absent: the PO service is listed above for its WSDL only.
ORDER_STATUS_NS = "http://www.promostandards.org/WSDL/OrderStatusService/1.0.0/"
OSN_NS = "http://www.promostandards.org/WSDL/OrderShipmentNotificationService/1.0.0/"
INVOICE_NS = "http://www.promostandards.org/WSDL/Invoice/1.0.0/"

# Fields worth showing if a response carries them.
SHOW = ["purchaseOrderNumber", "salesOrderNumber", "status", "statusName",
        "invoiceNumber", "invoiceDate", "productId", "supplierProductId",
        "partId", "supplierPartId", "partDescription", "productDescription",
        "description", "color", "colorName", "size", "labelSize", "quantity",
        "quantityShipped", "orderedQuantity", "invoiceQuantity", "style",
        "styleNo", "styleColor", "styleSize", "uniqueKey", "inventoryKey"]


def live_paths() -> list[str]:
    print("=" * 70)
    print("1. Which order / shipment / invoice services exist?")
    print("=" * 70)
    live = []
    for path in CANDIDATE_PATHS:
        try:
            resp = requests.get(f"{WS_BASE}{path}?wsdl", timeout=30)
        except requests.RequestException as exc:
            print(f"  ERR  {path}: {str(exc)[:100]}")
            continue
        head = resp.text[:2000].lower()
        ok = resp.status_code == 200 and ("wsdl" in head or "definitions" in head)
        print(f"  {resp.status_code}  {path}{'  <-- live' if ok else ''}")
        if ok:
            live.append(path)
    for path in live:
        introspect_wsdl(path)
    print()
    return live


def _redact(text: str, secrets: tuple[str, ...]) -> str:
    for secret in secrets:
        if secret:
            text = text.replace(secret, "***")
    return text


def _report(label: str, status: int, text: str) -> None:
    codes = _tag(text, "code") + _tag(text, "errorOccurred") + _tag(text, "errorOccured")
    msgs = (_tag(text, "description") + _tag(text, "message")
            + _tag(text, "faultstring"))
    print(f"  {label}: HTTP {status}  codes={codes[:3]}  messages={msgs[:2]}")
    found = False
    for name in SHOW:
        values = _tag(text, name)
        if values:
            found = True
            uniq = list(dict.fromkeys(values))
            print(f"      {name}: {uniq[:12]}"
                  f"{' ...' if len(uniq) > 12 else ''}  ({len(values)} value(s))")
    if not found:
        print(f"      no order fields in the response; head: {text[:500].strip()!r}")


def _promostandards(path: str, ns: str, request: str, action: str,
                    extra: str, pid: str, pw: str, po: str,
                    secrets: tuple[str, ...]) -> None:
    shared = f"{ns}SharedObjects/"
    body = f"""<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:ns="{ns}" xmlns:shar="{shared}">
 <soapenv:Header/>
 <soapenv:Body>
  <ns:{request}>
   <shar:wsVersion>1.0.0</shar:wsVersion>
   <shar:id>{escape(pid)}</shar:id>
   <shar:password>{escape(pw)}</shar:password>
   <shar:queryType>1</shar:queryType>
   <shar:referenceNumber>{escape(po)}</shar:referenceNumber>{extra}
  </ns:{request}>
 </soapenv:Body>
</soapenv:Envelope>"""
    try:
        status, text = _call(f"{WS_BASE}{path}", action, body)
    except requests.RequestException as exc:
        print(f"  {path} {po}: REQUEST FAILED: {str(exc)[:140]}")
        return
    _report(f"{path} [{action}] {po}", status, _redact(text, secrets))


def _std_invoice(path: str, custno: str, user: str, pw: str, po: str,
                 secrets: tuple[str, ...]) -> None:
    """SanMar's own invoice service: only the by-purchase-order read."""
    try:
        wsdl = requests.get(f"{WS_BASE}{path}?wsdl", timeout=30).text
    except requests.RequestException as exc:
        print(f"  {path}: WSDL fetch failed: {str(exc)[:120]}")
        return
    ops = set(re.findall(r'<(?:\w+:)?operation\s+name="([^"]+)"', wsdl))
    reads = sorted(o for o in ops
                   if o.lower().startswith("get") and "purchaseorder" in o.lower())
    if not reads:
        print(f"  {path}: no get...PurchaseOrder... operation (has {sorted(ops)})")
        return
    ns = _service_ns(path) or "http://webservice.integration.sanmar.com/"
    for op in reads[:2]:
        body = f"""<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:web="{ns}">
 <soapenv:Header/>
 <soapenv:Body>
  <web:{op}>
   <web:CustomerNo>{escape(custno)}</web:CustomerNo>
   <web:UserName>{escape(user)}</web:UserName>
   <web:Password>{escape(pw)}</web:Password>
   <web:PurchaseOrderNo>{escape(po)}</web:PurchaseOrderNo>
  </web:{op}>
 </soapenv:Body>
</soapenv:Envelope>"""
        try:
            status, text = _call(f"{WS_BASE}{path}", "", body)
        except requests.RequestException as exc:
            print(f"  {path} {op} {po}: REQUEST FAILED: {str(exc)[:140]}")
            continue
        _report(f"{path} [{op}] {po}", status, _redact(text, secrets))


def main() -> int:
    custno, user, pw, which = _creds()
    if not custno or not pw:
        print("no SanMar web service credentials available -- cannot test")
        return 1
    secrets = (pw, custno, user)
    print(f"ws base: {WS_BASE}")
    print(f"auth: trying {which}")
    print(f"purchase orders: {PO_NUMBERS}\n")

    live = live_paths()

    print("=" * 70)
    print("2. What did SanMar ship on each purchase order? (read operations only)")
    print("=" * 70)
    for po in PO_NUMBERS:
        print(f"\n-- {po} --")
        for path in live:
            lower = path.lower()
            if "orderstatus" in lower and "promostandards" in lower:
                _promostandards(path, ORDER_STATUS_NS, "GetOrderStatusDetailsRequest",
                                "getOrderStatusDetails", "", user, pw, po, secrets)
            elif "ordershipmentnotification" in lower:
                _promostandards(path, OSN_NS, "GetOrderShipmentNotificationRequest",
                                "getOrderShipmentNotification", "", user, pw, po,
                                secrets)
            elif "invoice" in lower and "promostandards" in lower:
                _promostandards(path, INVOICE_NS, "GetInvoicesRequest",
                                "getInvoices", "", user, pw, po, secrets)
            elif "invoice" in lower:
                _std_invoice(path, custno, user, pw, po, secrets)
        if not live:
            print("  no order, shipment or invoice service answered; nothing to call")

    print("\nRead-only: nothing was written to SanMar or NetSuite.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
