#!/usr/bin/env python3
"""Price, stock, and delisting tracker for GitHub Actions (Shopify .js API + Daraz Playwright)."""

from __future__ import annotations

import asyncio
import csv
import html
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from zoneinfo import ZoneInfo

NTFY_TOPIC = os.getenv("NTFY_TOPIC", "").strip()
NTFY_SERVER = os.getenv("NTFY_SERVER", "https://ntfy.sh").strip().rstrip("/")
PRODUCTS_PATH = Path("products.json")
AUDIT_STATE_PATH = Path("audit_state.json")
KARACHI = ZoneInfo("Asia/Karachi")
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


class PageMetadata(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.meta: dict[str, str] = {}
        self.jsonld: list[object] = []
        self._in_jsonld = False
        self._script_parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs if k}
        t = tag.lower()
        if t == "meta":
            key = (attr_map.get("property") or attr_map.get("name") or "").lower()
            val = attr_map.get("content", "").strip()
            if key and val:
                self.meta[key] = val
        elif t == "script" and "ld+json" in attr_map.get("type", "").lower():
            self._in_jsonld = True
            self._script_parts = []

    def handle_data(self, data: str) -> None:
        if self._in_jsonld:
            self._script_parts.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "script" and self._in_jsonld:
            raw = "".join(self._script_parts).strip()
            if raw:
                try:
                    self.jsonld.append(json.loads(raw))
                except (TypeError, ValueError):
                    pass
            self._in_jsonld = False
            self._script_parts = []


def _read_products() -> list[dict]:
    products: list[dict] = []
    if PRODUCTS_PATH.exists():
        try:
            data = json.loads(PRODUCTS_PATH.read_text(encoding="utf-8"))
            if isinstance(data, list):
                products = data
        except Exception as exc:
            print(f"  WARN: Failed to read products.json: {exc}")
    if not products and os.getenv("PRODUCTS_JSON"):
        try:
            data = json.loads(os.getenv("PRODUCTS_JSON", "[]"))
            if isinstance(data, list):
                products = data
        except Exception as exc:
            print(f"  WARN: Failed to parse PRODUCTS_JSON: {exc}")
    return products


