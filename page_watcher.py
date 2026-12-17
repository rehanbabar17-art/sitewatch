#!/usr/bin/env python3
"""Check watched website portions stored in Backblaze B2 and push changes to the shared NTFY_TOPIC."""

from __future__ import annotations

import hashlib
import http.client
import ipaddress
import json
import os
import re
import socket
import urllib.parse
import uuid
from collections import Counter
from datetime import datetime, timezone
from typing import Any

B2_WATCHERS_KEY = "sitewatch-monitors/watchers.json"
MAX_STORED_TEXT_CHARS = 15_000
MAX_HISTORY_ENTRIES = 40


def utc_now_str() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def is_private_or_reserved_ip(ip_str: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(ip_str.split("%")[0])
        return (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        )
    except ValueError:
        return True


def validate_safe_external_url(raw_url: str) -> str:
    url_str = str(raw_url or "").strip()
    parsed = urllib.parse.urlparse(url_str)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Only http:// and https:// URLs are allowed.")
    if parsed.username or parsed.password:
        raise ValueError("URLs with embedded credentials are not allowed.")

    host = (parsed.hostname or "").strip().lower()
    if (
        not host
        or host == "localhost"
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
    ):
        raise ValueError("Local or internal hostnames cannot be monitored.")

    try:
        ipaddress.ip_address(host)
        if is_private_or_reserved_ip(host):
            raise ValueError("Private or reserved IP addresses cannot be monitored.")
        return url_str
    except ValueError as err:
        if "cannot be monitored" in str(err):
            raise

    infos = socket.getaddrinfo(host, None)
    if not infos:
        raise ValueError(f"Could not resolve hostname {host}.")
    for info in infos:
        addr = info[4][0]
        if is_private_or_reserved_ip(addr):
            raise ValueError("Target domain resolves to a private or reserved IP address.")
    return url_str


def normalize_section_text(raw: str, ignore_whitespace: bool = True) -> str:
    cleaned = str(raw or "").replace("\u00a0", " ").replace("\r\n", "\n").replace("\r", "\n")
    if not ignore_whitespace:
        return cleaned.strip()[:MAX_STORED_TEXT_CHARS]
    lines = [re.sub(r"[ \t\f\v]+", " ", line).strip() for line in cleaned.split("\n")]
    lines = [line for line in lines if line]
    return "\n".join(lines)[:MAX_STORED_TEXT_CHARS]


def hash_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_line_diff(previous_text: str, new_text: str) -> tuple[list[str], list[str]]:
    prev_lines = [line.strip() for line in previous_text.split("\n") if line.strip()]
    next_lines = [line.strip() for line in new_text.split("\n") if line.strip()]

    prev_counts = Counter(prev_lines)
    next_counts = Counter(next_lines)

    removed: list[str] = []
    temp_next = Counter(next_counts)
    for line in prev_lines:
        if temp_next[line] > 0:
            temp_next[line] -= 1
        else:
            removed.append(line)

    added: list[str] = []
    temp_prev = Counter(prev_counts)
    for line in next_lines:
        if temp_prev[line] > 0:
            temp_prev[line] -= 1
        else:
            added.append(line)

    return added[:15], removed[:15]


def extract_selector_from_html(html: str, selector: str, ignore_whitespace: bool = True) -> tuple[str, int]:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "template", "iframe"]):
        tag.decompose()
    matches = soup.select(selector)
    if not matches:
        return "", 0
    parts: list[str] = []
    for node in matches:
        text = normalize_section_text(node.get_text("\n"), ignore_whitespace)
        if text:
            parts.append(text)
    combined = "\n---\n".join(parts)[:MAX_STORED_TEXT_CHARS]
    return combined, len(matches)


