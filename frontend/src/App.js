import React, { useState, useEffect, useRef, useCallback } from "react";
import "./App.css";

const API = "";
const WS_URL = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`;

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

  const uploadRef = useRef(null);

  const uploadFiles = async (fileList) => {
    const items = Array.from(fileList || []);
    if (!items.length) return;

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
        fetch(`${API}/files`)
          .then((response) => response.json())
          .then((uploadedFiles) => setFiles(uploadedFiles))
          .catch(() => {});
      } else {
        let msg = "Upload failed";
        try { msg = JSON.parse(xhr.responseText).detail || msg; } catch (e) {}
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

    xhr.open("POST", `${API}/upload`);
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
      const pasted = e.clipboardData?.files;
      if (pasted && pasted.length) {
        e.preventDefault();
        uploadRef.current(pasted);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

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
            <button className="btn-outline" onClick={copyLink}>Copy link</button>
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

      {previewFile && (
        <div className="preview-overlay" onClick={() => setPreviewFile(null)}>
          <div className="preview-modal" onClick={(e) => e.stopPropagation()}>
            <div className="preview-header">
              <span className="file-name">{previewFile.name}</span>
              <button className="btn-icon-ghost preview-close" onClick={() => setPreviewFile(null)}>✕</button>
            </div>
            <img
              className="preview-image"
              src={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
              alt={previewFile.name}
            />
            <div className="preview-footer">
              <a
                className="btn-lime-pill"
                href={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
                download
              >
                Download
              </a>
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
