import asyncio
import json
import os
import shutil
import tempfile
import time
import uuid
import zipfile
from collections import defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Awaitable, Callable, List, Set

import aiofiles
from fastapi import FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask

BASE_DIR = Path(__file__).resolve().parent

# Use /tmp/uploads on hosted platforms (Render/Railway), local otherwise
_raw_upload_dir = Path(os.environ.get("UPLOAD_DIR", "uploads"))
UPLOAD_DIR = _raw_upload_dir if _raw_upload_dir.is_absolute() else BASE_DIR / _raw_upload_dir
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Auto-delete files older than N hours (0 = keep forever)
EXPIRY_HOURS = float(os.environ.get("EXPIRY_HOURS", "0"))
# Max size per file in MB (0 = unlimited)
MAX_FILE_MB = float(os.environ.get("MAX_FILE_MB", "0"))
# Minimum free disk space required for readiness (MB)
MIN_FREE_MB = float(os.environ.get("MIN_FREE_MB", "10"))
# TTL for Idempotency-Key cache entries (seconds)
IDEMPOTENCY_TTL_SEC = float(os.environ.get("IDEMPOTENCY_TTL_SEC", "300"))
MAX_IDEMPOTENCY_ENTRIES = 512

CHUNK = 1024 * 1024  # 1 MB
LATENCY_BUCKETS = (0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0)

connected_clients: Set[WebSocket] = set()
_idempotency_store: dict[str, tuple[float, int, dict]] = {}
_idempotency_locks: dict[str, asyncio.Lock] = {}

_http_requests: dict[tuple[str, str, str], int] = defaultdict(int)
_http_duration_sum: dict[tuple[str, str], float] = defaultdict(float)
_http_duration_count: dict[tuple[str, str], int] = defaultdict(int)
_http_duration_buckets: dict[tuple[str, str, str], int] = defaultdict(int)
_upload_bytes_total = 0
_download_bytes_total = 0


def is_active_file(f: Path) -> bool:
    """Return True for completed user files, excluding hidden or .part temp files."""
    return f.is_file() and not f.name.startswith(".") and not f.name.endswith(".part")


def safe_path(filename: str):
    """Resolve a stored filename and make sure it stays inside UPLOAD_DIR."""
    p = (UPLOAD_DIR / filename).resolve()
    if UPLOAD_DIR.resolve() not in p.parents:
        return None
    return p


def file_info(f: Path):
    stat = f.stat()
    parts = f.name.split("_", 2)
    # stored name format: <batch>_<uid>_<original name>
    display_name = parts[2] if len(parts) >= 3 else f.name
    batch = parts[0] if len(parts) >= 3 and parts[0].isdigit() else str(int(stat.st_mtime))
    return {
        "id": f.name,
        "name": display_name,
        "filename": f.name,
        "size": stat.st_size,
        "uploaded_at": stat.st_mtime,
        "batch": batch,
        "extension": f.suffix.lower(),
    }


def get_files():
    files = [file_info(f) for f in UPLOAD_DIR.iterdir() if is_active_file(f)]
    files.sort(key=lambda x: x["uploaded_at"], reverse=True)
    return files


def normalize_metric_path(path: str) -> str:
    """Collapse dynamic path parameters so Prometheus label cardinality stays bounded."""
    if path.startswith("/download-zip/"):
        return "/download-zip/{batch}"
    if path.startswith("/download/"):
        return "/download/{filename}"
    if path.startswith("/files/"):
        return "/files/{filename}"
    return path


def idempotency_cache_key(request: Request, scope_name: str) -> str | None:
    raw = request.headers.get("idempotency-key", "").strip()
    return f"{scope_name}:{raw}" if raw else None


async def run_idempotent(
    cache_key: str | None,
    fn: Callable[[], Awaitable[tuple[int, dict]]],
) -> JSONResponse:
    """Execute fn() once per Idempotency-Key within TTL and replay cached responses."""
    if not cache_key:
        status, payload = await fn()
        return JSONResponse(status_code=status, content=payload)

    lock = _idempotency_locks.setdefault(cache_key, asyncio.Lock())
    async with lock:
        now = time.time()
        expired = [k for k, (exp, _, _) in _idempotency_store.items() if exp <= now]
        for k in expired:
            _idempotency_store.pop(k, None)

        cached = _idempotency_store.get(cache_key)
        if cached and cached[0] > now:
            return JSONResponse(status_code=cached[1], content=cached[2])

        status, payload = await fn()
        if status < 500:
            if len(_idempotency_store) >= MAX_IDEMPOTENCY_ENTRIES:
                oldest = next(iter(_idempotency_store))
                _idempotency_store.pop(oldest, None)
            _idempotency_store[cache_key] = (now + IDEMPOTENCY_TTL_SEC, status, payload)
        return JSONResponse(status_code=status, content=payload)


async def broadcast(message: dict):
    dead = set()
    data = json.dumps(message)
    for ws in connected_clients:
        try:
            await ws.send_text(data)
        except Exception:
            dead.add(ws)
    connected_clients.difference_update(dead)


