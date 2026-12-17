#!/usr/bin/env python3
"""Sync sitewatch products and bundled CSV history archive with a private B2 prefix."""

from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

PREFIX = "sitewatch/"
PRODUCTS_KEY = f"{PREFIX}products.json"
BUNDLE_KEY = f"{PREFIX}history_bundle.zip"
LEGACY_AUDIT_KEY = f"{PREFIX}audit_state.json"
ROOT = Path.cwd()
PRODUCTS_FILE = ROOT / "products.json"
AUDIT_FILE = ROOT / "audit_state.json"


def client():
    required = ["B2_KEY_ID", "B2_APPLICATION_KEY", "B2_BUCKET"]
    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        raise RuntimeError(f"Missing B2 configuration: {', '.join(missing)}")
    endpoint = os.environ.get("B2_ENDPOINT", "https://s3.us-east-005.backblazeb2.com").rstrip("/")
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-005",
        aws_access_key_id=os.environ["B2_KEY_ID"],
        aws_secret_access_key=os.environ["B2_APPLICATION_KEY"],
        config=Config(signature_version="s3v4"),
    )


def is_missing(error: ClientError) -> bool:
    code = str(error.response.get("Error", {}).get("Code", ""))
    return code in {"404", "NoSuchKey", "NotFound"}


def _extract_bundle(bundle_bytes: bytes, root: Path) -> tuple[int, bool]:
    for csv_file in root.glob("*.csv"):
        csv_file.unlink(missing_ok=True)
    (root / "audit_state.json").unlink(missing_ok=True)

    csv_count = 0
    has_audit = False
    with zipfile.ZipFile(io.BytesIO(bundle_bytes), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            member_name = Path(info.filename).name
            if not member_name or member_name != info.filename or "/" in info.filename or "\\" in info.filename:
                continue
            if member_name == "audit_state.json":
                (root / member_name).write_bytes(zf.read(info))
                has_audit = True
            elif member_name.endswith(".csv"):
                (root / member_name).write_bytes(zf.read(info))
                csv_count += 1
    return csv_count, has_audit


def _build_bundle(root: Path) -> tuple[bytes, int, bool]:
    buf = io.BytesIO()
    csv_count = 0
    has_audit = False
    audit_path = root / "audit_state.json"

    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        if audit_path.exists():
            zf.writestr("audit_state.json", audit_path.read_bytes())
            has_audit = True
        for csv_file in sorted(root.glob("*.csv")):
            zf.writestr(csv_file.name, csv_file.read_bytes())
            csv_count += 1

    return buf.getvalue(), csv_count, has_audit


def download_from_b2():
    s3 = client()
    bucket = os.environ["B2_BUCKET"]
    print(f"[B2 Sync] Downloading products and history bundle from bucket {bucket}...")

    try:
        obj = s3.get_object(Bucket=bucket, Key=PRODUCTS_KEY)
        PRODUCTS_FILE.write_bytes(obj["Body"].read())
        print("  ✅ Downloaded products.json")
    except ClientError as err:
        if is_missing(err):
            print("  ⚠ No products.json found on B2 yet.")
        else:
            raise

    try:
        obj = s3.get_object(Bucket=bucket, Key=BUNDLE_KEY)
        csv_count, has_audit = _extract_bundle(obj["Body"].read(), ROOT)
        print(f"  ✅ Downloaded history_bundle.zip ({csv_count} CSVs, audit={has_audit})")
    except ClientError as err:
        if is_missing(err):
            print("  ⚠ No history_bundle.zip found on B2 yet.")
        else:
            raise


def upload_to_b2():
    s3 = client()
    bucket = os.environ["B2_BUCKET"]
    print(f"[B2 Sync] Uploading products and history bundle to bucket {bucket}...")

    if PRODUCTS_FILE.exists():
        s3.put_object(
            Bucket=bucket,
            Key=PRODUCTS_KEY,
            Body=PRODUCTS_FILE.read_bytes(),
            ContentType="application/json",
        )
        print("  ✅ Uploaded products.json")

    bundle_bytes, csv_count, has_audit = _build_bundle(ROOT)
    s3.put_object(
        Bucket=bucket,
        Key=BUNDLE_KEY,
        Body=bundle_bytes,
        ContentType="application/zip",
    )
    print(f"  ✅ Uploaded history_bundle.zip ({csv_count} CSVs, audit={has_audit})")


def clear_history():
    print("[B2 Sync] Clearing local CSV history files...")
    for csv_file in ROOT.glob("*_history.csv"):
        csv_file.unlink(missing_ok=True)
    AUDIT_FILE.unlink(missing_ok=True)
    print("  ✅ Cleared local history files.")


def main():
    command = os.environ.get("B2_COMMAND", "upload").strip().lower()
    if command == "download":
        download_from_b2()
    elif command == "upload":
        upload_to_b2()
    elif command == "clear-history":
        clear_history()
    else:
        print(f"Unknown B2_COMMAND: {command}")


if __name__ == "__main__":
    main()
