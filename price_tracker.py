#!/usr/bin/env python3
"""Price and stock tracker for GitHub Actions using Playwright."""

from __future__ import annotations

import asyncio
import csv
import html
import json
import os
import re
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from zoneinfo import ZoneInfo

NTFY_TOPIC = os.getenv("NTFY_TOPIC", "")
PRODUCTS_PATH = Path("products.json")
AUDIT_STATE_PATH = Path("audit_state.json")
KARACHI = ZoneInfo("Asia/Karachi")

PROMO_KEYWORDS = re.compile(
    r"\b(?:save\s+rs\.?|rs\.?\s*\d+\s*off|discount|cashback|free\s+delivery|voucher|coupon|deal of the day)\b",
    re.I,
)


class PageMetadata(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta = {}
        self.jsonld = []
        self._in_jsonld = False
        self._script_parts = []

    def handle_starttag(self, tag, attrs):
        attrs = {key.lower(): value for key, value in attrs if key}
        if tag.lower() == "meta":
            key = (attrs.get("property") or attrs.get("name") or "").lower()
            if key and attrs.get("content"):
                self.meta[key] = attrs["content"].strip()
        elif tag.lower() == "script" and "ld+json" in (attrs.get("type") or "").lower():
            self._in_jsonld = True
            self._script_parts = []

    def handle_data(self, data):
        if self._in_jsonld:
            self._script_parts.append(data)

    def handle_endtag(self, tag):
        if tag.lower() == "script" and self._in_jsonld:
            raw = "".join(self._script_parts).strip()
            if raw:
                try:
                    self.jsonld.append(json.loads(raw))
                except (TypeError, ValueError):
                    pass
            self._in_jsonld = False
            self._script_parts = []


def _read_products():
    products = []
    if PRODUCTS_PATH.exists():
        try:
            data = json.loads(PRODUCTS_PATH.read_text(encoding="utf-8"))
            if isinstance(data, list):
                products = data
        except Exception as exc:
            print(f"  ⚠ Failed to read cached products.json: {exc}")
    if not products and os.getenv("PRODUCTS_JSON"):
        try:
            data = json.loads(os.getenv("PRODUCTS_JSON", "[]"))
            if isinstance(data, list):
                products = data
        except Exception as exc:
            print(f"  ⚠ Failed to parse PRODUCTS_JSON: {exc}")
    return products


def _safe_history_stem(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    source = f"{parsed.netloc}_{parsed.path.strip('/')}" or parsed.netloc or "product"
    source = urllib.parse.unquote(source)
    stem = re.sub(r"[^a-zA-Z0-9]+", "_", source).strip("_").lower()
    return (stem[:100] or "product")


def fmt_price(price):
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


def availability_line(in_stock: int) -> str:
    return f"\nAvailability: {stock_label(in_stock)}"


def is_unavailable_product_page(body: str, title: str = "", status: int | None = None) -> bool:
    if status is not None and status >= 400:
        return True
    combined = f"{title}\n{body}".casefold()
    error_signals = (
        "we’re sorry, an error has occurred",
        "we're sorry, an error has occurred",
        "we seem to have lost this page",
        "page not found",
        "404 not found",
        "product not found",
    )
    return any(signal in combined for signal in error_signals)


def _price(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        amount = float(str(value).replace(",", "").strip())
    except (TypeError, ValueError):
        return None
    if amount <= 0 or amount > 100_000_000:
        return None
    return int(round(amount))


def load_history(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8") as file:
        return list(csv.DictReader(file))


def save_history(path: str, history: list[dict]):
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


def should_log_history_entry(
    last_reliable: dict | None,
    price: int | None,
    in_stock: int,
    last_price: int | None,
    last_stock: int,
) -> bool:
    if price is None:
        return False
    if last_reliable is None:
        return True
    if last_price is None or price != last_price:
        return True
    if in_stock in (0, 1) and in_stock != last_stock:
        return True
    return False


def save_products(products):
    PRODUCTS_PATH.write_text(json.dumps(products, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def product_link(product: dict) -> str | None:
    raw = str(product.get("url") or "").strip()
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").casefold()
    if parsed.scheme not in ("http", "https") or not parsed.netloc or any(
        marker in host for marker in ("backblaze", "b2.", ".b2.")
    ):
        return None
    return raw


def notify(title, message, tags, product_url=None, lowest_price=None):
    import http.client

    if not NTFY_TOPIC:
        return
    conn = http.client.HTTPSConnection("ntfy.sh", timeout=30)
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
        conn.request("POST", f"/{NTFY_TOPIC}", body=message.encode("utf-8"), headers=headers)
        response = conn.getresponse()
        response.read()
    except Exception as exc:
        print(f"  ⚠ ntfy failed: {exc}")
    finally:
        conn.close()


async def fetch_product(page, product: dict) -> dict:
    target_url = product.get("variant_url") or product.get("resolved_url") or product.get("url")
    response_status = None
    html_text = ""
    for _ in range(3):
        try:
            response = await page.goto(target_url, wait_until="domcontentloaded", timeout=90_000)
            response_status = response.status if response else None
            try:
                await page.wait_for_load_state("networkidle", timeout=8_000)
            except Exception:
                pass
            html_text = await page.content()
            break
        except Exception as exc:
            last_error = exc
            await asyncio.sleep(2)
    else:
        return {"valid": False, "in_stock": 0, "price": None}

    body = html.unescape(re.sub(r"<[^>]+>", " ", html_text))
    metadata = PageMetadata()
    metadata.feed(html_text)

    try:
        h1 = await page.locator("h1").first.inner_text(timeout=1_500)
    except Exception:
        h1 = ""
    title = h1 or metadata.meta.get("og:title") or "Product"

    if is_unavailable_product_page(body, title, response_status):
        return {
            "name": title,
            "price": _price(product.get("current_price") or product.get("baseline_price")),
            "in_stock": 0,
            "delisted": True,
            "status": "Product delisted",
            "valid": True,
        }

    price = None
    for key in ("product:price:amount", "og:price:amount"):
        if metadata.meta.get(key):
            price = _price(metadata.meta[key])
            if price:
                break

    if price is None:
        found = re.findall(r"(?:Rs\.?|PKR)\s*([0-9][0-9,]*(?:\.\d{1,2})?)", body, re.I)
        values = [_price(v) for v in found]
        values = [v for v in values if v and v >= 20]
        if values:
            price = values[0]

    return {
        "name": title,
        "price": price,
        "compare_at_price": None,
        "in_stock": 1 if price else 0,
        "valid": price is not None,
    }


async def main():
    now_dt = datetime.now(timezone.utc)
    timestamp = now_dt.strftime("%Y-%m-%d %H:%M UTC")
    products = _read_products()
    print(f"[{timestamp}] Checking {len(products)} product(s)")

    from playwright.async_api import async_playwright

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(args=["--no-sandbox", "--disable-setuid-sandbox"])
        page = await browser.new_page(user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")

        for product in products:
            try:
                data = await fetch_product(page, product)
            except Exception as exc:
                print(f"  ❌ Fetch failed for {product.get('name')}: {exc}")
                continue

            price = data.get("price")
            in_stock = data.get("in_stock", 0)
            if data.get("delisted"):
                product["delisted"] = True
                product["status"] = "Product delisted"
                product["in_stock"] = 0
            if price is not None:
                product["current_price"] = price
                product["lowest_price"] = min(product.get("lowest_price", price), price)
            product["in_stock"] = in_stock
            product["last_checked_at"] = timestamp

            history_file = product.get("history_file") or f"{_safe_history_stem(product.get('url','item'))}_history.csv"
            product["history_file"] = history_file
            history = load_history(history_file)
            last_reliable = next((row for row in reversed(history) if str(row.get("price", "")).strip()), None)
            last_price = _price(last_reliable.get("price")) if last_reliable else _price(product.get("baseline_price"))
            last_stock = read_stock(last_reliable or {}, default=-1)

            if price is not None and should_log_history_entry(last_reliable, price, in_stock, last_price, last_stock):
                history.append({
                    "timestamp": timestamp,
                    "price": price,
                    "compare_at_price": "",
                    "upcoming_sale_price": "",
                    "upcoming_sale_days": "",
                    "upcoming_sale_notified_date": "",
                    "in_stock": in_stock,
                    "event": "price_change" if last_price and price != last_price else "baseline",
                })
                save_history(history_file, history)

        await browser.close()

    save_products(products)
    print("  ✅ Price check completed successfully.")


if __name__ == "__main__":
    asyncio.run(main())