async def cleanup_loop():
    """Delete expired files (only if EXPIRY_HOURS is set)."""
    while True:
        await asyncio.sleep(300)
        if EXPIRY_HOURS <= 0:
            continue
        cutoff = time.time() - EXPIRY_HOURS * 3600
        for f in UPLOAD_DIR.iterdir():
            try:
                if is_active_file(f) and f.stat().st_mtime < cutoff:
                    f.unlink()
                    await broadcast({"type": "deleted", "data": {"filename": f.name}})
            except Exception:
                pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(cleanup_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="DropLink", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def metrics_middleware(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    elapsed = time.perf_counter() - start

    route_path = normalize_metric_path(request.url.path)
    method = request.method.upper()
    status_str = str(response.status_code)

    _http_requests[(method, route_path, status_str)] += 1
    _http_duration_sum[(method, route_path)] += elapsed
    _http_duration_count[(method, route_path)] += 1
    for bound in LATENCY_BUCKETS:
        if elapsed <= bound:
            _http_duration_buckets[(method, route_path, str(bound))] += 1
    _http_duration_buckets[(method, route_path, "+Inf")] += 1
    return response


@app.get("/health/ready")
async def health_ready():
    """Verify UPLOAD_DIR is writable and free disk space meets MIN_FREE_MB."""
    probe = UPLOAD_DIR / f".ready_{uuid.uuid4().hex}"
    try:
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        probe.write_bytes(b"ok")
        probe.unlink(missing_ok=True)
        free_mb = shutil.disk_usage(UPLOAD_DIR).free / (1024 * 1024)
    except Exception as exc:
        probe.unlink(missing_ok=True)
        return JSONResponse(
            status_code=503,
            content={"status": "not_ready", "reason": str(exc)},
        )

    if free_mb < MIN_FREE_MB:
        return JSONResponse(
            status_code=503,
            content={
                "status": "not_ready",
                "reason": f"Low disk space: {free_mb:.1f} MB free (< {MIN_FREE_MB:g} MB)",
                "free_mb": round(free_mb, 2),
            },
        )
    return {"status": "ready", "free_mb": round(free_mb, 2)}


@app.get("/metrics")
async def prometheus_metrics():
    """Expose DropLink HTTP, WebSocket, and storage metrics in Prometheus format."""
    lines = [
        "# HELP droplink_http_requests_total Total HTTP requests processed.",
        "# TYPE droplink_http_requests_total counter",
    ]
    for (method, path, status), count in sorted(_http_requests.items()):
        lines.append(
            f'droplink_http_requests_total{{method="{method}",path="{path}",status="{status}"}} {count}'
        )

    lines.extend([
        "# HELP droplink_http_request_duration_seconds HTTP request latency histogram.",
        "# TYPE droplink_http_request_duration_seconds histogram",
    ])
    for (method, path), total_count in sorted(_http_duration_count.items()):
        for bound in (*[str(b) for b in LATENCY_BUCKETS], "+Inf"):
            b_val = _http_duration_buckets.get((method, path, bound), 0)
            lines.append(
                f'droplink_http_request_duration_seconds_bucket{{method="{method}",path="{path}",le="{bound}"}} {b_val}'
            )
        lines.append(
            f'droplink_http_request_duration_seconds_sum{{method="{method}",path="{path}"}} {_http_duration_sum[(method, path)]:.6f}'
        )
        lines.append(
            f'droplink_http_request_duration_seconds_count{{method="{method}",path="{path}"}} {total_count}'
        )

    active_files = sum(1 for f in UPLOAD_DIR.iterdir() if is_active_file(f))
    lines.extend([
        "# HELP droplink_ws_connections Current active WebSocket connections.",
        "# TYPE droplink_ws_connections gauge",
        f"droplink_ws_connections {len(connected_clients)}",
        "# HELP droplink_files_stored Current number of stored files.",
        "# TYPE droplink_files_stored gauge",
        f"droplink_files_stored {active_files}",
        "# HELP droplink_upload_bytes_total Total bytes uploaded.",
        "# TYPE droplink_upload_bytes_total counter",
        f"droplink_upload_bytes_total {_upload_bytes_total}",
        "# HELP droplink_download_bytes_total Total bytes downloaded.",
        "# TYPE droplink_download_bytes_total counter",
        f"droplink_download_bytes_total {_download_bytes_total}",
    ])
    return PlainTextResponse("\n".join(lines) + "\n", media_type="text/plain; version=0.0.4; charset=utf-8")


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    connected_clients.add(websocket)
    await websocket.send_text(json.dumps({"type": "files", "data": get_files()}))
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        connected_clients.discard(websocket)


@app.post("/upload")
async def upload_files(request: Request, files: List[UploadFile] = File(...)):
    cache_key = idempotency_cache_key(request, "upload")

    async def execute() -> tuple[int, dict]:
        global _upload_bytes_total
        # Every file in one drop shares the same batch id (the upload time),
        # which is what the UI uses to group files together.
        batch = str(int(time.time()))
        uploaded = []
        max_bytes = int(MAX_FILE_MB * 1024 * 1024) if MAX_FILE_MB > 0 else 0

        for file in files:
            safe_name = Path(file.filename or "file").name or "file"
            uid = f"{batch}_{uuid.uuid4().hex[:6]}_{safe_name}"
            dest = UPLOAD_DIR / uid
            tmp_dest = UPLOAD_DIR / f".{uid}.part"
            written = 0
            try:
                # async chunked write to .part temp file, then atomic rename on completion
                async with aiofiles.open(tmp_dest, "wb") as out:
                    while True:
                        chunk = await file.read(CHUNK)
                        if not chunk:
                            break
                        written += len(chunk)
                        if max_bytes and written > max_bytes:
                            raise HTTPException(
                                status_code=413,
                                detail=f"{safe_name} is larger than {MAX_FILE_MB:g} MB",
                            )
                        await out.write(chunk)
                os.replace(tmp_dest, dest)
            except Exception:
                tmp_dest.unlink(missing_ok=True)
                raise

            _upload_bytes_total += written
            uploaded.append(file_info(dest))

        await broadcast({"type": "new_files", "data": uploaded})
        return 200, {"uploaded": uploaded}

    return await run_idempotent(cache_key, execute)


@app.get("/files")
async def list_files():
    return get_files()


@app.post("/send-text")
async def send_text(request: Request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"error": "Invalid JSON"})
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"error": "Invalid JSON"})
    raw_text = body.get("text", "")
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    if not text:
        return JSONResponse(status_code=400, content={"error": "Empty text"})

    cache_key = idempotency_cache_key(request, "send_text")

    async def execute() -> tuple[int, dict]:
        payload = {
            "type": "text_message",
            "data": {"id": uuid.uuid4().hex[:8], "text": text, "sent_at": time.time()},
        }
        await broadcast(payload)
        return 200, {"sent": True}

    return await run_idempotent(cache_key, execute)


