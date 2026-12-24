import React, { useState, useEffect, useRef, useCallback } from "react";
import "./App.css";

const API = "";
const WS_URL = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`;
const ROOM_SESSION_KEY = "droplink_active_room";
const ROOM_DAY_PRESETS = [2, 3, 5, 7];

function toLocalDateTimeInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function getRoomExpiryBounds() {
  const now = Date.now();
  const minRoundedMs = Math.ceil((now + 24 * 3600 * 1000 + 60 * 1000) / 60000) * 60000;
  const minDate = new Date(minRoundedMs);
  const maxDate = new Date(now + 7 * 24 * 3600 * 1000);
  return {
    min: toLocalDateTimeInput(minDate),
    max: toLocalDateTimeInput(maxDate),
    minMs: now + 24 * 3600 * 1000,
    maxMs: now + 7 * 24 * 3600 * 1000,
  };
}

function defaultExpiryForDays(days) {
  return toLocalDateTimeInput(new Date(Date.now() + days * 24 * 3600 * 1000));
}

function isDevToolsSizeOpen() {
  if (typeof window === "undefined") return false;
  if (!window.outerWidth || !window.outerHeight) return false;
  const widthDelta = Math.abs(window.outerWidth - window.innerWidth);
  const heightDelta = Math.abs(window.outerHeight - window.innerHeight);
  return widthDelta > 160 || heightDelta > 220;
}

function readStoredRoomSession() {
  try {
    const raw = window.sessionStorage?.getItem(ROOM_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.room_id || !parsed.token || !parsed.expires_at) return null;
    if (parsed.expires_at * 1000 <= Date.now()) {
      window.sessionStorage.removeItem(ROOM_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveStoredRoomSession(session) {
  try {
    if (!session) {
      window.sessionStorage?.removeItem(ROOM_SESSION_KEY);
    } else {
      window.sessionStorage?.setItem(ROOM_SESSION_KEY, JSON.stringify(session));
    }
  } catch {
    // Ignore storage errors
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dayLabel(ts) {
  const d = new Date(ts * 1000);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

// Group files by upload batch (files dropped together), newest group first
function groupFiles(files) {
  const map = new Map();
  files.forEach((f) => {
    const key = f.batch || String(Math.floor(f.uploaded_at));
    if (!map.has(key)) map.set(key, { batch: key, ts: Number(key) || f.uploaded_at, files: [] });
    map.get(key).files.push(f);
  });
  return Array.from(map.values()).sort((a, b) => b.ts - a.ts);
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);

function getExtBadge(ext, name = "") {
  const raw = (ext || (name.includes(".") ? "." + name.split(".").pop() : "")).replace(/^\./, "");
  return (raw.slice(0, 4) || "FILE").toUpperCase();
}

function formatEta(loaded, total, startedAt) {
  const elapsedSec = Math.max((Date.now() - startedAt) / 1000, 0.1);
  const speed = loaded / elapsedSec;
  if (!speed || !total) return "Calculating...";
  const speedText = `${formatSize(speed)}/s`;
  const remainingSec = Math.max(Math.round((total - loaded) / speed), 0);
  if (remainingSec < 2) return `${speedText} · finishing up`;
  if (remainingSec < 60) return `${speedText} · about ${remainingSec} seconds left`;
  const mins = Math.ceil(remainingSec / 60);
  return `${speedText} · about ${mins} min left`;
}

function readDirectoryEntries(reader) {
  return new Promise((resolve) => {
    const all = [];
    const readNext = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(all);
            return;
          }
          all.push(...batch);
          readNext();
        },
        () => resolve(all)
      );
    };
    readNext();
  });
}

async function readEntryFiles(entry) {
  if (!entry) return [];
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => resolve([file]),
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const entries = await readDirectoryEntries(entry.createReader());
    const nested = await Promise.all(entries.map(readEntryFiles));
    return nested.flat();
  }
  return [];
}

export async function collectDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length > 0) {
    const nested = await Promise.all(entries.map(readEntryFiles));
    return nested.flat();
  }
  return Array.from(dataTransfer?.files || []);
}

function createClientId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  if (typeof AbortController === "undefined") {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFilesWithRetry(retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(`${API}/files`, {}, 8000);
      if (res.ok) return await res.json();
      if (res.status < 500) throw new Error(`HTTP ${res.status}`);
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function ArrowTrayIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4v12m0 0l-5-5m5 5l5-5M5 20h14" />
    </svg>
  );
}

export default function App() {
  const [files, setFiles] = useState([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadItems, setUploadItems] = useState([]);
  const [uploadEta, setUploadEta] = useState("Preparing upload...");
  const [connected, setConnected] = useState(false);
  const [toast, setToast] = useState(null);
  const [progress, setProgress] = useState(0);
  const [textInput, setTextInput] = useState("");
  const [texts, setTexts] = useState([]);
  const [previewFile, setPreviewFile] = useState(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [unreadCount, setUnreadCount] = useState(0);

  // Private Room state
  const [roomPanelOpen, setRoomPanelOpen] = useState(false);
  const [roomTab, setRoomTab] = useState("create");
  const [expiryDaysPreset, setExpiryDaysPreset] = useState(2);
  const [expiryDateTime, setExpiryDateTime] = useState(() => defaultExpiryForDays(2));
  const [ackRisk, setAckRisk] = useState(false);
  const [roomError, setRoomError] = useState("");
  const [roomBusy, setRoomBusy] = useState(false);
  const [createdCredentials, setCreatedCredentials] = useState(null);
  const [openRoomCodeInput, setOpenRoomCodeInput] = useState("");
  const [activeRoom, setActiveRoom] = useState(null);
  const [roomFiles, setRoomFiles] = useState([]);
  const [devtoolsBlocked, setDevtoolsBlocked] = useState(false);
  const roomFileInputRef = useRef(null);
  const activeRoomRef = useRef(null);
  const devtoolsBlockedRef = useRef(false);
  activeRoomRef.current = activeRoom;
  devtoolsBlockedRef.current = devtoolsBlocked;
  const wsRef = useRef(null);
  const wsAttemptRef = useRef(0);
  const wsRetryTimerRef = useRef(null);
  const toastTimerRef = useRef(null);
  const unmountedRef = useRef(false);
  const xhrRef = useRef(null);
  const dropRef = useRef(null);
  const fileInputRef = useRef(null);
  const chatMessagesRef = useRef(null);
  const chatOpenRef = useRef(false);
  const clientId = useRef(createClientId());

  const showToast = (msg, type = "success") => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg, type });
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3000);
  };

  const connectWS = useCallback(() => {
    if (unmountedRef.current) return;
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
      wsAttemptRef.current = 0;
      setConnected(true);
    };
    ws.onclose = () => {
      setConnected(false);
      if (unmountedRef.current) return;
      const baseDelay = Math.min(30000, 1000 * 2 ** wsAttemptRef.current);
      const jitter = Math.floor(Math.random() * 500);
      wsAttemptRef.current += 1;
      wsRetryTimerRef.current = setTimeout(connectWS, baseDelay + jitter);
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "files") setFiles(msg.data);
      else if (msg.type === "new_files")
        setFiles((prev) => {
          const seen = new Set(prev.map((f) => f.filename));
          const fresh = msg.data.filter((f) => !seen.has(f.filename));
          return [...fresh, ...prev];
        });
      else if (msg.type === "deleted")
        setFiles((prev) => prev.filter((f) => f.filename !== msg.data.filename));
      else if (msg.type === "cleared") setFiles([]);
      else if (msg.type === "text_message")
        setTexts((prev) => [msg.data, ...prev]);
      else if (msg.type === "chat_message") {
        setChatMessages((prev) => [...prev, msg.data]);
        if (!chatOpenRef.current) setUnreadCount((prev) => prev + 1);
      }
    };
  }, []);

  const sendText = async () => {
    if (!textInput.trim()) return;
    try {
      const res = await fetchWithTimeout(`${API}/send-text`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": createClientId(),
        },
        body: JSON.stringify({ text: textInput }),
      });
      if (!res.ok) throw new Error();
      setTextInput("");
    } catch {
      showToast("Failed to send text", "error");
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    connectWS();
    fetchFilesWithRetry()
      .then((initialFiles) => {
        if (!unmountedRef.current) setFiles(initialFiles);
      })
      .catch(() => {});

    const storedRoom = readStoredRoomSession();
    if (storedRoom) {
      fetchWithTimeout(`${API}/rooms/${encodeURIComponent(storedRoom.room_id)}/files`, {
        headers: { "X-Room-Token": storedRoom.token },
      })
        .then(async (res) => {
          if (!res.ok) throw new Error("Session invalid");
          const data = await res.json();
          if (unmountedRef.current) return;
          const restored = {
            room_id: data.room_id || storedRoom.room_id,
            token: storedRoom.token,
            expires_at: data.expires_at || storedRoom.expires_at,
          };
          saveStoredRoomSession(restored);
          setActiveRoom(restored);
          setRoomFiles(Array.isArray(data.files) ? data.files : []);
          setRoomPanelOpen(true);
        })
        .catch(() => {
          saveStoredRoomSession(null);
        });
    }

    return () => {
      unmountedRef.current = true;
      if (wsRetryTimerRef.current) clearTimeout(wsRetryTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      wsRef.current?.close();
    };
  }, [connectWS]);

  useEffect(() => {
    chatMessagesRef.current?.scrollTo({ top: chatMessagesRef.current.scrollHeight });
  }, [chatMessages, chatOpen]);

  const toggleChat = () => {
    setChatOpen((prev) => {
      const next = !prev;
      chatOpenRef.current = next;
      if (next) setUnreadCount(0);
      return next;
    });
  };

  const sendChat = async () => {
    if (!chatInput.trim()) return;
    try {
      const res = await fetchWithTimeout(`${API}/chat/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": createClientId(),
        },
        body: JSON.stringify({ text: chatInput, client_id: clientId.current }),
      });
      if (!res.ok) throw new Error();
      setChatInput("");
    } catch {
      showToast("Failed to send message", "error");
    }
  };

  const roomGuardActive = roomPanelOpen && (Boolean(activeRoom) || roomTab === "open");

  useEffect(() => {
    if (!roomGuardActive) {
      setDevtoolsBlocked(false);
      return undefined;
    }

    const checkSize = () => {
      setDevtoolsBlocked(isDevToolsSizeOpen());
    };
    checkSize();

    const onKeyDown = (e) => {
      const key = (e.key || "").toUpperCase();
      const ctrlOrMeta = e.ctrlKey || e.metaKey;
      const isInspectShortcut =
        key === "F12" ||
        (ctrlOrMeta && e.shiftKey && ["I", "J", "C"].includes(key)) ||
        (ctrlOrMeta && key === "U");
      if (isInspectShortcut) {
        e.preventDefault();
        e.stopPropagation();
        setDevtoolsBlocked(true);
      }
    };

    const onContextMenu = (e) => {
      e.preventDefault();
    };

    window.addEventListener("resize", checkSize);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    const interval = setInterval(checkSize, 1000);

    return () => {
      window.removeEventListener("resize", checkSize);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
      clearInterval(interval);
    };
  }, [roomGuardActive]);

  const toggleRoomPanel = () => {
    setRoomError("");
    setRoomPanelOpen((prev) => !prev);
  };

  const selectExpiryPreset = (days) => {
    setExpiryDaysPreset(days);
    setExpiryDateTime(defaultExpiryForDays(days));
    setRoomError("");
  };

  const handleCreateRoom = async (e) => {
    e.preventDefault();
    setRoomError("");
    if (!ackRisk) {
      setRoomError("Please acknowledge the risk notice before creating a room.");
      return;
    }
    const parsedTime = new Date(expiryDateTime).getTime();
    const bounds = getRoomExpiryBounds();
    if (!expiryDateTime || Number.isNaN(parsedTime)) {
      setRoomError("Please select a valid expiry date and time.");
      return;
    }
    if (parsedTime <= bounds.minMs) {
      setRoomError("Expiry must be strictly more than 1 day (24 hours) in the future.");
      return;
    }
    if (parsedTime > bounds.maxMs + 60 * 1000) {
      setRoomError("Expiry cannot exceed 7 days in the future.");
      return;
    }

    setRoomBusy(true);
    try {
      const res = await fetchWithTimeout(`${API}/rooms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expires_at: new Date(parsedTime).toISOString(),
          acknowledge_risk: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRoomError(data.detail || "Failed to create room.");
        return;
      }
      const session = {
        room_id: data.room_id,
        token: data.token,
        expires_at: data.expires_at,
      };
      saveStoredRoomSession(session);
      setActiveRoom(session);
      setRoomFiles([]);
      setCreatedCredentials({ room_id: data.room_id, code: data.code });
      setAckRisk(false);
      showToast("Private room created!");
    } catch {
      setRoomError("Network error while creating room.");
    } finally {
      setRoomBusy(false);
    }
  };

  const handleOpenRoom = async (e) => {
    e.preventDefault();
    setRoomError("");
    const code = openRoomCodeInput.trim().toUpperCase();
    if (!code) {
      setRoomError("Enter your 6-character code.");
      return;
    }

    setRoomBusy(true);
    try {
      const headers = { "Content-Type": "application/json" };
      const existing = activeRoomRef.current || readStoredRoomSession();
      if (existing?.token) headers["X-Room-Token"] = existing.token;
      if (existing?.room_id) headers["X-Room-Session"] = existing.room_id;

      const res = await fetchWithTimeout(`${API}/rooms/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRoomError(data.detail || "Failed to open room.");
        if (data.wiped) {
          clearStaleRoomSession();
        }
        return;
      }
      const session = {
        room_id: data.room_id,
        token: data.token,
        expires_at: data.expires_at,
      };
      saveStoredRoomSession(session);
      setActiveRoom(session);
      setCreatedCredentials(null);
      setOpenRoomCodeInput("");

      const filesRes = await fetchWithTimeout(`${API}/rooms/${encodeURIComponent(data.room_id)}/files`, {
        headers: { "X-Room-Token": data.token },
      });
      if (filesRes.ok) {
        const filesData = await filesRes.json();
        setRoomFiles(Array.isArray(filesData.files) ? filesData.files : []);
      } else {
        setRoomFiles([]);
      }
      showToast("Private room unlocked");
    } catch {
      setRoomError("Network error while opening room.");
    } finally {
      setRoomBusy(false);
    }
  };

  const closePreview = () => {
    setPreviewFile((prev) => {
      if (prev?.isObjectUrl && prev?.url) {
        URL.revokeObjectURL(prev.url);
      }
      return null;
    });
  };

  const clearStaleRoomSession = () => {
    saveStoredRoomSession(null);
    setActiveRoom(null);
    setRoomFiles([]);
    setCreatedCredentials(null);
    closePreview();
  };

  const downloadRoomResource = async (url, downloadName) => {
    const current = activeRoomRef.current;
    if (!current) return;
    try {
      const res = await fetchWithTimeout(url, {
        headers: { "X-Room-Token": current.token },
      });
      if (res.status === 401 || res.status === 404) {
        clearStaleRoomSession();
        setRoomError("Room session expired or room was wiped.");
        return;
      }
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = downloadName || "download";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
      showToast("Failed to download room file", "error");
    }
  };

  const openRoomPreview = async (file, dlUrl) => {
    const current = activeRoomRef.current;
    if (!current) return;
    try {
      const res = await fetchWithTimeout(dlUrl, {
        headers: { "X-Room-Token": current.token },
      });
      if (res.status === 401 || res.status === 404) {
        clearStaleRoomSession();
        setRoomError("Room session expired or room was wiped.");
        return;
      }
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      setPreviewFile({ ...file, url: objectUrl, downloadUrl: dlUrl, isObjectUrl: true });
    } catch {
      showToast("Failed to load room preview", "error");
    }
  };

  const leaveRoom = async () => {
    const current = activeRoomRef.current;
    clearStaleRoomSession();
    setRoomError("");
    if (current) {
      try {
        await fetchWithTimeout(`${API}/rooms/${encodeURIComponent(current.room_id)}/close`, {
          method: "POST",
          headers: { "X-Room-Token": current.token },
        });
      } catch {
        // Ignore close errors
      }
    }
  };

  const deleteRoomFile = async (filename) => {
    const current = activeRoomRef.current;
    if (!current) return;
    try {
      const res = await fetch(`${API}/rooms/${encodeURIComponent(current.room_id)}/files/${encodeURIComponent(filename)}`, {
        method: "DELETE",
        headers: { "X-Room-Token": current.token },
      });
      if (res.status === 401 || res.status === 404) {
        clearStaleRoomSession();
        setRoomError("Room session expired or room was wiped.");
        return;
      }
      if (!res.ok) throw new Error();
      setRoomFiles((prev) => prev.filter((f) => f.filename !== filename));
      showToast("File removed from room");
    } catch {
      showToast("Failed to remove room file", "error");
    }
  };

  const clearRoomFiles = async () => {
    const current = activeRoomRef.current;
    if (!current || !window.confirm("Clear all files in this room?")) return;
    try {
      const res = await fetch(`${API}/rooms/${encodeURIComponent(current.room_id)}/files`, {
        method: "DELETE",
        headers: { "X-Room-Token": current.token },
      });
      if (res.status === 401 || res.status === 404) {
        clearStaleRoomSession();
        setRoomError("Room session expired or room was wiped.");
        return;
      }
      if (!res.ok) throw new Error();
      setRoomFiles([]);
      showToast("Room files cleared");
    } catch {
      showToast("Failed to clear room files", "error");
    }
  };

  const uploadRef = useRef(null);

  const uploadFiles = async (fileList) => {
    const items = Array.from(fileList || []);
    if (!items.length) return;
    const targetRoom = roomPanelOpen ? activeRoomRef.current : null;

    const startedAt = Date.now();
    const totalBytes = items.reduce((sum, f) => sum + (f.size || 0), 0);
    setUploading(true);
    setProgress(0);
    setUploadEta("Starting upload...");
    setUploadItems(
      items.map((f, idx) => ({
        id: `${f.name}-${idx}`,
        name: f.name,
        size: f.size || 0,
        ext: getExtBadge("", f.name),
        progress: 0,
      }))
    );

    const form = new FormData();
    items.forEach((f) => form.append("files", f));

    const xhr = new XMLHttpRequest();
    xhrRef.current = xhr;

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.min(100, Math.round((e.loaded / e.total) * 100));
      setProgress(pct);
      setUploadEta(formatEta(e.loaded, totalBytes || e.total, startedAt));

      let remaining = e.loaded;
      setUploadItems(
        items.map((f, idx) => {
          const size = Math.max(f.size || 1, 1);
          const itemLoaded = Math.max(0, Math.min(size, remaining));
          remaining = Math.max(0, remaining - size);
          return {
            id: `${f.name}-${idx}`,
            name: f.name,
            size: f.size || 0,
            ext: getExtBadge("", f.name),
            progress: Math.round((itemLoaded / size) * 100),
          };
        })
      );
    };

    xhr.onload = () => {
      xhrRef.current = null;
      setUploading(false);
      setProgress(0);
      setUploadItems([]);
      if (xhr.status >= 200 && xhr.status < 300) {
        showToast(`${items.length} file(s) sent!`);
        if (targetRoom) {
          fetch(`${API}/rooms/${encodeURIComponent(targetRoom.room_id)}/files`, {
            headers: { "X-Room-Token": targetRoom.token },
          })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (data && Array.isArray(data.files)) setRoomFiles(data.files);
            })
            .catch(() => {});
        } else {
          fetch(`${API}/files`)
            .then((response) => response.json())
            .then((uploadedFiles) => setFiles(uploadedFiles))
            .catch(() => {});
        }
      } else {
        let msg = "Upload failed";
        try { msg = JSON.parse(xhr.responseText).detail || msg; } catch (e) {}
        if (targetRoom && (xhr.status === 401 || xhr.status === 404)) {
          clearStaleRoomSession();
          setRoomError(msg);
        }
        showToast(msg, "error");
      }
    };

    xhr.onerror = () => {
      xhrRef.current = null;
      setUploading(false);
      setProgress(0);
      setUploadItems([]);
      showToast("Upload failed", "error");
    };

    xhr.onabort = () => {
      xhrRef.current = null;
      setUploading(false);
      setProgress(0);
      setUploadItems([]);
      showToast("Upload cancelled", "error");
    };

    if (targetRoom) {
      xhr.open("POST", `${API}/rooms/${encodeURIComponent(targetRoom.room_id)}/upload`);
      xhr.setRequestHeader("X-Room-Token", targetRoom.token);
    } else {
      xhr.open("POST", `${API}/upload`);
    }
    xhr.setRequestHeader("Idempotency-Key", createClientId());
    xhr.send(form);
  };

  uploadRef.current = uploadFiles;

  const cancelUpload = () => {
    xhrRef.current?.abort();
  };

  // Ctrl+V / paste a screenshot or copied file anywhere on the page to send it
  useEffect(() => {
    const onPaste = (e) => {
      if (["TEXTAREA", "INPUT"].includes(document.activeElement?.tagName)) return;
      if (devtoolsBlockedRef.current) return;
      if (roomPanelOpen && !activeRoomRef.current) return;
      const pasted = e.clipboardData?.files;
      if (pasted && pasted.length) {
        e.preventDefault();
        uploadRef.current(pasted);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [roomPanelOpen]);

  const shareHost = window.location.host || "droplink.app";

  const copyText = async (value, successMsg = "Copied!") => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        showToast(successMsg);
        return;
      }
    } catch {
      // Fall through to execCommand fallback
    }

    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      const ok = typeof document.execCommand === "function" && document.execCommand("copy");
      if (!ok) throw new Error("Copy command failed");
      showToast(successMsg);
    } catch {
      showToast("Failed to copy", "error");
    } finally {
      document.body.removeChild(textarea);
    }
  };

  const copyLink = () => {
    copyText(window.location.origin + "/", "Link copied!");
  };

  const onDrop = async (e) => {
    e.preventDefault();
    setDragging(false);
    const dropped = await collectDroppedFiles(e.dataTransfer);
    if (dropped.length) uploadFiles(dropped);
  };

  const onDragOver = (e) => { e.preventDefault(); setDragging(true); };
  const onDragLeave = () => setDragging(false);

  const deleteFile = async (filename) => {
    try {
      const res = await fetch(`${API}/files/${encodeURIComponent(filename)}`, { method: "DELETE" });
      if (!res.ok) throw new Error();
      showToast("File removed");
    } catch {
      showToast("Failed to remove file", "error");
    }
  };

  const clearAll = async () => {
    if (!window.confirm("Clear all files?")) return;
    try {
      const res = await fetch(`${API}/files`, { method: "DELETE" });
      if (!res.ok) throw new Error();
      showToast("All files cleared");
    } catch {
      showToast("Failed to clear files", "error");
    }
  };

  return (
    <div className="app">
      <div className={`container ${uploading ? "uploading-container" : ""}`}>
        <header className="header">
          <div className="logo">
            <span className="logo-badge"><ArrowTrayIcon /></span>
            <span>DropLink</span>
          </div>
          <div className={`status ${connected ? "online" : "offline"}`}>
            <span className="dot" />
            <span>{uploading ? "Uploading…" : connected ? "Live" : "Reconnecting…"}</span>
          </div>
          {!uploading && (
            <div className="header-actions">
              <button className="btn-outline copy-link-btn" onClick={copyLink}>Copy link</button>
              <button
                className={`btn-outline room-toggle-btn ${roomPanelOpen ? "room-btn-active" : ""}`}
                onClick={toggleRoomPanel}
              >
                Room
              </button>
            </div>
          )}
        </header>

        {uploading ? (
          <main>
            <section className="upload-hero">
              <div className="upload-pct">{progress}%</div>
              <h1 className="upload-heading">
                Sending {uploadItems.length} {uploadItems.length === 1 ? "file" : "files"}
              </h1>
              <p className="upload-eta">{uploadEta}</p>
            </section>

            <div className="upload-list">
              {uploadItems.map((item) => {
                const done = item.progress >= 100;
                return (
                  <div className="upload-card" key={item.id}>
                    <div className="upload-card-top">
                      <div className="ext-tile">{item.ext}</div>
                      <div className="file-info">
                        <span className="file-name">{item.name}</span>
                        <span className="file-meta">{formatSize(item.size)}</span>
                      </div>
                      <span className={`upload-status-label ${done ? "done" : ""}`}>
                        {done ? "Done" : `${item.progress}%`}
                      </span>
                    </div>
                    <div className="progress-track">
                      <div
                        className={`progress-fill ${done ? "done" : ""}`}
                        style={{ width: `${item.progress}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="link-bar">
              <span className="link-bar-text">{shareHost} · ready to share</span>
              <button className="btn-violet" onClick={copyLink}>
                <span className="copy-full">Copy link</span>
                <span className="copy-short">Copy</span>
              </button>
            </div>

            <div className="upload-actions">
              <button className="btn-outline" onClick={cancelUpload}>Cancel upload</button>
            </div>
          </main>
        ) : (
          <main>
            <section className="hero">
              <h1 className="hero-title">
                Drop it.<br />
                <span className="accent">Share the link.</span>
              </h1>
              <p className="hero-sub">
                No login, no pairing. Anyone with your link sees every file and downloads in one tap.
              </p>

              <div
                ref={dropRef}
                className={`dropzone ${dragging ? "dragging" : ""}`}
                onDrop={onDrop}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onClick={() => fileInputRef.current.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  style={{ display: "none" }}
                  onChange={(e) => {
                    uploadFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <div className="drop-circle"><ArrowTrayIcon /></div>
                <p className="drop-title drop-title-desktop">Drop files here</p>
                <p className="drop-title drop-title-mobile">Tap to choose files</p>
                <p className="drop-hint">or click to browse · paste with Ctrl+V · folders welcome</p>
              </div>

              <div className="link-bar">
                <span className="link-bar-text">{shareHost}</span>
                <button className="btn-violet" onClick={copyLink}>
                  <span className="copy-full">Copy link</span>
                  <span className="copy-short">Copy</span>
                </button>
              </div>
            </section>

            <div className="divider" />

            {/* File Timeline */}
            <section className="files-section">
              {files.length > 0 && (
                <div className="section-bar">
                  <span className="section-heading">
                    Files <span className="count-badge">{files.length}</span>
                  </span>
                  <button className="btn-outline danger" onClick={clearAll}>Clear all</button>
                </div>
              )}

              {files.length === 0 ? (
                <div className="empty">Nothing here yet. Drop files above to share.</div>
              ) : (
                <div>
                  {groupFiles(files).map((g) => (
                    <div className="batch" key={g.batch}>
                      <div className="batch-header">
                        <div className="batch-title-wrap">
                          <span className="batch-title">{dayLabel(g.ts)} · {formatTime(g.ts)}</span>
                          <span className="count-badge">
                            {g.files.length} {g.files.length === 1 ? "file" : "files"}
                          </span>
                        </div>
                        {g.files.length > 1 && (
                          <>
                            <a className="zip-pill" href={`${API}/download-zip/${g.batch}`} download>
                              DOWNLOAD ZIP
                            </a>
                            <a className="zip-mobile-link" href={`${API}/download-zip/${g.batch}`} download>
                              ZIP ALL
                            </a>
                          </>
                        )}
                      </div>
                      <div className="file-list">
                        {g.files.map((f) => (
                          <div className="file-card" key={f.filename}>
                            <div className="ext-tile">{getExtBadge(f.extension, f.name)}</div>
                            <div className="file-info">
                              <span className="file-name">{f.name}</span>
                              <span className="file-meta">{formatSize(f.size)}</span>
                            </div>
                            <div className="file-actions">
                              {IMAGE_EXTS.has(f.extension) && (
                                <button
                                  className="btn-icon-ghost preview-btn"
                                  aria-label={`Preview ${f.name}`}
                                  onClick={() => setPreviewFile(f)}
                                >
                                  👁
                                </button>
                              )}
                              <a
                                className="btn-lime-sq"
                                aria-label={`Download ${f.name}`}
                                href={f.url || `${API}/download/${encodeURIComponent(f.filename)}`}
                                download
                              >
                                <ArrowTrayIcon />
                              </a>
                              <button
                                className="btn-icon-ghost del"
                                aria-label={`Delete ${f.name}`}
                                onClick={() => deleteFile(f.filename)}
                              >
                                ✕
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Text Share */}
            <section className="text-share-section">
              <div className="section-heading">Send text</div>
              <div className="text-share-row">
                <textarea
                  className="text-input"
                  placeholder="Type or paste text, links, notes..."
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  rows={2}
                />
                <button className="btn-lime-pill send-text-btn" onClick={sendText}>Send</button>
              </div>

              {texts.length > 0 && (
                <div className="file-list" style={{ marginTop: "12px" }}>
                  {texts.map((t) => (
                    <div className="file-card" key={t.id}>
                      <div className="ext-tile">TXT</div>
                      <div className="file-info">
                        <span className="file-name text-card-content">{t.text}</span>
                        <span className="file-meta">{formatTime(t.sent_at)}</span>
                      </div>
                      <button
                        className="btn-outline"
                        onClick={() => copyText(t.text, "Copied!")}
                      >
                        Copy
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </main>
        )}
      </div>

      {toast && (
        <div className={`toast ${toast.type}`}>{toast.msg}</div>
      )}

      {roomPanelOpen && !uploading && (
        <div className="room-overlay" role="dialog" aria-modal="true" aria-label="Private Room" onClick={() => setRoomPanelOpen(false)}>
          <div className="room-overlay-panel" onClick={(e) => e.stopPropagation()}>
            <div className="room-panel-top">
              <div>
                <h2 className="room-title">Private Room</h2>
                <p className="room-sub">
                  Temporary code-protected space. No public listing, no share links.
                </p>
              </div>
              <button
                type="button"
                className="btn-icon-ghost room-close-btn"
                aria-label="Close room"
                onClick={() => setRoomPanelOpen(false)}
              >
                ✕
              </button>
            </div>

            <div className="room-overlay-body">
              <div className="room-notice" role="alert">
                <strong>Notice:</strong> Do not keep sensitive, confidential, or personal data here.
                Files are temporary, wiped on expiry or on the 4th wrong code attempt, and used at your own risk.
              </div>

              {devtoolsBlocked && roomGuardActive ? (
                <div className="room-blocked-card">
                  <h2>Room Access Paused</h2>
                  <p>
                    Developer Tools / Inspect was detected. Close Developer Tools to unlock or view this room.
                  </p>
                </div>
              ) : activeRoom ? (
                <div className="room-workspace">
                  <div className="room-active-bar">
                    <div className="room-active-meta">
                      <span className="room-id-pill">Private Room · Unlocked</span>
                      <span className="file-meta">
                        Expires {new Date(activeRoom.expires_at * 1000).toLocaleString()}
                      </span>
                    </div>
                    <button className="btn-outline danger" onClick={leaveRoom}>
                      Lock / Leave Room
                    </button>
                  </div>

                  {createdCredentials && createdCredentials.room_id === activeRoom.room_id && (
                    <div className="room-credentials-card">
                      <div className="room-credentials-info">
                        <div>
                          <span className="room-cred-label">6-Char Access Code</span>
                          <code className="room-cred-value room-code-highlight">{createdCredentials.code}</code>
                        </div>
                        <button
                          type="button"
                          className="btn-outline"
                          onClick={() => copyText(createdCredentials.code, "Code copied!")}
                        >
                          Copy code
                        </button>
                      </div>
                      <p className="room-cred-warn">
                        Save this code now — it is not stored in plaintext and will not be shown again.
                      </p>
                      <button
                        type="button"
                        className="btn-outline"
                        onClick={() => setCreatedCredentials(null)}
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  <div
                    className={`dropzone ${dragging ? "dragging" : ""}`}
                    onDrop={onDrop}
                    onDragOver={onDragOver}
                    onDragLeave={onDragLeave}
                    onClick={() => roomFileInputRef.current.click()}
                  >
                    <input
                      ref={roomFileInputRef}
                      type="file"
                      multiple
                      style={{ display: "none" }}
                      onChange={(e) => {
                        uploadFiles(e.target.files);
                        e.target.value = "";
                      }}
                    />
                    <div className="drop-circle"><ArrowTrayIcon /></div>
                    <p className="drop-title drop-title-desktop">Drop files into this private room</p>
                    <p className="drop-title drop-title-mobile">Tap to choose files</p>
                    <p className="drop-hint">or click to browse · paste with Ctrl+V · scoped to this room</p>
                  </div>

                  <div className="divider" />

                  <section className="files-section">
                    {roomFiles.length > 0 && (
                      <div className="section-bar">
                        <span className="section-heading">
                          Room Files <span className="count-badge">{roomFiles.length}</span>
                        </span>
                        <button className="btn-outline danger" onClick={clearRoomFiles}>Clear all</button>
                      </div>
                    )}

                    {roomFiles.length === 0 ? (
                      <div className="empty">No files in this room yet. Drop files above to upload.</div>
                    ) : (
                      <div>
                        {groupFiles(roomFiles).map((g) => {
                          const zipUrl = `${API}/rooms/${encodeURIComponent(activeRoom.room_id)}/download-zip/${g.batch}`;
                          const zipName = `droplink-${activeRoom.room_id}-${g.batch}.zip`;
                          return (
                            <div className="batch" key={g.batch}>
                              <div className="batch-header">
                                <div className="batch-title-wrap">
                                  <span className="batch-title">{dayLabel(g.ts)} · {formatTime(g.ts)}</span>
                                  <span className="count-badge">
                                    {g.files.length} {g.files.length === 1 ? "file" : "files"}
                                  </span>
                                </div>
                                {g.files.length > 1 && (
                                  <>
                                    <button type="button" className="zip-pill" onClick={() => downloadRoomResource(zipUrl, zipName)}>DOWNLOAD ZIP</button>
                                    <button type="button" className="zip-mobile-link" onClick={() => downloadRoomResource(zipUrl, zipName)}>ZIP ALL</button>
                                  </>
                                )}
                              </div>
                              <div className="file-list">
                                {g.files.map((f) => {
                                  const dlUrl = `${API}/rooms/${encodeURIComponent(activeRoom.room_id)}/download/${encodeURIComponent(f.filename)}`;
                                  return (
                                    <div className="file-card" key={f.filename}>
                                      <div className="ext-tile">{getExtBadge(f.extension, f.name)}</div>
                                      <div className="file-info">
                                        <span className="file-name">{f.name}</span>
                                        <span className="file-meta">{formatSize(f.size)}</span>
                                      </div>
                                      <div className="file-actions">
                                        {IMAGE_EXTS.has(f.extension) && (
                                          <button
                                            className="btn-icon-ghost preview-btn"
                                            aria-label={`Preview ${f.name}`}
                                            onClick={() => openRoomPreview(f, dlUrl)}
                                          >
                                            👁
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          className="btn-lime-sq"
                                          aria-label={`Download ${f.name}`}
                                          onClick={() => downloadRoomResource(dlUrl, f.name)}
                                        >
                                          <ArrowTrayIcon />
                                        </button>
                                        <button
                                          className="btn-icon-ghost del"
                                          aria-label={`Delete ${f.name}`}
                                          onClick={() => deleteRoomFile(f.filename)}
                                        >
                                          ✕
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </div>
              ) : (
                <div className="room-auth-card">
                  <div className="room-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={roomTab === "create"}
                      className={`room-tab ${roomTab === "create" ? "active" : ""}`}
                      onClick={() => {
                        setRoomTab("create");
                        setRoomError("");
                      }}
                    >
                      Create Room
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={roomTab === "open"}
                      className={`room-tab ${roomTab === "open" ? "active" : ""}`}
                      onClick={() => {
                        setRoomTab("open");
                        setRoomError("");
                      }}
                    >
                      Open Room
                    </button>
                  </div>

                  {roomError && <div className="room-error">{roomError}</div>}

                  {roomTab === "create" ? (
                    <form className="room-form" onSubmit={handleCreateRoom}>
                      <div className="room-field">
                        <span>Expiry (must be &gt; 1 day, up to 7 days)</span>
                        <div className="room-presets">
                          {ROOM_DAY_PRESETS.map((d) => (
                            <button
                              type="button"
                              key={d}
                              className={`room-preset-btn ${expiryDaysPreset === d ? "active" : ""}`}
                              onClick={() => selectExpiryPreset(d)}
                            >
                              {d} days
                            </button>
                          ))}
                        </div>
                        <input
                          type="datetime-local"
                          className="room-input"
                          aria-label="Room expiry date and time"
                          min={getRoomExpiryBounds().min}
                          max={getRoomExpiryBounds().max}
                          value={expiryDateTime}
                          onChange={(e) => {
                            setExpiryDaysPreset(null);
                            setExpiryDateTime(e.target.value);
                          }}
                          required
                        />
                      </div>

                      <label className="room-checkbox">
                        <input
                          type="checkbox"
                          checked={ackRisk}
                          onChange={(e) => setAckRisk(e.target.checked)}
                        />
                        <span>
                          I understand sensitive/personal data must not be stored here and use is at my own risk.
                        </span>
                      </label>

                      <button type="submit" className="btn-lime-pill" disabled={roomBusy}>
                        {roomBusy ? "Creating..." : "Create Room"}
                      </button>
                    </form>
                  ) : (
                    <form className="room-form" onSubmit={handleOpenRoom}>
                      <label className="room-field">
                        <span>6-Character Access Code</span>
                        <input
                          type="text"
                          className="room-input room-code-input"
                          placeholder="Paste 6-character code"
                          value={openRoomCodeInput}
                          onChange={(e) => setOpenRoomCodeInput(e.target.value.toUpperCase())}
                          maxLength={6}
                          required
                        />
                      </label>

                      <p className="room-attempt-hint">
                        Warning: On the 4th wrong attempt, access is locked and any session-bound room data is permanently wiped.
                      </p>

                      <button type="submit" className="btn-lime-pill" disabled={roomBusy}>
                        {roomBusy ? "Unlocking..." : "Open Room"}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {previewFile && !(devtoolsBlocked && roomPanelOpen && roomGuardActive) && (
        <div className="preview-overlay" onClick={closePreview}>
          <div className="preview-modal" onClick={(e) => e.stopPropagation()}>
            <div className="preview-header">
              <span className="file-name">{previewFile.name}</span>
              <button className="btn-icon-ghost preview-close" onClick={closePreview}>✕</button>
            </div>
            <img
              className="preview-image"
              src={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
              alt={previewFile.name}
            />
            <div className="preview-footer">
              {previewFile.downloadUrl ? (
                <button
                  type="button"
                  className="btn-lime-pill"
                  onClick={() => downloadRoomResource(previewFile.downloadUrl, previewFile.name)}
                >
                  Download
                </button>
              ) : (
                <a
                  className="btn-lime-pill"
                  href={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
                  download
                >
                  Download
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      <button className="chat-fab" aria-label="Toggle chat" onClick={toggleChat}>
        💬
        {unreadCount > 0 && !chatOpen && (
          <span className="chat-badge">{unreadCount}</span>
        )}
      </button>

      {chatOpen && (
        <div className="chat-panel">
          <div className="chat-header">
            <span className="section-heading">Chat</span>
            <button className="btn-icon-ghost" onClick={toggleChat}>✕</button>
          </div>
          <div className="chat-messages" ref={chatMessagesRef}>
            {chatMessages.length === 0 ? (
              <div className="empty">No messages yet.</div>
            ) : (
              chatMessages.map((m) => (
                <div
                  key={m.id}
                  className={`chat-bubble ${m.client_id === clientId.current ? "mine" : "theirs"}`}
                >
                  <span>{m.text}</span>
                  <span className="file-meta">{formatTime(m.sent_at)}</span>
                </div>
              ))
            )}
          </div>
          <div className="chat-input-row">
            <input
              className="text-input"
              placeholder="Type a message..."
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") sendChat(); }}
            />
            <button className="btn-lime-pill" onClick={sendChat}>Send</button>
          </div>
        </div>
      )}
    </div>
  );
}