def send_ntfy_notification(
    title: str,
    body: str,
    click_url: str | None = None,
    tags: str = "bell,rotating_light",
    priority: str = "high",
) -> bool:
    topic = os.getenv("NTFY_TOPIC", "").strip().lstrip("/")
    if not topic or not re.match(r"^[a-zA-Z0-9._-]+$", topic):
        return False

    server_raw = os.getenv("NTFY_SERVER", "https://ntfy.sh").strip().rstrip("/")
    parsed_srv = urllib.parse.urlparse(server_raw)
    host = parsed_srv.netloc or "ntfy.sh"
    use_https = parsed_srv.scheme != "http"
    base_path = parsed_srv.path.rstrip("/")

    headers: dict[str, Any] = {
        "Title": re.sub(r"[\r\n]+", " ", title)[:140].encode("utf-8"),
        "Priority": priority,
        "Tags": tags,
        "Content-Type": "text/plain; charset=utf-8",
    }
    if click_url:
        parsed_click = urllib.parse.urlparse(click_url.strip())
        if parsed_click.scheme in ("http", "https") and parsed_click.netloc and not any(
            c.isspace() for c in click_url
        ):
            headers["Click"] = click_url.strip()

    try:
        conn = (
            http.client.HTTPSConnection(host, timeout=20)
            if use_https
            else http.client.HTTPConnection(host, timeout=20)
        )
        conn.request(
            "POST",
            f"{base_path}/{urllib.parse.quote(topic)}",
            body=body[:3500].encode("utf-8"),
            headers=headers,
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        return 200 <= resp.status < 300
    except Exception as exc:
        print(f"[PageWatcher] ntfy send notice: {exc}")
        return False


def get_b2_client():
    import boto3
    from botocore.config import Config

    required = ["B2_KEY_ID", "B2_APPLICATION_KEY", "B2_BUCKET"]
    if any(not os.environ.get(name) for name in required):
        return None, ""
    endpoint = os.environ.get("B2_ENDPOINT", "https://s3.us-east-005.backblazeb2.com").rstrip("/")
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-005",
        aws_access_key_id=os.environ["B2_KEY_ID"],
        aws_secret_access_key=os.environ["B2_APPLICATION_KEY"],
        config=Config(signature_version="s3v4"),
    )
    return s3, os.environ["B2_BUCKET"]


def load_watchers_from_b2() -> list[dict[str, Any]]:
    from botocore.exceptions import ClientError

    s3, bucket = get_b2_client()
    if not s3:
        raise RuntimeError("Missing B2 credentials in environment.")
    try:
        obj = s3.get_object(Bucket=bucket, Key=B2_WATCHERS_KEY)
        data = json.loads(obj["Body"].read().decode("utf-8"))
        return data if isinstance(data, list) else []
    except ClientError as err:
        code = str(err.response.get("Error", {}).get("Code", ""))
        if code in {"404", "NoSuchKey", "NotFound"}:
            return []
        raise


def save_watchers_to_b2(watchers: list[dict[str, Any]]) -> None:
    s3, bucket = get_b2_client()
    if not s3:
        raise RuntimeError("Missing B2 credentials in environment.")
    s3.put_object(
        Bucket=bucket,
        Key=B2_WATCHERS_KEY,
        Body=json.dumps(watchers, indent=2).encode("utf-8"),
        ContentType="application/json",
    )


def evaluate_watcher_text(watcher: dict[str, Any], extracted_text: str, matched_count: int, now_str: str) -> tuple[dict[str, Any], bool]:
    next_w = dict(watcher)
    history = list(next_w.get("history") or [])
    next_w["last_checked_at"] = now_str
    next_w["matched_count"] = matched_count

    if matched_count == 0:
        next_w["last_status"] = "selector_missing"
        next_w["last_error"] = f'Selector "{watcher.get("selector", "")}" did not match any element.'
        next_w["history"] = history
        return next_w, False

    next_w["last_error"] = None
    next_hash = hash_text(extracted_text) if extracted_text else ""
    prev_hash = str(watcher.get("last_hash") or "")
    prev_text = str(watcher.get("last_text") or "")

    if not prev_hash:
        next_w["last_text"] = extracted_text
        next_w["last_hash"] = next_hash
        next_w["last_status"] = "ok"
        if not history:
            history.insert(
                0,
                {
                    "id": str(uuid.uuid4()),
                    "timestamp": now_str,
                    "event": "initial",
                    "previous_text": "",
                    "new_text": extracted_text,
                    "added_lines": [],
                    "removed_lines": [],
                    "notified": False,
                },
            )
        next_w["history"] = history[:MAX_HISTORY_ENTRIES]
        return next_w, False

    if next_hash != prev_hash:
        added_lines, removed_lines = compute_line_diff(prev_text, extracted_text)
        removed_summary = "\n".join(f"- {l}" for l in removed_lines[:3])
        added_summary = "\n".join(f"+ {l}" for l in added_lines[:3])
        parts = [
            f"Website section updated: {watcher.get('name', watcher.get('url'))}",
            f"Selector: {watcher.get('selector', '')}",
            f"Checked: {now_str}",
        ]
        if removed_summary:
            parts.append(f"Removed:\n{removed_summary}")
        if added_summary:
            parts.append(f"Added:\n{added_summary}")
        if not removed_summary and not added_summary:
            parts.append(f"New content:\n{extracted_text[:300]}")
        parts.append(f"URL: {watcher.get('url', '')}")

        notified = send_ntfy_notification(
            title=f"Change Detected: {watcher.get('name', 'Watched Page')}",
            body="\n\n".join(parts),
            click_url=watcher.get("url"),
        )

        history.insert(
            0,
            {
                "id": str(uuid.uuid4()),
                "timestamp": now_str,
                "event": "changed",
                "previous_text": prev_text,
                "new_text": extracted_text,
                "added_lines": added_lines,
                "removed_lines": removed_lines,
                "notified": notified,
            },
        )
        next_w["last_text"] = extracted_text
        next_w["last_hash"] = next_hash
        next_w["last_changed_at"] = now_str
        next_w["last_status"] = "changed"
        next_w["change_count"] = int(watcher.get("change_count") or 0) + 1
        next_w["has_unread_change"] = True
        next_w["history"] = history[:MAX_HISTORY_ENTRIES]
        return next_w, True

    next_w["last_status"] = "changed" if watcher.get("has_unread_change") else "ok"
    next_w["history"] = history[:MAX_HISTORY_ENTRIES]
    return next_w, False


