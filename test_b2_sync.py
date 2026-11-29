import io
import json
import os
import sys
import tempfile
import types
import unittest
import zipfile
from pathlib import Path


class FakeClientError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


# Allow running unit tests even in environments where boto3 is not installed
if "boto3" not in sys.modules:
    boto3_mod = types.ModuleType("boto3")
    boto3_mod.client = lambda *a, **kw: None
    sys.modules["boto3"] = boto3_mod

    botocore_mod = types.ModuleType("botocore")
    botocore_config = types.ModuleType("botocore.config")
    botocore_config.Config = lambda **kw: kw
    botocore_exc = types.ModuleType("botocore.exceptions")
    botocore_exc.ClientError = FakeClientError
    sys.modules["botocore"] = botocore_mod
    sys.modules["botocore.config"] = botocore_config
    sys.modules["botocore.exceptions"] = botocore_exc

import b2_sync  # noqa: E402


class FakeBody:
    def __init__(self, data: bytes):
        self._data = data

    def read(self) -> bytes:
        return self._data


class FakeS3:
    def __init__(self, objects: dict[str, bytes] | None = None):
        self.objects: dict[str, bytes] = dict(objects or {})
        self.get_calls: list[str] = []
        self.put_calls: list[str] = []
        self.list_calls: int = 0
        self.delete_calls: list[str] = []

    def get_object(self, Bucket: str, Key: str):
        self.get_calls.append(Key)
        if Key not in self.objects:
            raise b2_sync.ClientError("NoSuchKey")
        return {"Body": FakeBody(self.objects[Key])}

    def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str = ""):
        self.put_calls.append(Key)
        self.objects[Key] = Body

    def list_objects_v2(self, Bucket: str, Prefix: str = "", ContinuationToken: str | None = None):
        self.list_calls += 1
        contents = [{"Key": k} for k in sorted(self.objects) if k.startswith(Prefix)]
        return {"Contents": contents, "IsTruncated": False}

    def delete_object(self, Bucket: str, Key: str):
        self.delete_calls.append(Key)
        self.objects.pop(Key, None)


class B2BundleSyncTests(unittest.TestCase):
    def setUp(self):
        self._prev_bucket = os.environ.get("B2_BUCKET")
        os.environ["B2_BUCKET"] = "test-bucket"

    def tearDown(self):
        if self._prev_bucket is None:
            os.environ.pop("B2_BUCKET", None)
        else:
            os.environ["B2_BUCKET"] = self._prev_bucket

    def test_legacy_migration_then_bundled_download_uses_two_reads(self):
        products_bytes = json.dumps([{"name": "Item 1", "url": "https://example.com/1"}]).encode()
        audit_bytes = json.dumps({"last_audit_date": "2026-11-29"}).encode()
        initial_objects = {
            "sitewatch/products.json": products_bytes,
            "sitewatch/audit_state.json": audit_bytes,
        }
        for i in range(19):
            initial_objects[f"sitewatch/item_{i}_history.csv"] = f"ts,price\n2026-11-29,{100 + i}\n".encode()

        s3 = FakeS3(initial_objects)

        with tempfile.TemporaryDirectory() as tmp1, tempfile.TemporaryDirectory() as tmp2:
            dir1 = Path(tmp1)
            dir2 = Path(tmp2)

            # 1. Legacy download fallback restores products, audit_state, and all 19 CSVs
            self.assertTrue(b2_sync.download(s3=s3, root=dir1))
            self.assertEqual((dir1 / "products.json").read_bytes(), products_bytes)
            self.assertEqual((dir1 / "audit_state.json").read_bytes(), audit_bytes)
            self.assertEqual(len(list(dir1.glob("*.csv"))), 19)

            # 2. Upload packs everything into history_bundle.zip (0 list calls, 2 put calls)
            s3.list_calls = 0
            s3.put_calls.clear()
            self.assertTrue(b2_sync.upload(s3=s3, root=dir1))
            self.assertEqual(s3.list_calls, 0)
            self.assertEqual(s3.put_calls, ["sitewatch/products.json", "sitewatch/history_bundle.zip"])

            # 3. Cleanup legacy removes the 20 loose files and preserves products.json + history_bundle.zip
            self.assertTrue(b2_sync.cleanup_legacy(s3=s3))
            self.assertEqual(sorted(s3.objects.keys()), ["sitewatch/history_bundle.zip", "sitewatch/products.json"])

            # 4. Subsequent download uses ONLY 2 get_object calls and 0 list_objects_v2 calls
            s3.get_calls.clear()
            s3.list_calls = 0
            self.assertTrue(b2_sync.download(s3=s3, root=dir2))
            self.assertEqual(s3.get_calls, ["sitewatch/products.json", "sitewatch/history_bundle.zip"])
            self.assertEqual(s3.list_calls, 0)

            self.assertEqual((dir2 / "products.json").read_bytes(), products_bytes)
            self.assertEqual((dir2 / "audit_state.json").read_bytes(), audit_bytes)
            self.assertEqual(len(list(dir2.glob("*.csv"))), 19)
            for i in range(19):
                self.assertEqual(
                    (dir2 / f"item_{i}_history.csv").read_bytes(),
                    initial_objects[f"sitewatch/item_{i}_history.csv"],
                )

    def test_extract_ignores_unsafe_zip_paths(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("../escape.csv", "bad")
            zf.writestr("nested/other.csv", "bad")
            zf.writestr("safe_history.csv", "ts,price\n1,2\n")
            zf.writestr("audit_state.json", "{}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            csv_count, has_audit = b2_sync._extract_bundle(buf.getvalue(), root)
            self.assertEqual(csv_count, 1)
            self.assertTrue(has_audit)
            self.assertTrue((root / "safe_history.csv").exists())
            self.assertFalse((root / "escape.csv").exists())
            self.assertFalse((root.parent / "escape.csv").exists())


if __name__ == "__main__":
    unittest.main()
