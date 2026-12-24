import asyncio
from datetime import datetime, timezone
import hashlib
import hmac
import ipaddress
import json
import math
import os
import re
import secrets
import shutil
import string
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

ROOM_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$")
ROOM_MAX_FAILED_ATTEMPTS = 4
ROOM_LOCKOUT_SEC = 900
ROOM_MIN_EXPIRY_SEC = 86400
ROOM_MAX_EXPIRY_SEC = 7 * 86400
_room_tokens: dict[str, dict] = {}
_room_locks: dict[str, asyncio.Lock] = {}
_room_open_attempts: dict[str, dict] = {}
_client_rooms: dict[str, set[str]] = defaultdict(set)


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
    if path == "/rooms/open":
        return "/rooms/open"
    if path.startswith("/rooms/"):
        parts = path.split("/")
        if len(parts) >= 4 and parts[3] == "download":
            return "/rooms/{room_id}/download/{filename}"
        if len(parts) >= 4 and parts[3] == "download-zip":
            return "/rooms/{room_id}/download-zip/{batch}"
        if len(parts) >= 4 and parts[3] in {"open", "files", "upload", "close"}:
            return f"/rooms/{{room_id}}/{parts[3]}"
        return "/rooms/{room_id}"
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


def get_rooms_dir() -> Path:
    return UPLOAD_DIR / ".rooms"


def get_room_lock(room_id: str) -> asyncio.Lock:
    return _room_locks.setdefault(room_id, asyncio.Lock())


def room_dir_for(room_id: str) -> Path | None:
    if not ROOM_ID_RE.match(room_id):
        return None
    rooms_root = get_rooms_dir().resolve()
    target = (rooms_root / room_id).resolve()
    if target.parent != rooms_root:
        return None
    return target


def safe_room_path(room_dir: Path, filename: str) -> Path | None:
    p = (room_dir / filename).resolve()
    if room_dir.resolve() not in p.parents:
        return None
    return p


def invalidate_room_tokens(room_id: str) -> None:
    stale = [tok for tok, info in _room_tokens.items() if info.get("room_id") == room_id]
    for tok in stale:
        _room_tokens.pop(tok, None)


def wipe_room(room_id: str) -> None:
    rdir = room_dir_for(room_id)
    if rdir and rdir.exists():
        shutil.rmtree(rdir, ignore_errors=True)
    invalidate_room_tokens(room_id)
    for rooms in _client_rooms.values():
        rooms.discard(room_id)


def save_room_meta(rdir: Path, meta: dict) -> None:
    tmp_meta = rdir / ".meta.json.tmp"
    tmp_meta.write_text(json.dumps(meta), encoding="utf-8")
    os.replace(tmp_meta, rdir / ".meta.json")


def load_room_meta(room_id: str) -> dict | None:
    rdir = room_dir_for(room_id)
    if not rdir or not rdir.is_dir():
        return None
    meta_path = rdir / ".meta.json"
    if not meta_path.is_file():
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if float(meta.get("expires_at", 0)) <= time.time():
        wipe_room(room_id)
        return None
    return meta


def generate_room_id() -> str:
    rooms_dir = get_rooms_dir()
    for _ in range(16):
        candidate = f"room-{secrets.token_hex(4)}"
        if not (rooms_dir / candidate).exists():
            return candidate
    return f"room-{uuid.uuid4().hex[:10]}"


def generate_room_code(room_id: str, request: Request) -> str:
    """Generate a 6-char code (4 letters + 2 digits in randomized positions)."""
    client_info = f"{request.client.host}:{request.client.port}" if request.client else "unknown"
    context_blob = "|".join([
        str(time.time_ns()),
        datetime.now(timezone.utc).isoformat(),
        room_id,
        client_info,
        request.headers.get("user-agent", ""),
        request.headers.get("accept-language", ""),
    ]).encode("utf-8")
    digest = hashlib.sha256(secrets.token_bytes(32) + context_blob).digest()

    letters = [
        string.ascii_uppercase[(digest[i] ^ secrets.randbelow(256)) % len(string.ascii_uppercase)]
        for i in range(4)
    ]
    digits = [
        string.digits[(digest[4 + i] ^ secrets.randbelow(256)) % len(string.digits)]
        for i in range(2)
    ]
    chars = letters + digits
    for i in range(len(chars) - 1, 0, -1):
        j = (secrets.randbelow(i + 1) + digest[6 + i]) % (i + 1)
        chars[i], chars[j] = chars[j], chars[i]
    return "".join(chars)


