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


def list_keys(s3, bucket: str) -> list[str]:
    keys: list[str] = []
    token = None
    while True:
        args = {"Bucket": bucket, "Prefix": PREFIX}
        if token:
            args["ContinuationToken"] = token
        response = s3.list_objects_v2(**args)
        keys.extend(item["Key"] for item in response.get("Contents", []))
        if not response.get("IsTruncated"):
            return keys
        token = response.get("NextContinuationToken")


def _extract_bundle(bundle_bytes: bytes, root: Path) -> tuple[int, bool]:
    """Extract audit_state.json and root-level *.csv files from the zip archive."""
    for csv_file in root.glob("*.csv"):
        csv_file.unlink()
    (root / "audit_state.json").unlink(missing_ok=True)

    csv_count = 0
    has_audit = False
    with zipfile.ZipFile(io.BytesIO(bundle_bytes), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            member_name = Path(info.filename).name
            # Reject nested paths or unexpected filenames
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
    """Pack audit_state.json and all root-level *.csv files into a compressed zip archive."""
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


def _download_legacy(s3, bucket: str, root: Path) -> int:
    """Fallback for one-time migration when history_bundle.zip does not exist on B2 yet."""
    audit_path = root / "audit_state.json"
    try:
        audit_state = s3.get_object(Bucket=bucket, Key=LEGACY_AUDIT_KEY)["Body"].read()
        audit_path.write_bytes(audit_state)
    except ClientError as error:
        if not is_missing(error):
            raise
        audit_path.unlink(missing_ok=True)

    for csv_file in root.glob("*.csv"):
        csv_file.unlink()

    csv_count = 0
    for key in list_keys(s3, bucket):
        if key == PRODUCTS_KEY or not key.endswith(".csv"):
            continue
        name = key.removeprefix(PREFIX)
        if "/" in name or not name:
            continue
        (root / name).write_bytes(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
        csv_count += 1
    return csv_count


def download(s3=None, root: Path | None = None) -> bool:
    root = root or ROOT
    products_file = root / "products.json"
    s3 = s3 or client()
    bucket = os.environ["B2_BUCKET"]

    try:
        products = s3.get_object(Bucket=bucket, Key=PRODUCTS_KEY)["Body"].read()
    except ClientError as error:
        if is_missing(error):
            print("[B2] No sitewatch/ data exists yet; retaining the restored Actions cache for one-time migration.")
            return True
        raise

    data = json.loads(products)
    if not isinstance(data, list):
        raise RuntimeError("sitewatch/products.json must contain a JSON array")
    products_file.write_bytes(products)

    try:
        bundle_bytes = s3.get_object(Bucket=bucket, Key=BUNDLE_KEY)["Body"].read()
    except ClientError as error:
        if is_missing(error):
            csv_count = _download_legacy(s3, bucket, root)
            print(
                f"[B2] Restored sitewatch products and {csv_count} legacy CSV history file(s) from {PREFIX} "
                "(will migrate to history_bundle.zip on upload)."
            )
            return True
        raise

    csv_count, has_audit = _extract_bundle(bundle_bytes, root)
    print(
        f"[B2] Restored sitewatch products and {csv_count} CSV history file(s)"
        f"{' + audit_state.json' if has_audit else ''} from {BUNDLE_KEY} (2 Class B reads)."
    )
    return True


def upload(s3=None, root: Path | None = None) -> bool:
    root = root or ROOT
    products_file = root / "products.json"
    if not products_file.exists():
        raise RuntimeError("products.json is missing; cannot upload sitewatch data")
    products = json.loads(products_file.read_text(encoding="utf-8"))
    if not isinstance(products, list):
        raise RuntimeError("products.json must contain a JSON array")

    s3 = s3 or client()
    bucket = os.environ["B2_BUCKET"]

    s3.put_object(
        Bucket=bucket,
        Key=PRODUCTS_KEY,
        Body=products_file.read_bytes(),
        ContentType="application/json",
    )

    bundle_bytes, csv_count, has_audit = _build_bundle(root)
    s3.put_object(
        Bucket=bucket,
        Key=BUNDLE_KEY,
        Body=bundle_bytes,
        ContentType="application/zip",
    )

    print(
        f"[B2] Uploaded sitewatch products and {BUNDLE_KEY} "
        f"({csv_count} CSV file(s){' + audit_state.json' if has_audit else ''}, {len(bundle_bytes)} bytes)."
    )
    return True


def cleanup_legacy(s3=None) -> bool:
    """Remove legacy loose sitewatch/*.csv and sitewatch/audit_state.json once history_bundle.zip exists."""
    s3 = s3 or client()
    bucket = os.environ["B2_BUCKET"]

    # Ensure bundle exists before deleting any legacy files
    s3.get_object(Bucket=bucket, Key=BUNDLE_KEY)["Body"].read()

    keep = {PRODUCTS_KEY, BUNDLE_KEY}
    removed = 0
    for key in list_keys(s3, bucket):
        if key in keep or not key.startswith(PREFIX):
            continue
        name = key.removeprefix(PREFIX)
        if "/" in name or not name:
            continue
        if name == "audit_state.json" or name.endswith(".csv"):
            s3.delete_object(Bucket=bucket, Key=key)
            removed += 1

    print(f"[B2] Cleaned up {removed} legacy loose file(s) from {PREFIX}.")
    return True


def clear_history(root: Path | None = None) -> bool:
    root = root or ROOT
    removed = 0
    for csv_file in root.glob("*.csv"):
        csv_file.unlink()
        removed += 1
    print(f"[B2] Cleared {removed} local sitewatch CSV history file(s); the next upload will update {BUNDLE_KEY}.")
    return True


def main() -> None:
    command = os.environ.get("B2_COMMAND", "")
    try:
        if command == "download":
            ok = download()
        elif command == "upload":
            ok = upload()
        elif command == "clear-history":
            ok = clear_history()
        elif command == "cleanup-legacy":
            ok = cleanup_legacy()
        else:
            raise RuntimeError("Set B2_COMMAND to download, upload, clear-history, or cleanup-legacy")
    except Exception as error:
        print(f"[B2] sitewatch sync failed: {error}")
        raise SystemExit(1)

    if not ok:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
