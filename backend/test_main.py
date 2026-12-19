import asyncio
import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

# Ensure backend/ is importable whether tests run from repo root or backend/
sys.path.insert(0, str(Path(__file__).resolve().parent))
import main  # noqa: E402


async def asgi_request(
    method: str,
    path: str,
    body: bytes = b"",
    headers: list[tuple[bytes, bytes]] | None = None,
):
    """Invoke main.app over ASGI and return (status, headers_dict, body_bytes)."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method.upper(),
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    status = 500
    resp_headers: dict[str, str] = {}
    chunks: list[bytes] = []

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]
            resp_headers.update(
                {k.decode("latin1").lower(): v.decode("latin1") for k, v in message.get("headers", [])}
            )
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await main.app(scope, receive, send)
    return status, resp_headers, b"".join(chunks)


def build_multipart(files: list[tuple[str, bytes, str]]):
    """Build a multipart/form-data body for field 'files'."""
    boundary = "----DropLinkTestBoundary7MA4YWxkTrZu0gW"
    parts: list[bytes] = []
    for filename, content, content_type in files:
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(
            f'Content-Disposition: form-data; name="files"; filename="{filename}"\r\n'.encode("utf-8")
        )
        parts.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
        parts.append(content)
        parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)
    headers = [(b"content-type", f"multipart/form-data; boundary={boundary}".encode("utf-8"))]
    return headers, body


class DropLinkBackendTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.upload_path = Path(self.tmp_dir.name)
        self.orig_upload_dir = main.UPLOAD_DIR
        self.orig_max_mb = main.MAX_FILE_MB
        main.UPLOAD_DIR = self.upload_path
        main.MAX_FILE_MB = 0
        main.MIN_FREE_MB = 0
        main.connected_clients.clear()
        main._idempotency_store.clear()
        main._idempotency_locks.clear()

    def tearDown(self):
        main.UPLOAD_DIR = self.orig_upload_dir
        main.MAX_FILE_MB = self.orig_max_mb
        main.connected_clients.clear()
        self.tmp_dir.cleanup()

    def test_safe_path_blocks_traversal(self):
        self.assertIsNotNone(main.safe_path("123_abc_hello.txt"))
        self.assertIsNone(main.safe_path("../secret.txt"))
        self.assertIsNone(main.safe_path("../../etc/passwd"))

    def test_file_info_parses_batch_and_display_name(self):
        sample = self.upload_path / "1700000000_deadbe_my_report.pdf"
        sample.write_bytes(b"pdf-bytes")
        info = main.file_info(sample)
        self.assertEqual(info["name"], "my_report.pdf")
        self.assertEqual(info["batch"], "1700000000")
        self.assertEqual(info["extension"], ".pdf")
        self.assertEqual(info["size"], 9)

    async def test_list_upload_download_and_delete_flow(self):
        status, _, body = await asgi_request("GET", "/files")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), [])

        headers, mp_body = build_multipart(
            [
                ("hello.txt", b"hello world", "text/plain"),
                ("../evil/note.md", b"# note", "text/markdown"),
            ]
        )
        status, _, body = await asgi_request("POST", "/upload", body=mp_body, headers=headers)
        self.assertEqual(status, 200)
        uploaded = json.loads(body)["uploaded"]
        self.assertEqual(len(uploaded), 2)
        self.assertEqual(uploaded[0]["batch"], uploaded[1]["batch"])
        self.assertEqual({f["name"] for f in uploaded}, {"hello.txt", "note.md"})

        # Download first file
        stored_name = uploaded[0]["filename"]
        status, dl_headers, dl_body = await asgi_request("GET", f"/download/{stored_name}")
        self.assertEqual(status, 200)
        self.assertEqual(dl_body, b"hello world")
        self.assertIn('filename="hello.txt"', dl_headers.get("content-disposition", ""))

        # Traversal or missing file returns 404
        status, _, _ = await asgi_request("GET", "/download/..%2Fmain.py")
        self.assertEqual(status, 404)
        status, _, _ = await asgi_request("GET", "/download/nonexistent.txt")
        self.assertEqual(status, 404)

        # Delete single file
        status, _, body = await asgi_request("DELETE", f"/files/{stored_name}")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"deleted": stored_name})

        status, _, body = await asgi_request("GET", "/files")
        remaining = json.loads(body)
        self.assertEqual(len(remaining), 1)
        self.assertEqual(remaining[0]["name"], "note.md")

        # Clear all
        status, _, body = await asgi_request("DELETE", "/files")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"cleared": True})

        status, _, body = await asgi_request("GET", "/files")
        self.assertEqual(json.loads(body), [])

    async def test_upload_enforces_max_file_mb(self):
        main.MAX_FILE_MB = 0.0001  # ~104 bytes
        headers, mp_body = build_multipart([("big.bin", b"x" * 1024, "application/octet-stream")])
        status, _, body = await asgi_request("POST", "/upload", body=mp_body, headers=headers)
        self.assertEqual(status, 413)
        self.assertIn("larger than", json.loads(body)["detail"])
        self.assertEqual(list(self.upload_path.iterdir()), [])

    async def test_download_zip_and_deduplication(self):
        batch = "1700000123"
        (self.upload_path / f"{batch}_aaa111_dup.txt").write_bytes(b"first")
        (self.upload_path / f"{batch}_bbb222_dup.txt").write_bytes(b"second")

        status, zip_headers, zip_bytes = await asgi_request("GET", f"/download-zip/{batch}")
        self.assertEqual(status, 200)
        self.assertEqual(zip_headers.get("content-type"), "application/zip")

        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            names = sorted(zf.namelist())
            self.assertEqual(names, ["dup(1).txt", "dup.txt"])
            contents = {zf.read(n) for n in names}
            self.assertEqual(contents, {b"first", b"second"})

        # Bad batch id -> 400; missing batch -> 404
        status, _, _ = await asgi_request("GET", "/download-zip/not-digits")
        self.assertEqual(status, 400)
        status, _, _ = await asgi_request("GET", "/download-zip/9999999999")
        self.assertEqual(status, 404)

    async def test_send_text_and_chat_send(self):
        status, _, _ = await asgi_request(
            "POST",
            "/send-text",
            body=json.dumps({"text": "   "}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        self.assertEqual(status, 400)

        status, _, body = await asgi_request(
            "POST",
            "/send-text",
            body=json.dumps({"text": "hello phone"}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"sent": True})

        status, _, _ = await asgi_request(
            "POST",
            "/chat/send",
            body=json.dumps({"text": "", "client_id": "c1"}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        self.assertEqual(status, 400)

        status, _, body = await asgi_request(
            "POST",
            "/chat/send",
            body=json.dumps({"text": "hey", "client_id": "c1"}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"sent": True})

    async def test_websocket_receives_initial_files_and_broadcasts(self):
        in_queue: asyncio.Queue = asyncio.Queue()
        out_queue: asyncio.Queue = asyncio.Queue()

        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "ws",
            "path": "/ws",
            "raw_path": b"/ws",
            "query_string": b"",
            "headers": [],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }

        await in_queue.put({"type": "websocket.connect"})

        async def receive():
            return await in_queue.get()

        async def send(message):
            await out_queue.put(message)

        ws_task = asyncio.create_task(main.app(scope, receive, send))

        accept_msg = await asyncio.wait_for(out_queue.get(), timeout=2)
        self.assertEqual(accept_msg["type"], "websocket.accept")

        init_msg = await asyncio.wait_for(out_queue.get(), timeout=2)
        self.assertEqual(json.loads(init_msg["text"]), {"type": "files", "data": []})

        # Trigger broadcasts via HTTP endpoints
        await asgi_request(
            "POST",
            "/send-text",
            body=json.dumps({"text": "ws text"}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        ws_text = json.loads((await asyncio.wait_for(out_queue.get(), timeout=2))["text"])
        self.assertEqual(ws_text["type"], "text_message")
        self.assertEqual(ws_text["data"]["text"], "ws text")

        await asgi_request(
            "POST",
            "/chat/send",
            body=json.dumps({"text": "ws chat", "client_id": "u1"}).encode("utf-8"),
            headers=[(b"content-type", b"application/json")],
        )
        ws_chat = json.loads((await asyncio.wait_for(out_queue.get(), timeout=2))["text"])
        self.assertEqual(ws_chat["type"], "chat_message")
        self.assertEqual(ws_chat["data"]["client_id"], "u1")

        # Disconnect cleanly
        await in_queue.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(ws_task, timeout=2)
        self.assertEqual(len(main.connected_clients), 0)

    async def test_part_files_are_hidden_from_listing_and_downloads(self):
        part_file = self.upload_path / ".1700000000_abc123_incomplete.bin.part"
        part_file.write_bytes(b"partial")

        status, _, body = await asgi_request("GET", "/files")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), [])

        status, _, _ = await asgi_request("GET", f"/download/{part_file.name}")
        self.assertEqual(status, 404)

    async def test_idempotency_key_prevents_duplicate_uploads_and_messages(self):
        headers, mp_body = build_multipart([("retry.txt", b"payload", "text/plain")])
        idem_headers = headers + [(b"idempotency-key", b"upload-key-1")]

        s1, _, b1 = await asgi_request("POST", "/upload", body=mp_body, headers=idem_headers)
        s2, _, b2 = await asgi_request("POST", "/upload", body=mp_body, headers=idem_headers)
        self.assertEqual(s1, 200)
        self.assertEqual(s2, 200)
        self.assertEqual(json.loads(b1), json.loads(b2))

        _, _, files_body = await asgi_request("GET", "/files")
        self.assertEqual(len(json.loads(files_body)), 1)

        msg_headers = [
            (b"content-type", b"application/json"),
            (b"idempotency-key", b"text-key-1"),
        ]
        s1, _, tb1 = await asgi_request(
            "POST", "/send-text", body=json.dumps({"text": "once"}).encode("utf-8"), headers=msg_headers
        )
        s2, _, tb2 = await asgi_request(
            "POST", "/send-text", body=json.dumps({"text": "once"}).encode("utf-8"), headers=msg_headers
        )
        self.assertEqual((s1, s2), (200, 200))
        self.assertEqual(json.loads(tb1), json.loads(tb2))

    async def test_health_ready_and_prometheus_metrics(self):
        status, _, body = await asgi_request("GET", "/health/ready")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["status"], "ready")

        orig_min = main.MIN_FREE_MB
        try:
            main.MIN_FREE_MB = 10**12  # impossibly high threshold
            status, _, body = await asgi_request("GET", "/health/ready")
            self.assertEqual(status, 503)
            self.assertEqual(json.loads(body)["status"], "not_ready")
        finally:
            main.MIN_FREE_MB = orig_min

        status, headers, metrics_body = await asgi_request("GET", "/metrics")
        self.assertEqual(status, 200)
        text = metrics_body.decode("utf-8")
        self.assertIn("droplink_http_requests_total", text)
        self.assertIn("droplink_ws_connections", text)
        self.assertIn("droplink_files_stored", text)
        self.assertIn("text/plain", headers.get("content-type", ""))

    async def test_static_and_upload_dirs_resolve_relative_to_backend_file(self):
        expected_base = Path(main.__file__).resolve().parent
        self.assertEqual(main.BASE_DIR, expected_base)
        self.assertEqual(main.STATIC_DIR, expected_base / "static")
        self.assertEqual(main.UPLOAD_DIR, self.upload_path)
        if main.STATIC_DIR.exists():
            status, headers, _ = await asgi_request("GET", "/")
            self.assertEqual(status, 200)
            self.assertIn("text/html", headers.get("content-type", ""))

    async def test_malformed_json_returns_400_on_text_and_chat(self):
        headers = [(b"content-type", b"application/json")]
        for endpoint in ("/send-text", "/chat/send"):
            for payload in (b"{bad-json", b"[]", b'{"text": 123}'):
                status, _, body = await asgi_request(
                    "POST", endpoint, body=payload, headers=headers
                )
                self.assertEqual(status, 400, f"Expected 400 for {endpoint} with {payload!r}")
                self.assertIn("error", json.loads(body))


if __name__ == "__main__":
    unittest.main()