def hash_room_code(code: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256",
        code.encode("utf-8"),
        salt.encode("utf-8"),
        100_000,
    ).hex()


def _parse_ip(raw: str) -> str | None:
    try:
        return str(ipaddress.ip_address(raw.strip()))
    except ValueError:
        return None


def get_client_ip(request: Request) -> str:
    peer = request.client.host if request.client and request.client.host else ""
    peer_ip = _parse_ip(peer)
    # Only trust forwarded headers when the immediate peer is a local/private reverse proxy.
    is_trusted_proxy = False
    if peer_ip:
        addr = ipaddress.ip_address(peer_ip)
        is_trusted_proxy = addr.is_private or addr.is_loopback or addr.is_link_local

    if is_trusted_proxy:
        for hdr in ("cf-connecting-ip", "x-real-ip"):
            val = request.headers.get(hdr, "").strip()
            parsed = _parse_ip(val) if val else None
            if parsed:
                return parsed
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            for part in xff.split(","):
                parsed = _parse_ip(part)
                if parsed:
                    return parsed

    return peer_ip or peer or "unknown"


def find_room_by_code(code: str) -> tuple[str, Path, dict] | None:
    rooms_dir = get_rooms_dir()
    if not rooms_dir.is_dir():
        return None
    for entry in list(rooms_dir.iterdir()):
        if not entry.is_dir():
            continue
        meta = load_room_meta(entry.name)
        if not meta:
            continue
        expected_hash = meta.get("code_hash", "")
        candidate_hash = hash_room_code(code, meta.get("salt", ""))
        if expected_hash and hmac.compare_digest(candidate_hash, expected_hash):
            return entry.name, entry, meta
    return None


def get_room_files(rdir: Path) -> list[dict]:
    files = [file_info(f) for f in rdir.iterdir() if is_active_file(f)]
    files.sort(key=lambda x: x["uploaded_at"], reverse=True)
    return files


def require_room_token(room_id: str, request: Request, token_query: str | None = None) -> tuple[Path, dict]:
    token = (request.headers.get("x-room-token") or token_query or "").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Room session token required.")
    info = _room_tokens.get(token)
    now = time.time()
    if not info or info.get("room_id") != room_id or float(info.get("expires_at", 0)) <= now:
        if info and float(info.get("expires_at", 0)) <= now:
            _room_tokens.pop(token, None)
        raise HTTPException(status_code=401, detail="Invalid or expired room session.")

    meta = load_room_meta(room_id)
    rdir = room_dir_for(room_id)
    if not meta or not rdir:
        raise HTTPException(status_code=404, detail="Room not found or expired.")
    return rdir, meta


def cleanup_expired_rooms() -> None:
    now = time.time()
    stale_tokens = [tok for tok, info in _room_tokens.items() if float(info.get("expires_at", 0)) <= now]
    for tok in stale_tokens:
        _room_tokens.pop(tok, None)

    rooms_dir = get_rooms_dir()
    if not rooms_dir.is_dir():
        return
    for entry in list(rooms_dir.iterdir()):
        try:
            if entry.is_dir():
                load_room_meta(entry.name)
        except Exception:
            pass


async def cleanup_loop():
    """Delete expired public files and expired private rooms."""
    while True:
        await asyncio.sleep(300)
        cleanup_expired_rooms()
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


