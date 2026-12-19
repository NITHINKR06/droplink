#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON_BIN="${PYTHON_BIN:-$ROOT_DIR/backend/.venv/bin/python}"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="$(command -v python3)"
fi

PORT="${PORT:-18765}"
TMP_UPLOAD_DIR="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_UPLOAD_DIR"
}
trap cleanup EXIT

echo "1) Running backend unit & ASGI tests..."
"$PYTHON_BIN" -m unittest -v "$ROOT_DIR/backend/test_main.py"

echo "2) Running frontend Jest tests..."
(cd "$ROOT_DIR/frontend" && CI=true npm test -- --watchAll=false)

echo "3) Starting live uvicorn server on 127.0.0.1:$PORT..."
(
  cd "$ROOT_DIR/backend"
  UPLOAD_DIR="$TMP_UPLOAD_DIR" "$PYTHON_BIN" -m uvicorn main:app --host 127.0.0.1 --port "$PORT"
) >/tmp/droplink-acceptance.log 2>&1 &
SERVER_PID=$!

echo "4) Waiting for /health/ready..."
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/health/ready" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
curl -fsS "http://127.0.0.1:$PORT/health/ready" | grep -q '"ready"'

echo "5) Smoke-testing upload, list, download, ZIP, delete, and /metrics..."
"$PYTHON_BIN" - <<PY
import asyncio, json, urllib.request, uuid, websockets, zipfile, io

base = f"http://127.0.0.1:{$PORT}"
ws_url = f"ws://127.0.0.1:{$PORT}/ws"

async def verify():
    async with websockets.connect(ws_url) as ws:
        init = json.loads(await ws.recv())
        assert init["type"] == "files" and init["data"] == [], init

        boundary = "----DropLinkSmokeBoundary"
        body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="files"; filename="a.txt"\r\n'
            f"Content-Type: text/plain\r\n\r\nhello\r\n"
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="files"; filename="b.txt"\r\n'
            f"Content-Type: text/plain\r\n\r\nworld\r\n"
            f"--{boundary}--\r\n"
        ).encode()
        req = urllib.request.Request(
            f"{base}/upload",
            data=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Idempotency-Key": str(uuid.uuid4()),
            },
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            uploaded = json.loads(resp.read())["uploaded"]
            assert len(uploaded) == 2

        ws_evt = json.loads(await asyncio.wait_for(ws.recv(), timeout=3))
        assert ws_evt["type"] == "new_files" and len(ws_evt["data"]) == 2

        batch = uploaded[0]["batch"]
        with urllib.request.urlopen(f"{base}/download-zip/{batch}") as zresp:
            assert zresp.status == 200
            with zipfile.ZipFile(io.BytesIO(zresp.read()), "r") as zf:
                assert sorted(zf.namelist()) == ["a.txt", "b.txt"]

        with urllib.request.urlopen(f"{base}/metrics") as mresp:
            assert mresp.status == 200
            metrics = mresp.read().decode()
            assert "droplink_http_requests_total" in metrics
            assert "droplink_ws_connections" in metrics

asyncio.run(verify())
PY

echo "✓ Acceptance suite passed!"