@app.post("/chat/send")
async def send_chat(request: Request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"error": "Invalid JSON"})
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"error": "Invalid JSON"})
    raw_text = body.get("text", "")
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    raw_client_id = body.get("client_id", "")
    client_id = raw_client_id if isinstance(raw_client_id, str) else ""
    if not text:
        return JSONResponse(status_code=400, content={"error": "Empty text"})

    cache_key = idempotency_cache_key(request, "chat_send")

    async def execute() -> tuple[int, dict]:
        payload = {
            "type": "chat_message",
            "data": {
                "id": uuid.uuid4().hex[:8],
                "text": text,
                "client_id": client_id,
                "sent_at": time.time(),
            },
        }
        await broadcast(payload)
        return 200, {"sent": True}

    return await run_idempotent(cache_key, execute)


@app.get("/download/{filename}")
async def download_file(filename: str):
    global _download_bytes_total
    path = safe_path(filename)
    if not path or not is_active_file(path):
        return JSONResponse(status_code=404, content={"error": "File not found"})
    _download_bytes_total += path.stat().st_size
    parts = filename.split("_", 2)
    original_name = parts[2] if len(parts) >= 3 else filename
    return FileResponse(path, filename=original_name, media_type="application/octet-stream")


@app.get("/download-zip/{batch}")
async def download_zip(batch: str):
    """Download every file of one upload group as a single ZIP."""
    global _download_bytes_total
    if not batch.isdigit():
        raise HTTPException(status_code=400, detail="Bad batch id")
    members = [f for f in UPLOAD_DIR.iterdir() if is_active_file(f) and f.name.startswith(batch + "_")]
    if not members:
        raise HTTPException(status_code=404, detail="Nothing in this group")

    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".zip")
    tmp.close()

    def build():
        # ZIP_STORED: no compression, much faster (most files are already compressed)
        with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_STORED) as z:
            used = set()
            for f in members:
                name = f.name.split("_", 2)[2] if f.name.count("_") >= 2 else f.name
                base, n = name, 1
                while name in used:
                    stem, dot, ext = base.rpartition(".")
                    name = f"{stem}({n}).{ext}" if dot else f"{base}({n})"
                    n += 1
                used.add(name)
                z.write(f, name)

    await asyncio.to_thread(build)
    _download_bytes_total += Path(tmp.name).stat().st_size
    return FileResponse(
        tmp.name,
        filename=f"droplink-{batch}.zip",
        media_type="application/zip",
        background=BackgroundTask(lambda: os.unlink(tmp.name)),
    )


@app.delete("/files/{filename}")
async def delete_file(filename: str):
    path = safe_path(filename)
    if path and is_active_file(path):
        path.unlink()
    await broadcast({"type": "deleted", "data": {"filename": filename}})
    return {"deleted": filename}


@app.delete("/files")
async def clear_all():
    for f in UPLOAD_DIR.iterdir():
        if is_active_file(f):
            f.unlink()
    await broadcast({"type": "cleared"})
    return {"cleared": True}


# Serve built React frontend — must be LAST
STATIC_DIR = BASE_DIR / "static"
if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