def save_products(products: list[dict]) -> None:
    PRODUCTS_PATH.write_text(
        json.dumps(products, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def _safe_history_stem(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    source = f"{parsed.netloc}_{parsed.path.strip('/')}" or parsed.netloc or "product"
    source = urllib.parse.unquote(source)
    stem = re.sub(r"[^a-zA-Z0-9]+", "_", source).strip("_").lower()
    return stem[:100] or "product"


def fmt_price(price: int | float | None) -> str:
    if price is None or price == "":
        return "N/A"
    return f"Rs. {int(price):,}"


def stock_label(in_stock: int) -> str:
    return {1: "In stock", 0: "Out of stock", -1: "Unknown"}.get(in_stock, "Unknown")


def read_stock(row: dict, default: int = -1) -> int:
    value = row.get("in_stock")
    if value is None or str(value).strip() == "":
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed in (-1, 0, 1) else default


def _price(value: object) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    cleaned = re.sub(r"[^\d.]", "", str(value).replace(",", "").strip())
    if not cleaned:
        return None
    try:
        amount = float(cleaned)
    except (TypeError, ValueError):
        return None
    if amount <= 0 or amount > 100_000_000:
        return None
    return int(round(amount))


def is_sane_price(product: dict, candidate: int | None) -> bool:
    if candidate is None or candidate <= 0:
        return False
    baseline = _price(product.get("baseline_price")) or _price(product.get("current_price")) or 0
    # Guard against USD/EUR currency-glitch prices (e.g. $60/$77 instead of Rs. 13,750/17,700)
    if baseline >= 1000 and candidate < baseline * 0.2:
        return False
    if baseline >= 100 and candidate > baseline * 10:
        return False
    return True


def is_valid_product_url(raw: str | None) -> bool:
    if not raw:
        return False
    parsed = urllib.parse.urlparse(str(raw).strip())
    host = (parsed.hostname or "").casefold()
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    if any(marker in host for marker in ("backblaze", "b2.", ".b2.")):
        return False
    return True


def extract_variant_id(product: dict) -> str:
    explicit = str(product.get("variant_id") or "").strip()
    if explicit:
        return explicit
    for key in ("variant_url", "url", "resolved_url"):
        val = str(product.get(key) or "").strip()
        if not val:
            continue
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(val).query)
        vid = (qs.get("variant", [""])[0] or "").strip()
        if vid:
            return vid
    return ""


def product_link(product: dict) -> str | None:
    valid_urls: list[tuple[str, str]] = []
    for key in ("variant_url", "url", "resolved_url"):
        val = str(product.get(key) or "").strip()
        if is_valid_product_url(val):
            valid_urls.append((key, val))
    if not valid_urls:
        return None
    # Prefer any URL that preserves a Shopify ?variant= parameter (never let a stripped resolved_url drop it)
    for _key, val in valid_urls:
        if "variant=" in val:
            return val
    by_key = dict(valid_urls)
    for key in ("variant_url", "resolved_url", "url"):
        if key in by_key:
            return by_key[key]
    return valid_urls[0][1]


def is_daraz_url(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").casefold()
    return "daraz.pk" in host


def is_shopify_product(product: dict) -> bool:
    url = product_link(product) or ""
    if is_daraz_url(url):
        return False
    if product.get("shopify"):
        return True
    return "variant=" in url or bool(product.get("variant_id"))


def visible_text_from_html(html_text: str) -> str:
    without_code = re.sub(r"<(script|style|noscript)\b[^>]*>.*?</\1>", " ", html_text, flags=re.I | re.S)
    return html.unescape(re.sub(r"<[^>]+>", " ", without_code))


def is_unavailable_product_page(body: str, title: str = "", status: int | None = None) -> bool:
    if status is not None and status in (404, 410):
        return True
    title_cf = (title or "").strip().casefold()
    if title_cf in ("error", "404", "page not found", "not found"):
        return True
    combined = f"{title}\n{body}".casefold()
    error_signals = (
        "we’re sorry, an error has occurred",
        "we're sorry, an error has occurred",
        "we seem to have lost this page",
        "lzdrwb-error-notice",
        "page not found",
        "404 not found",
        "product not found",
        "this product is no longer available",
        "sorry! this product is no longer available",
    )
    return any(signal in combined for signal in error_signals)


def load_history(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8") as file:
        return list(csv.DictReader(file))


def save_history(path: str, history: list[dict]) -> None:
    fields = [
        "timestamp",
        "price",
        "compare_at_price",
        "upcoming_sale_price",
        "upcoming_sale_days",
        "upcoming_sale_notified_date",
        "in_stock",
        "event",
    ]
    with open(path, "w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(history)


def remove_corrupt_currency_rows(product: dict, history: list[dict]) -> tuple[list[dict], int]:
    """Strip obvious foreign-currency glitch rows (e.g., $60/$77 logged as PKR on Republic Womenswear)."""
    baseline = _price(product.get("baseline_price")) or 0
    if baseline < 2000:
        return history, 0
    min_ok = baseline * 0.15
    cleaned: list[dict] = []
    removed = 0
    for row in history:
        row_price = _price(row.get("price"))
        if row_price is not None and row_price < min_ok:
            removed += 1
            continue
        cleaned.append(row)
    return cleaned, removed


def compute_lowest_valid_price(product: dict, history: list[dict], fallback: int | None) -> int | None:
    baseline = _price(product.get("baseline_price")) or fallback or 0
    min_ok = baseline * 0.2 if baseline >= 1000 else 0
    valid_prices: list[int] = []
    for row in history:
        ev = str(row.get("event") or "")
        if "unreliable" in ev or "rejected_price" in ev:
            continue
        p = _price(row.get("price"))
        if p is not None and p >= min_ok:
            valid_prices.append(p)
    if fallback is not None and fallback >= min_ok:
        valid_prices.append(fallback)
    return min(valid_prices) if valid_prices else fallback


def notify(
    title: str,
    message: str,
    tags: str,
    product_url: str | None = None,
    lowest_price: int | None = None,
    dry_run: bool = False,
) -> bool:
    if dry_run:
        print(f"    [DRY-RUN NOTIFY] {title} | {message.splitlines()[0]}")
        return True
    if not NTFY_TOPIC:
        return False

    parsed_server = urllib.parse.urlparse(NTFY_SERVER or "https://ntfy.sh")
    host = parsed_server.netloc or "ntfy.sh"
    use_https = parsed_server.scheme != "http"
    conn_cls = http.client.HTTPSConnection if use_https else http.client.HTTPConnection
    conn = conn_cls(host, timeout=30)

    headers = {
        "Title": title.encode("utf-8"),
        "Tags": tags,
        "Content-Type": "text/plain; charset=utf-8",
    }
    low_val = _price(lowest_price)
    if low_val is not None:
        message = f"{message}\nLowest ever price: {fmt_price(low_val)}"
    url_to_use = product_link({"url": product_url}) if product_url else None
    if url_to_use:
        message = f"{message}\n\nProduct link: {url_to_use}"
        headers["Click"] = url_to_use
    try:
        conn.request("POST", f"/{NTFY_TOPIC.strip('/')}", body=message.encode("utf-8"), headers=headers)
        resp = conn.getresponse()
        resp.read()
        ok = 200 <= resp.status < 300
        if not ok:
            print(f"    WARN: ntfy returned HTTP {resp.status}")
        return ok
    except Exception as exc:
        print(f"    WARN: ntfy failed: {exc}")
        return False
    finally:
        conn.close()


def _extract_ld_offer(jsonld_items: list[object], require_pkr_when_high: bool) -> tuple[int | None, int | None, int | None]:
    """Return (price, compare_at_price, in_stock_or_none) from JSON-LD Product schema."""

    def walk(node: object):
        if isinstance(node, dict):
            yield node
            for v in node.values():
                if isinstance(v, (dict, list)):
                    yield from walk(v)
        elif isinstance(node, list):
            for item in node:
                yield from walk(item)

    for item in walk(jsonld_items):
        if str(item.get("@type") or "").casefold() != "product":
            continue
        offers = item.get("offers")
        offer_list = offers if isinstance(offers, list) else ([offers] if isinstance(offers, dict) else [])
        for offer in offer_list:
            if not isinstance(offer, dict):
                continue
            currency = str(offer.get("priceCurrency") or "").strip().upper()
            if require_pkr_when_high and currency and currency != "PKR":
                continue
            price = _price(offer.get("price") or offer.get("lowPrice"))
            high_price = _price(offer.get("highPrice"))
            avail = str(offer.get("availability") or "").casefold()
            in_stock: int | None = None
            if any(k in avail for k in ("outofstock", "soldout", "discontinued", "unavailable")):
                in_stock = 0
            elif "instock" in avail:
                in_stock = 1
            if price is not None or in_stock is not None:
                return price, high_price if high_price and price and high_price > price else None, in_stock
    return None, None, None


def resolve_daraz_shortlink(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").casefold()
    if "s.daraz.pk" not in host and "/s." not in url:
        return url
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": BROWSER_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            final_url = resp.geturl() or url
            if "daraz.pk/products/" in final_url:
                return final_url
            body = resp.read().decode("utf-8", errors="ignore")
            m = (
                re.search(r'<link[^>]*rel=["\']origin["\'][^>]*href=["\']([^"\']+)["\']', body, re.I)
                or re.search(r"REDIRECTURL\s*=\s*new\s*URL\(['\"]([^'\"]+)['\"]\)", body, re.I)
                or re.search(r'href=["\'](https://(?:www\.)?daraz\.pk/products/[^"\']+)["\']', body, re.I)
            )
            if m and m.group(1):
                return m.group(1)
            return final_url
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            return ""
        return url
    except Exception:
        return url


def fetch_shopify_product(product: dict) -> dict:
    raw_url = product_link(product)
    if not raw_url:
        return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}

    parsed = urllib.parse.urlparse(raw_url)
    clean_path = parsed.path.rstrip("/")
    if not clean_path or "/products/" not in clean_path:
        return {"valid": False, "reason": "Not a Shopify product path"}

    wanted_vid = extract_variant_id(product)
    js_url = f"{parsed.scheme}://{parsed.netloc}{clean_path}.js"

    req = urllib.request.Request(
        js_url,
        headers={
            "User-Agent": BROWSER_UA,
            "Accept": "application/json,text/javascript,*/*;q=0.1",
            "Accept-Language": "en-PK,en;q=0.9",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            # Headless Shopify storefronts (e.g. cougar.com.pk) disable /products/<handle>.js while
            # serving live HTML with JSON-LD Product schema. Verify the HTML page before marking delisted!
            html_url = f"{parsed.scheme}://{parsed.netloc}{clean_path}"
            try:
                html_req = urllib.request.Request(
                    html_url,
                    headers={
                        "User-Agent": BROWSER_UA,
                        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                        "Accept-Language": "en-PK,en;q=0.9",
                    },
                )
                with urllib.request.urlopen(html_req, timeout=20) as hresp:
                    final_html_url = hresp.geturl() or html_url
                    html_text = hresp.read().decode("utf-8", errors="replace")
                # If a removed product redirects to the homepage or a collection (no longer /products/...), it IS delisted
                if "/products/" not in urllib.parse.urlparse(final_html_url).path:
                    return {
                        "valid": True,
                        "delisted": True,
                        "status": "Product delisted",
                        "in_stock": 0,
                        "price": None,
                        "compare_at_price": None,
                    }
                metadata = PageMetadata()
                metadata.feed(html_text)
                vis_text = visible_text_from_html(html_text)
                page_title = metadata.meta.get("og:title") or ""
                if not is_unavailable_product_page(vis_text, page_title, hresp.status):
                    ld_price, ld_cmp, ld_stock = _extract_ld_offer(metadata.jsonld, require_pkr_when_high=True)
                    if ld_price is not None and is_sane_price(product, ld_price):
                        return {
                            "valid": True,
                            "delisted": False,
                            "price": ld_price,
                            "compare_at_price": ld_cmp,
                            "in_stock": ld_stock,
                            "name": page_title or product.get("name"),
                            "source": "html_jsonld",
                        }
                    return {"valid": False, "reason": "Shopify .js 404 but HTML page is live 200 (avoiding false delisted)"}
            except urllib.error.HTTPError as herr:
                if herr.code not in (404, 410):
                    return {"valid": False, "reason": f"Shopify .js 404 and HTML HTTP {herr.code}"}
            except Exception as hexc:
                return {"valid": False, "reason": f"Shopify .js 404 and HTML check failed: {hexc}"}

            return {
                "valid": True,
                "delisted": True,
                "status": "Product delisted",
                "in_stock": 0,
                "price": None,
                "compare_at_price": None,
            }
        return {"valid": False, "reason": f"Shopify HTTP {err.code}"}
    except Exception as exc:
        return {"valid": False, "reason": f"Shopify error: {exc}"}

    variants = data.get("variants") or []
    if not isinstance(variants, list) or not variants:
        return {
            "valid": True,
            "delisted": True,
            "status": "Product delisted",
            "in_stock": 0,
            "price": None,
            "compare_at_price": None,
        }

    chosen = None
    if wanted_vid:
        chosen = next((v for v in variants if str(v.get("id")) == wanted_vid), None)
        if chosen is None:
            return {
                "valid": True,
                "delisted": False,
                "in_stock": 0,
                "price": _price(product.get("current_price")),
                "compare_at_price": _price(product.get("compare_at_price")),
                "reason": f"Variant {wanted_vid} missing",
            }
    else:
        chosen = variants[0]

    raw_cents = chosen.get("price")
    price_pkr = int(round(float(raw_cents) / 100.0)) if raw_cents is not None else None
    raw_cmp = chosen.get("compare_at_price")
    cmp_pkr = int(round(float(raw_cmp) / 100.0)) if raw_cmp is not None and float(raw_cmp) > 0 else None

    if price_pkr is not None and not is_sane_price(product, price_pkr):
        return {"valid": False, "reason": f"Rejected implausible Shopify price Rs. {price_pkr}"}

    if wanted_vid:
        avail = bool(chosen.get("available")) if "available" in chosen else bool(data.get("available", False))
    else:
        avail = bool(data.get("available")) if "available" in data else any(bool(v.get("available")) for v in variants)

    result = {
        "valid": True,
        "delisted": False,
        "price": price_pkr,
        "compare_at_price": cmp_pkr if cmp_pkr and price_pkr and cmp_pkr >= price_pkr else None,
        "in_stock": 1 if avail else 0,
        "name": data.get("title") or product.get("name"),
        "source": "shopify_js",
    }
    if wanted_vid:
        result["variant_id"] = wanted_vid
        result["variant_url"] = f"{parsed.scheme}://{parsed.netloc}{clean_path}?variant={wanted_vid}"
    return result


async def fetch_daraz_product(page, product: dict) -> dict:
    raw_url = str(product.get("resolved_url") or product.get("variant_url") or product.get("url") or "").strip()
    if not is_valid_product_url(raw_url):
        return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}

    target_url = resolve_daraz_shortlink(raw_url)
    if not target_url or not is_valid_product_url(target_url):
        return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}

    response_status: int | None = None
    html_text = ""
    for attempt in range(2):
        try:
            response = await page.goto(target_url, wait_until="domcontentloaded", timeout=60_000)
            response_status = response.status if response else None
            if response_status in (404, 410):
                return {
                    "valid": True,
                    "delisted": True,
                    "status": "Product delisted",
                    "in_stock": 0,
                    "price": None,
                    "resolved_url": target_url,
                }
            try:
                await page.wait_for_selector(
                    ".pdp-product-price, #module_product_price_1, .lzdrwb-error-notice, .pdp-mod-product-info-section",
                    timeout=8_000,
                )
            except Exception:
                pass
            try:
                await page.wait_for_load_state("networkidle", timeout=5_000)
            except Exception:
                pass
            html_text = await page.content()
            break
        except Exception as exc:
            if attempt == 1:
                return {"valid": False, "reason": f"Daraz load error: {exc}"}
            await asyncio.sleep(2)

    try:
        body_text = (await page.inner_text("body")) or ""
    except Exception:
        body_text = visible_text_from_html(html_text)
    metadata = PageMetadata()
    metadata.feed(html_text)
    try:
        title = (await page.title()) or ""
    except Exception:
        title = metadata.meta.get("og:title", "")

    if "lzdrwb-error-notice" in html_text.casefold() or is_unavailable_product_page(body_text, title, response_status):
        return {
            "valid": True,
            "delisted": True,
            "status": "Product delisted",
            "in_stock": 0,
            "price": None,
            "resolved_url": target_url,
        }

    # Extract strictly from Daraz's main PDP DOM / __moduleData__ — NEVER from "Just For You",
    # NEVER from sku.quantity.limit.max (always 5 even when OOS), and NEVER from JSON-LD availability
    # (Daraz hardcodes schema.org/InStock even on out-of-stock pages).
    async def read_daraz_snapshot() -> dict:
        return await page.evaluate(
            """() => {
                const pickText = (selectors) => {
                    for (const sel of selectors) {
                        const el = document.querySelector(sel);
                        if (el && el.textContent && el.textContent.trim()) {
                            return el.textContent.trim();
                        }
                    }
                    return '';
                };

                const saleText = pickText([
                    '#module_product_price_1 .pdp-price_type_normal',
                    '.pdp-product-price .pdp-price_type_normal',
                    '[data-spm="product_price"] .pdp-price_type_normal',
                    '.pdp-price_color_orange'
                ]);
                const origText = pickText([
                    '#module_product_price_1 .pdp-price_type_deleted',
                    '.pdp-product-price .pdp-price_type_deleted',
                    '[data-spm="product_price"] .pdp-price_type_deleted'
                ]);

                let modSale = null;
                let modOrig = null;
                let modStock = null;
                let modOpDisabled = false;
                let modOpText = '';
                try {
                    const fields = window.__moduleData__?.data?.root?.fields;
                    const skuInfos = fields?.skuInfos;
                    if (skuInfos && typeof skuInfos === 'object') {
                        const keys = Object.keys(skuInfos).filter(k => k !== '0');
                        const chosenKey = fields?.core?.skuId || keys[0] || '0';
                        const sku = skuInfos[chosenKey] || skuInfos[keys[0]] || skuInfos['0'];
                        if (sku?.price?.salePrice?.value != null) modSale = sku.price.salePrice.value;
                        if (sku?.price?.originalPrice?.value != null) modOrig = sku.price.originalPrice.value;
                        // Only trust explicit numeric sku.stock — NEVER sku.quantity.limit.max (per-order cap, always ~5 even when OOS!)
                        if (typeof sku?.stock === 'number') modStock = sku.stock;
                        if (sku?.quantity?.limit?.max === 0) modStock = 0;
                        if (sku?.operation && typeof sku.operation === 'object') {
                            modOpDisabled = Boolean(sku.operation.disable);
                            modOpText = String(sku.operation.text || '').toLowerCase();
                        }
                    }
                } catch {}

                // Gather text from ALL matching PDP action/quantity/info containers (querySelectorAll, not querySelector!)
                const containerEls = Array.from(document.querySelectorAll(
                    '#module_add_to_cart, .pdp-cart-concern, #module_quantity-input, .quantity-content-warning, ' +
                    '.pdp-mod-product-info-section, .pdp-mod-product-badge-wrapper, .pdp-mod-product-price-section, ' +
                    '#module_product_price_1, .add-to-cart-buy-now-btn'
                ));
                const combinedActionText = containerEls
                    .map(el => (el.innerText || el.textContent || '').toLowerCase())
                    .join(' \\n ');

                // Restrict buy button checks strictly to the main cart/action area
                const buyButtons = Array.from(document.querySelectorAll(
                    '#module_add_to_cart button, .pdp-cart-concern button, .add-to-cart-buy-now-btn button'
                ));
                let hasActiveBuyBtn = false;
                let hasDisabledBuyBtn = false;
                let hasOosButtonText = false;
                const btnTexts = [];
                for (const btn of buyButtons) {
                    const txt = (btn.textContent || '').trim().toLowerCase();
                    btnTexts.push(txt);
                    const cs = window.getComputedStyle(btn);
                    const isVisuallyDisabled =
                        cs.pointerEvents === 'none' ||
                        cs.cursor === 'not-allowed' ||
                        parseFloat(cs.opacity || '1') < 0.7;
                    const disabled =
                        btn.disabled ||
                        btn.getAttribute('aria-disabled') === 'true' ||
                        btn.classList.contains('disabled') ||
                        btn.classList.contains('pdp-button_disabled') ||
                        isVisuallyDisabled;
                    if (
                        txt.includes('out of stock') ||
                        txt.includes('sold out') ||
                        txt.includes('wishlist') ||
                        txt.includes('notify') ||
                        txt.includes('unavailable')
                    ) {
                        hasOosButtonText = true;
                    } else if (txt.includes('add to cart') || txt.includes('buy now')) {
                        if (disabled) hasDisabledBuyBtn = true;
                        else hasActiveBuyBtn = true;
                    }
                }

                const oosPatterns = [
                    'out of stock',
                    'out-of-stock',
                    'sold out',
                    'currently unavailable',
                    'no longer available',
                    'not available',
                    'notify me',
                    'add to wishlist',
                    'item is unavailable',
                    'only 0 left'
                ];
                const hasOosSignal =
                    hasOosButtonText ||
                    modOpDisabled ||
                    oosPatterns.some(p => modOpText.includes(p)) ||
                    oosPatterns.some(p => combinedActionText.includes(p));

                const hasCartModule = Boolean(
                    document.querySelector('#module_add_to_cart, .pdp-cart-concern, .add-to-cart-buy-now-btn')
                );
                const hasPdpRoot = Boolean(
                    document.querySelector('.pdp-block, #module_product_title_1, #module_product_price_1, .pdp-mod-product-info-section')
                );

                return {
                    hasPdpRoot,
                    hasCartModule,
                    saleText,
                    origText,
                    modSale,
                    modOrig,
                    modStock,
                    modOpDisabled,
                    modOpText,
                    hasActiveBuyBtn,
                    hasDisabledBuyBtn,
                    hasOosSignal,
                    btnTexts
                };
            }"""
        )

    def evaluate_daraz_stock(info: dict) -> tuple[int | None, str]:
        if info.get("hasOosSignal"):
            return 0, "oos_signal"
        mod_stock = info.get("modStock")
        if isinstance(mod_stock, (int, float)):
            if mod_stock <= 0:
                return 0, f"mod_stock={mod_stock}"
        if info.get("hasDisabledBuyBtn") and not info.get("hasActiveBuyBtn"):
            return 0, "disabled_buy_btn"
        if info.get("hasActiveBuyBtn") and info.get("hasCartModule"):
            if isinstance(mod_stock, (int, float)) and mod_stock <= 0:
                return 0, f"mod_stock={mod_stock}"
            return 1, "active_buy_btn"
        # Do NOT fall back to JSON-LD availability or sku.quantity.limit.max on Daraz!
        return None, "unverified_stock"

    # Let client-side stock/out-of-stock hydration finish before reading
    await asyncio.sleep(1.5)
    dom_info = await read_daraz_snapshot()
    in_stock, stock_reason = evaluate_daraz_stock(dom_info)

    # Anti-flap guard: before trusting an in_stock=1 reading on a previously Out-of-Stock Daraz item,
    # wait briefly and verify once more so unhydrated frames never trigger false "Back in Stock" alerts.
    prev_was_oos = (not product.get("delisted")) and int(product.get("in_stock", 0) or 0) == 0
    if in_stock == 1 and prev_was_oos:
        await asyncio.sleep(2.5)
        try:
            await page.wait_for_load_state("networkidle", timeout=4_000)
        except Exception:
            pass
        recheck_info = await read_daraz_snapshot()
        recheck_stock, recheck_reason = evaluate_daraz_stock(recheck_info)
        if recheck_stock == 0:
            dom_info = recheck_info
            in_stock = 0
            stock_reason = f"recheck_{recheck_reason}"
        elif recheck_stock != 1:
            in_stock = None
            stock_reason = f"recheck_{recheck_reason}"

    ld_price, ld_cmp, _ld_stock_ignored = _extract_ld_offer(metadata.jsonld, require_pkr_when_high=True)
    price = _price(dom_info.get("modSale")) or _price(dom_info.get("saleText")) or ld_price
    compare_at = _price(dom_info.get("modOrig")) or _price(dom_info.get("origText")) or ld_cmp

    if price is None and not dom_info.get("hasPdpRoot"):
        return {"valid": False, "reason": "PDP container not rendered (avoiding random card scrape)"}

    if price is not None and not is_sane_price(product, price):
        return {"valid": False, "reason": f"Rejected implausible Daraz price Rs. {price}"}

    if price is None and in_stock is None:
        return {"valid": False, "reason": "Could not verify Daraz price or stock"}

    return {
        "valid": True,
        "delisted": False,
        "price": price,
        "compare_at_price": compare_at if compare_at and price and compare_at >= price else None,
        "in_stock": in_stock,
        "stock_reason": stock_reason,
        "resolved_url": target_url,
        "source": "daraz_pdp",
    }


async def fetch_generic_product(page, product: dict) -> dict:
    target_url = product_link(product)
    if not target_url:
        return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}

    response_status: int | None = None
    html_text = ""
    try:
        response = await page.goto(target_url, wait_until="domcontentloaded", timeout=60_000)
        response_status = response.status if response else None
        if response_status in (404, 410):
            return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}
        try:
            await page.wait_for_load_state("networkidle", timeout=6_000)
        except Exception:
            pass
        html_text = await page.content()
    except Exception as exc:
        return {"valid": False, "reason": f"Generic load error: {exc}"}

    try:
        body_text = (await page.inner_text("body")) or ""
    except Exception:
        body_text = visible_text_from_html(html_text)
    metadata = PageMetadata()
    metadata.feed(html_text)
    title = metadata.meta.get("og:title") or ""
    if is_unavailable_product_page(body_text, title, response_status):
        return {"valid": True, "delisted": True, "status": "Product delisted", "in_stock": 0, "price": None}

    price, compare_at, in_stock = _extract_ld_offer(metadata.jsonld, require_pkr_when_high=True)
    meta_currency = (
        metadata.meta.get("product:price:currency") or metadata.meta.get("og:price:currency") or ""
    ).strip().upper()
    if price is None and (not meta_currency or meta_currency == "PKR"):
        for key in ("product:price:amount", "og:price:amount"):
            if metadata.meta.get(key):
                price = _price(metadata.meta[key])
                if price:
                    break

    if price is None or not is_sane_price(product, price):
        return {"valid": False, "reason": "No verified PKR price found"}

    return {
        "valid": True,
        "delisted": False,
        "price": price,
        "compare_at_price": compare_at,
        "in_stock": in_stock,
        "source": "generic_meta",
    }


def maybe_add_product_from_env(products: list[dict], timestamp: str) -> None:
    raw = os.getenv("ADD_PRODUCT_JSON", "").strip()
    if not raw:
        return
    try:
        if raw.startswith("{"):
            new_item = json.loads(raw)
            if isinstance(new_item, dict) and new_item.get("url"):
                if not any(p.get("url") == new_item["url"] for p in products):
                    new_item.setdefault("history_file", f"{_safe_history_stem(new_item['url'])}_history.csv")
                    new_item.setdefault("last_checked_at", timestamp)
                    products.append(new_item)
                    print(f"  + Added product from ADD_PRODUCT_JSON: {new_item.get('name') or new_item['url']}")
        elif is_valid_product_url(raw):
            if not any(p.get("url") == raw for p in products):
                products.append({
                    "name": urllib.parse.urlparse(raw).hostname or "Tracked Product",
                    "url": raw,
                    "history_file": f"{_safe_history_stem(raw)}_history.csv",
                    "last_checked_at": timestamp,
                })
                print(f"  + Added product URL from ADD_PRODUCT_JSON: {raw}")
    except Exception as exc:
        print(f"  WARN: Invalid ADD_PRODUCT_JSON ignored: {exc}")


def update_audit_state_if_due(now_dt: datetime) -> None:
    pkt_now = now_dt.astimezone(KARACHI)
    if pkt_now.hour < 9:
        return
    today_str = pkt_now.strftime("%Y-%m-%d")
    current_date = ""
    if AUDIT_STATE_PATH.exists():
        try:
            current_date = str(json.loads(AUDIT_STATE_PATH.read_text(encoding="utf-8")).get("last_completed_local_date") or "")
        except Exception:
            current_date = ""
    if current_date != today_str:
        AUDIT_STATE_PATH.write_text(
            json.dumps(
                {
                    "last_completed_local_date": today_str,
                    "last_completed_at": now_dt.strftime("%Y-%m-%d %H:%M UTC"),
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )


def process_product_result(
    product: dict,
    data: dict,
    timestamp: str,
    pkt_stamp: str,
    dry_run: bool = False,
) -> tuple[bool, bool]:
    """Apply fetch result to product & CSV history. Returns (history_changed, notified)."""
    name = str(product.get("name") or "Tracked Product")
    link = product_link(product)
    history_file = product.get("history_file") or f"{_safe_history_stem(link or name)}_history.csv"
    product["history_file"] = history_file

    history = load_history(history_file)
    history, removed_corrupt = remove_corrupt_currency_rows(product, history)
    if removed_corrupt > 0 and not dry_run:
        print(f"    Cleaned {removed_corrupt} corrupt currency-glitch row(s) from {history_file}")
        save_history(history_file, history)

    if not data.get("valid"):
        reason = data.get("reason") or "Fetch failed"
        print(f"  [SKIP] {name[:48]} -> {reason}")
        return False, False

    if data.get("resolved_url") and is_valid_product_url(data["resolved_url"]) and is_daraz_url(data["resolved_url"]):
        product["resolved_url"] = data["resolved_url"]
    if data.get("variant_id"):
        vid = str(data["variant_id"]).strip()
        vurl = str(data.get("variant_url") or "").strip()
        if not str(product.get("variant_id") or "").strip():
            product["variant_id"] = vid
        if vurl and not str(product.get("variant_url") or "").strip():
            product["variant_url"] = vurl
        if vurl and product.get("resolved_url") and "variant=" not in str(product.get("resolved_url")):
            product["resolved_url"] = vurl

    prev_delisted = bool(product.get("delisted") or product.get("status") == "Product delisted")
    prev_price = _price(product.get("current_price")) or _price(product.get("baseline_price"))
    raw_prev_stock = product.get("in_stock")
    if prev_delisted:
        prev_stock = 0
    elif raw_prev_stock == -1 or str(raw_prev_stock).strip() == "-1":
        prev_stock = -1
    else:
        prev_stock = 1 if int(raw_prev_stock or 0) > 0 else 0

    is_delisted = bool(data.get("delisted"))
    new_price = _price(data.get("price"))
    new_cmp = _price(data.get("compare_at_price"))
    raw_stock = data.get("in_stock")
    new_stock = 0 if is_delisted else (int(raw_stock) if raw_stock in (0, 1) else prev_stock)

    product["last_checked_at"] = timestamp
    if is_delisted:
        product["delisted"] = True
        product["status"] = "Product delisted"
        product["in_stock"] = 0
        if not product.get("delisted_at"):
            prev_delisted_row = next(
                (r for r in reversed(history) if "delisted" in str(r.get("event") or "").lower() and r.get("timestamp")),
                None,
            )
            product["delisted_at"] = (
                prev_delisted_row["timestamp"] if prev_delisted_row else timestamp
            )
    else:
        product["delisted"] = False
        product.pop("delisted_at", None)
        product["status"] = "In Stock" if new_stock > 0 else "Out of Stock"
        product["in_stock"] = new_stock
        if new_price is not None:
            product["current_price"] = new_price
            product["compare_at_price"] = new_cmp
            if not _price(product.get("baseline_price")):
                product["baseline_price"] = new_price
        elif new_cmp is not None:
            product["compare_at_price"] = new_cmp

    lowest_price = compute_lowest_valid_price(
        product,
        history,
        new_price if (not is_delisted and new_price is not None) else prev_price,
    )
    if lowest_price is not None:
        product["lowest_price"] = lowest_price

    # Find last reliable history entry
    last_reliable = next(
        (
            r for r in reversed(history)
            if str(r.get("price") or "").strip()
            and "unreliable" not in str(r.get("event") or "")
            and "rejected_price" not in str(r.get("event") or "")
        ),
        None,
    )
    last_csv_price = _price(last_reliable.get("price")) if last_reliable else None
    last_csv_stock = read_stock(last_reliable, default=prev_stock) if last_reliable else prev_stock
    last_csv_event = str(last_reliable.get("event") or "") if last_reliable else ""

    events: list[str] = []
    notified = False
    has_prior_history = len(history) > 0

    if not has_prior_history:
        if new_price is not None or prev_price is not None:
            events.append("baseline")
    elif is_delisted:
        if not prev_delisted and "delisted" not in last_csv_event:
            events.append("delisted")
            msg = f"Last price: {fmt_price(prev_price)}"
            notified = notify(
                f"🚫 {name} has been delisted.",
                msg,
                "warning,no_entry",
                link,
                lowest_price,
                dry_run=dry_run,
            )
    else:
        if prev_delisted:
            events.append("restock" if new_stock == 1 else "relisted")
            msg = (
                f"Current price: {fmt_price(new_price or prev_price)}\n"
                f"Availability: {stock_label(new_stock)}"
            )
            notified = notify(
                f"🔄 {name} is back online!",
                msg,
                "arrows_counterclockwise",
                link,
                lowest_price,
                dry_run=dry_run,
            )

        if new_price is not None and last_csv_price is not None and new_price != last_csv_price:
            is_drop = new_price < last_csv_price
            is_atl = is_drop and lowest_price is not None and new_price <= lowest_price
            events.append("price_change")
            if is_atl:
                events.append("all_time_low")
            if is_atl:
                title = f"🔥🏆 ALL-TIME LOW: {name}"
                tags = "tada,money_with_wings,fire"
            elif is_drop:
                title = f"📉 {name}"
                tags = "chart_with_downwards_trend"
            else:
                title = f"📈 {name}"
                tags = "chart_with_upwards_trend"
            msg_lines = [f"{fmt_price(last_csv_price)} -> {fmt_price(new_price)}"]
            if new_cmp is not None and new_cmp > new_price:
                msg_lines.append(f"Sale/list price: {fmt_price(new_cmp)}")
            msg_lines.append(f"Availability: {stock_label(new_stock)}")
            msg = "\n".join(msg_lines)
            notified = notify(title, msg, tags, link, lowest_price, dry_run=dry_run) or notified

        if not prev_delisted and new_stock in (0, 1) and new_stock != last_csv_stock:
            if new_stock == 1:
                events.append("restock")
                msg = f"Current price: {fmt_price(new_price or prev_price)}"
                notified = notify(
                    f"✅ {name} is back in stock!",
                    msg,
                    "white_check_mark,bell",
                    link,
                    lowest_price,
                    dry_run=dry_run,
                ) or notified
            else:
                events.append("out_of_stock")
                msg = f"Current price: {fmt_price(new_price or prev_price)}"
                notified = notify(
                    f"🚨 {name} is no longer available.",
                    msg,
                    "rotating_light,warning",
                    link,
                    lowest_price,
                    dry_run=dry_run,
                ) or notified

    state_tag = "DELISTED" if is_delisted else ("IN_STOCK" if new_stock == 1 else "OUT")
    reason_suffix = f" [{data['stock_reason']}]" if data.get("stock_reason") else ""
    price_disp = fmt_price(new_price if new_price is not None else prev_price)
    if events:
        event_str = ";".join(events)
        row_price = (prev_price if is_delisted else (new_price if new_price is not None else prev_price))
        print(f"  [CHANGED:{event_str}] {name[:42]} -> {price_disp} ({state_tag}){reason_suffix}")
        if not dry_run:
            history.append({
                "timestamp": timestamp,
                "price": "" if row_price is None else row_price,
                "compare_at_price": "" if new_cmp is None else new_cmp,
                "upcoming_sale_price": "",
                "upcoming_sale_days": "",
                "upcoming_sale_notified_date": str(product.get("upcoming_sale_notified_date") or ""),
                "in_stock": new_stock,
                "event": event_str,
            })
            save_history(history_file, history)
            product["last_change_at"] = timestamp
            product["last_change_event"] = events[0]
        return True, notified

    print(f"  [OK] {name[:48]} -> {price_disp} ({state_tag}){reason_suffix}")
    return False, False


async def main() -> None:
    dry_run = "--dry-run" in sys.argv
    now_dt = datetime.now(timezone.utc)
    timestamp = now_dt.strftime("%Y-%m-%d %H:%M UTC")
    pkt_stamp = now_dt.astimezone(KARACHI).strftime("%a %b %d %H:%M:%S GMT+05:00 %Y")

    products = _read_products()
    if not dry_run:
        maybe_add_product_from_env(products, timestamp)
    print(f"[{timestamp}] Checking {len(products)} product(s){' [DRY-RUN]' if dry_run else ''} | ntfy={'ON' if NTFY_TOPIC else 'OFF'}")

    changes_count = 0
    notif_count = 0
    browser_products = [p for p in products if not is_shopify_product(p)]

    # 1. Check Shopify products cleanly via .js API (exact PKR & variant stock)
    for product in products:
        if not is_shopify_product(product):
            continue
        data = fetch_shopify_product(product)
        changed, sent = process_product_result(product, data, timestamp, pkt_stamp, dry_run=dry_run)
        if changed:
            changes_count += 1
        if sent:
            notif_count += 1

    # 2. Check Daraz & generic products via Playwright Chromium
    if browser_products:
        from playwright.async_api import async_playwright

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(args=["--no-sandbox", "--disable-setuid-sandbox"])
            context = await browser.new_context(
                user_agent=BROWSER_UA,
                locale="en-PK",
                timezone_id="Asia/Karachi",
            )
            page = await context.new_page()

            for product in browser_products:
                url = product_link(product) or ""
                try:
                    if is_daraz_url(url):
                        data = await fetch_daraz_product(page, product)
                    else:
                        data = await fetch_generic_product(page, product)
                except Exception as exc:
                    data = {"valid": False, "reason": str(exc)}
                changed, sent = process_product_result(product, data, timestamp, pkt_stamp, dry_run=dry_run)
                if changed:
                    changes_count += 1
                if sent:
                    notif_count += 1

            await browser.close()

    if not dry_run:
        save_products(products)
        update_audit_state_if_due(now_dt)

    print(f"  Completed: {len(products)} checked, {changes_count} changed, {notif_count} notified.")


if __name__ == "__main__":
    asyncio.run(main())