@app.post("/rooms")
async def create_room(request: Request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"detail": "Invalid JSON"})
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"detail": "Invalid JSON"})

    if body.get("acknowledge_risk") is not True:
        raise HTTPException(
            status_code=400,
            detail="You must acknowledge that sensitive/personal data is not allowed.",
        )

    room_id = generate_room_id()

    now = time.time()
    raw_expires_at = body.get("expires_at")
    raw_expiry_days = body.get("expiry_days")
    expires_at: float | None = None

    if raw_expires_at is not None and raw_expires_at != "":
        if isinstance(raw_expires_at, (int, float)) and not isinstance(raw_expires_at, bool):
            expires_at = float(raw_expires_at)
        elif isinstance(raw_expires_at, str):
            try:
                parsed = datetime.fromisoformat(raw_expires_at.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                expires_at = parsed.timestamp()
            except ValueError:
                raise HTTPException(status_code=400, detail="Invalid expiry date/time format.")
        else:
            raise HTTPException(status_code=400, detail="Invalid expiry date/time.")
    elif raw_expiry_days is not None:
        if isinstance(raw_expiry_days, bool):
            raise HTTPException(status_code=400, detail="Invalid expiry_days.")
        try:
            days = float(raw_expiry_days)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Invalid expiry_days.")
        expires_at = now + days * 86400
    else:
        expires_at = now + 2 * 86400

    if not math.isfinite(expires_at):
        raise HTTPException(status_code=400, detail="Invalid expiry date/time.")

    if expires_at <= now + ROOM_MIN_EXPIRY_SEC:
        raise HTTPException(
            status_code=400,
            detail="Expiry must be strictly more than 1 day (24 hours) in the future.",
        )
    if expires_at > now + ROOM_MAX_EXPIRY_SEC + 60:
        raise HTTPException(
            status_code=400,
            detail="Expiry cannot exceed 7 days in the future.",
        )

    lock = get_room_lock(room_id)
    async with lock:
        if load_room_meta(room_id) is not None:
            raise HTTPException(status_code=409, detail="Room ID already exists. Choose another name.")

        rdir = room_dir_for(room_id)
        if not rdir:
            raise HTTPException(status_code=400, detail="Invalid room ID.")
        rdir.mkdir(parents=True, exist_ok=True)

        code = generate_room_code(room_id, request)
        for _ in range(16):
            if not find_room_by_code(code):
                break
            code = generate_room_code(room_id, request)
        salt = secrets.token_hex(16)
        code_hash = hash_room_code(code, salt)
        meta = {
            "room_id": room_id,
            "salt": salt,
            "code_hash": code_hash,
            "created_at": now,
            "expires_at": expires_at,
            "failed_attempts": 0,
        }
        save_room_meta(rdir, meta)

        token = secrets.token_urlsafe(32)
        _room_tokens[token] = {"room_id": room_id, "expires_at": expires_at}
        _client_rooms[get_client_ip(request)].add(room_id)

    return JSONResponse(
        status_code=201,
        content={
            "room_id": room_id,
            "code": code,
            "token": token,
            "created_at": now,
            "expires_at": expires_at,
        },
    )


@app.post("/rooms/open")
async def open_room_by_code(request: Request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"detail": "Invalid JSON"})
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"detail": "Invalid JSON"})

    raw_code = body.get("code", "")
    code = raw_code.strip().upper() if isinstance(raw_code, str) else ""
    if not code:
        raise HTTPException(status_code=400, detail="Room code is required.")

    client_ip = get_client_ip(request)
    now = time.time()
    attempt_state = _room_open_attempts.get(client_ip)
    if attempt_state and float(attempt_state.get("locked_until", 0)) > now:
        return JSONResponse(
            status_code=403,
            content={
                "detail": "Too many wrong attempts. Access is locked and session-bound room data has been wiped.",
                "wiped": True,
                "locked": True,
                "attempts_remaining": 0,
            },
        )
    if attempt_state and float(attempt_state.get("locked_until", 0)) > 0:
        _room_open_attempts.pop(client_ip, None)
        attempt_state = None

    match = find_room_by_code(code)
    if not match:
        count = int((attempt_state or {}).get("count", 0)) + 1
        if count >= ROOM_MAX_FAILED_ATTEMPTS:
            _room_open_attempts[client_ip] = {
                "count": count,
                "locked_until": now + ROOM_LOCKOUT_SEC,
            }
            session_token = (request.headers.get("x-room-token") or "").strip()
            if session_token and session_token in _room_tokens:
                bound_rid = _room_tokens[session_token].get("room_id")
                if bound_rid:
                    wipe_room(bound_rid)
            session_rid = (request.headers.get("x-room-session") or "").strip()
            if session_rid and ROOM_ID_RE.match(session_rid):
                wipe_room(session_rid)
            for bound_rid in list(_client_rooms.pop(client_ip, set())):
                wipe_room(bound_rid)
            return JSONResponse(
                status_code=403,
                content={
                    "detail": "4th wrong attempt: access locked and room data has been permanently wiped.",
                    "wiped": True,
                    "locked": True,
                    "attempts_remaining": 0,
                },
            )
        _room_open_attempts[client_ip] = {"count": count, "locked_until": 0.0}
        remaining = ROOM_MAX_FAILED_ATTEMPTS - count
        return JSONResponse(
            status_code=401,
            content={
                "detail": f"Incorrect code. {remaining} attempt(s) remaining before lockout and wipe.",
                "wiped": False,
                "attempts_remaining": remaining,
            },
        )

    room_id, rdir, meta = match
    lock = get_room_lock(room_id)
    async with lock:
        meta = load_room_meta(room_id)
        if not meta:
            raise HTTPException(status_code=404, detail="Room not found or expired.")
        _room_open_attempts.pop(client_ip, None)
        meta["failed_attempts"] = 0
        save_room_meta(rdir, meta)
        token = secrets.token_urlsafe(32)
        _room_tokens[token] = {"room_id": room_id, "expires_at": meta["expires_at"]}
        _client_rooms[client_ip].add(room_id)

    return {
        "room_id": room_id,
        "token": token,
        "created_at": meta["created_at"],
        "expires_at": meta["expires_at"],
    }


