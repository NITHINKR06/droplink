import os
import uuid
import time
import json
import zipfile
import tempfile
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List, Set

import aiofiles
from fastapi import FastAPI, UploadFile, File, WebSocket, WebSocketDisconnect, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask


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

# Use /tmp/uploads on hosted platforms (Render/Railway), local otherwise
UPLOAD_DIR = Path(os.environ.get("UPLOAD_DIR", "uploads"))
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Auto-delete files older than N hours (0 = keep forever)
EXPIRY_HOURS = float(os.environ.get("EXPIRY_HOURS", "0"))
# Max size per file in MB (0 = unlimited)
MAX_FILE_MB = float(os.environ.get("MAX_FILE_MB", "0"))

CHUNK = 1024 * 1024  # 1 MB

connected_clients: Set[WebSocket] = set()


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
    files = [file_info(f) for f in UPLOAD_DIR.iterdir() if f.is_file()]
    files.sort(key=lambda x: x["uploaded_at"], reverse=True)
    return files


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
                if f.is_file() and f.stat().st_mtime < cutoff:
                    f.unlink()
                    await broadcast({"type": "deleted", "data": {"filename": f.name}})
            except Exception:
                pass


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
async def upload_files(files: List[UploadFile] = File(...)):
    # Every file in one drop shares the same batch id (the upload time),
    # which is what the UI uses to group files together.
    batch = str(int(time.time()))
    uploaded = []
    max_bytes = int(MAX_FILE_MB * 1024 * 1024) if MAX_FILE_MB > 0 else 0

    for file in files:
        safe_name = Path(file.filename or "file").name or "file"
        uid = f"{batch}_{uuid.uuid4().hex[:6]}_{safe_name}"
        dest = UPLOAD_DIR / uid
        written = 0
        # async chunked write: does not block the event loop (WebSocket, other downloads)
        async with aiofiles.open(dest, "wb") as out:
            while True:
                chunk = await file.read(CHUNK)
                if not chunk:
                    break
                written += len(chunk)
                if max_bytes and written > max_bytes:
                    await out.close()
                    dest.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail=f"{safe_name} is larger than {MAX_FILE_MB:g} MB")
                await out.write(chunk)
        uploaded.append(file_info(dest))

    await broadcast({"type": "new_files", "data": uploaded})
    return {"uploaded": uploaded}


@app.get("/files")
async def list_files():
    return get_files()


@app.post("/send-text")
async def send_text(request: Request):
    body = await request.json()
    text = body.get("text", "").strip()
    if not text:
        return JSONResponse(status_code=400, content={"error": "Empty text"})
    payload = {
        "type": "text_message",
        "data": {"id": uuid.uuid4().hex[:8], "text": text, "sent_at": time.time()},
    }
    await broadcast(payload)
    return {"sent": True}


@app.post("/chat/send")
async def send_chat(request: Request):
    body = await request.json()
    text = body.get("text", "").strip()
    client_id = body.get("client_id", "")
    if not text:
        return JSONResponse(status_code=400, content={"error": "Empty text"})
    payload = {
        "type": "chat_message",
        "data": {"id": uuid.uuid4().hex[:8], "text": text, "client_id": client_id, "sent_at": time.time()},
    }
    await broadcast(payload)
    return {"sent": True}


@app.get("/download/{filename}")
async def download_file(filename: str):
    path = safe_path(filename)
    if not path or not path.is_file():
        return JSONResponse(status_code=404, content={"error": "File not found"})
    parts = filename.split("_", 2)
    original_name = parts[2] if len(parts) >= 3 else filename
    return FileResponse(path, filename=original_name, media_type="application/octet-stream")


@app.get("/download-zip/{batch}")
async def download_zip(batch: str):
    """Download every file of one upload group as a single ZIP."""
    if not batch.isdigit():
        raise HTTPException(status_code=400, detail="Bad batch id")
    members = [f for f in UPLOAD_DIR.iterdir() if f.is_file() and f.name.startswith(batch + "_")]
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
    return FileResponse(
        tmp.name,
        filename=f"droplink-{batch}.zip",
        media_type="application/zip",
        background=BackgroundTask(lambda: os.unlink(tmp.name)),
    )


@app.delete("/files/{filename}")
async def delete_file(filename: str):
    path = safe_path(filename)
    if path and path.is_file():
        path.unlink()
    await broadcast({"type": "deleted", "data": {"filename": filename}})
    return {"deleted": filename}


@app.delete("/files")
async def clear_all():
    for f in UPLOAD_DIR.iterdir():
        if f.is_file():
            f.unlink()
    await broadcast({"type": "cleared"})
    return {"cleared": True}


# Serve built React frontend — must be LAST
STATIC_DIR = Path("static")
if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory="static", html=True), name="static")