def is_watcher_due(watcher: dict[str, Any], force_all: bool = False) -> bool:
    if not watcher.get("enabled", True):
        return False
    if force_all:
        return True
    interval_min = max(5, int(watcher.get("interval_minutes") or 60))
    last_str = str(watcher.get("last_checked_at") or "").strip()
    if not last_str:
        return True
    try:
        dt = datetime.strptime(last_str, "%Y-%m-%d %H:%M UTC").replace(tzinfo=timezone.utc)
        elapsed_min = (datetime.now(timezone.utc) - dt).total_seconds() / 60.0
        # Allow a 3-minute cron jitter tolerance so 30-min/hourly runs fire reliably on schedule
        return elapsed_min >= max(1.0, interval_min - 3.0)
    except ValueError:
        return True


def main() -> None:
    force_all = os.getenv("FORCE_CHECK_ALL", "false").lower() == "true"
    watchers = load_watchers_from_b2()
    if not watchers:
        print("[PageWatcher] No website portion watchers found in B2.")
        return

    due_indices = [i for i, w in enumerate(watchers) if is_watcher_due(w, force_all=force_all)]
    if not due_indices:
        print(f"[PageWatcher] Loaded {len(watchers)} watcher(s); none due right now.")
        return

    from playwright.sync_api import sync_playwright

    now_str = utc_now_str()
    updated = list(watchers)
    changes_found = 0

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            )
        )
        page = context.new_page()

        for idx in due_indices:
            w = watchers[idx]
            url = str(w.get("url") or "").strip()
            selector = str(w.get("selector") or "").strip()
            ignore_ws = bool(w.get("ignore_whitespace", True))

            try:
                validate_safe_external_url(url)
                page.goto(url, wait_until="domcontentloaded", timeout=30_000)
                try:
                    page.wait_for_load_state("networkidle", timeout=8_000)
                except Exception:
                    pass

                # Wait for JS/SPA pages (Angular/React/Shopify) to hydrate and stabilize text
                last_len = -1
                stable_ticks = 0
                for _ in range(14):
                    page.wait_for_timeout(450)
                    cur_len = page.evaluate(
                        "() => (document.body && document.body.innerText ? document.body.innerText.trim().length : 0)"
                    )
                    if cur_len > 150:
                        if cur_len == last_len:
                            stable_ticks += 1
                        else:
                            stable_ticks = 0
                        if stable_ticks >= 2:
                            break
                    last_len = cur_len

                raw_matches = page.evaluate(
                    """(sel) => {
                      const nodes = Array.from(document.querySelectorAll(sel));
                      return nodes.map(n => {
                        const clone = n.cloneNode(true);
                        clone.querySelectorAll('script, style, noscript, template').forEach(el => el.remove());
                        return (clone.innerText || clone.textContent || '');
                      });
                    }""",
                    selector,
                )
                matched_count = len(raw_matches)
                parts = [
                    normalize_section_text(t, ignore_ws)
                    for t in raw_matches
                    if normalize_section_text(t, ignore_ws)
                ]
                extracted_text = "\n---\n".join(parts)[:MAX_STORED_TEXT_CHARS]
                evaluated, changed = evaluate_watcher_text(w, extracted_text, matched_count, now_str)
                updated[idx] = evaluated
                if changed:
                    changes_found += 1
                print(
                    f"[PageWatcher] {w.get('name', url)} -> status={evaluated['last_status']} matches={matched_count}"
                )
            except Exception as exc:
                err_w = dict(w)
                err_w["last_checked_at"] = now_str
                err_w["last_status"] = "error"
                err_w["last_error"] = str(exc)
                updated[idx] = err_w
                print(f"[PageWatcher] Error checking {url}: {exc}")

        browser.close()

    save_watchers_to_b2(updated)
    print(f"[PageWatcher] Checked {len(due_indices)} watcher(s), detected {changes_found} change(s).")


if __name__ == "__main__":
    main()