@app.post("/rooms/{room_id}/close")
async def close_room(room_id: str, request: Request):
    token = (request.headers.get("x-room-token") or "").strip()
    if token and token in _room_tokens and _room_tokens[token].get("room_id") == room_id:
        _room_tokens.pop(token, None)
    return {"closed": True}


@app.get("/rooms/{room_id}/files")
async def list_room_files(room_id: str, request: Request):
    rdir, meta = require_room_token(room_id, request)
    return {
        "room_id": room_id,
        "expires_at": meta["expires_at"],
        "files": get_room_files(rdir),
    }


@app.post("/rooms/{room_id}/upload")
async def upload_room_files(room_id: str, request: Request, files: List[UploadFile] = File(...)):
    rdir, _meta = require_room_token(room_id, request)
    cache_key = idempotency_cache_key(request, f"room_upload:{room_id}")

    async def execute() -> tuple[int, dict]:
        global _upload_bytes_total
        batch = str(int(time.time()))
        uploaded = []
        max_bytes = int(MAX_FILE_MB * 1024 * 1024) if MAX_FILE_MB > 0 else 0

        for file in files:
            safe_name = Path(file.filename or "file").name or "file"
            uid = f"{batch}_{uuid.uuid4().hex[:6]}_{safe_name}"
            dest = rdir / uid
            tmp_dest = rdir / f".{uid}.part"
            written = 0
            try:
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

        return 200, {"uploaded": uploaded}

    return await run_idempotent(cache_key, execute)


@app.get("/rooms/{room_id}/download/{filename}")
async def download_room_file(room_id: str, filename: str, request: Request, token: str | None = None):
    global _download_bytes_total
    rdir, _meta = require_room_token(room_id, request, token_query=token)
    path = safe_room_path(rdir, filename)
    if not path or not is_active_file(path):
        return JSONResponse(status_code=404, content={"error": "File not found"})
    _download_bytes_total += path.stat().st_size
    parts = filename.split("_", 2)
    original_name = parts[2] if len(parts) >= 3 else filename
    return FileResponse(path, filename=original_name, media_type="application/octet-stream")


@app.get("/rooms/{room_id}/download-zip/{batch}")
async def download_room_zip(room_id: str, batch: str, request: Request, token: str | None = None):
    global _download_bytes_total
    rdir, _meta = require_room_token(room_id, request, token_query=token)
    if not batch.isdigit():
        raise HTTPException(status_code=400, detail="Bad batch id")
    members = [f for f in rdir.iterdir() if is_active_file(f) and f.name.startswith(batch + "_")]
    if not members:
        raise HTTPException(status_code=404, detail="Nothing in this group")

    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".zip")
    tmp.close()

    def build():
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
        filename=f"droplink-{room_id}-{batch}.zip",
        media_type="application/zip",
        background=BackgroundTask(lambda: os.unlink(tmp.name)),
    )


@app.delete("/rooms/{room_id}/files/{filename}")
async def delete_room_file(room_id: str, filename: str, request: Request):
    rdir, _meta = require_room_token(room_id, request)
    path = safe_room_path(rdir, filename)
    if path and is_active_file(path):
        path.unlink()
    return {"deleted": filename}


@app.delete("/rooms/{room_id}/files")
async def clear_room_files(room_id: str, request: Request):
    rdir, _meta = require_room_token(room_id, request)
    for f in rdir.iterdir():
        if is_active_file(f):
            f.unlink()
    return {"cleared": True}


# Serve built React frontend — must be LAST
STATIC_DIR = BASE_DIR / "static"
if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
