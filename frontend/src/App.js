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

function getIcon(ext) {
  const map = {
    ".pdf": "📄", ".png": "🖼️", ".jpg": "🖼️", ".jpeg": "🖼️",
    ".gif": "🖼️", ".mp4": "🎬", ".mp3": "🎵", ".zip": "📦",
    ".rar": "📦", ".txt": "📝", ".doc": "📝", ".docx": "📝",
    ".py": "🐍", ".js": "⚡", ".ts": "⚡", ".json": "📋",
    ".csv": "📊", ".xlsx": "📊", ".apk": "📱",
  };
  return map[ext] || "📁";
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

export default function App() {
  const [files, setFiles] = useState([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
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
  const dropRef = useRef(null);
  const fileInputRef = useRef(null);
  const chatMessagesRef = useRef(null);
  const chatOpenRef = useRef(false);
  const clientId = useRef(createClientId());

  const showToast = (msg, type = "success") => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const connectWS = useCallback(() => {
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => setConnected(true);
    ws.onclose = () => {
      setConnected(false);
      setTimeout(connectWS, 2000);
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
      const res = await fetch(`${API}/send-text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: textInput })
      });
      if (!res.ok) throw new Error();
      setTextInput("");
    } catch {
      showToast("Failed to send text", "error");
    }
  };

  useEffect(() => {
    connectWS();
    fetch(`${API}/files`)
      .then((response) => response.json())
      .then((initialFiles) => setFiles(initialFiles))
      .catch(() => {});
    return () => wsRef.current?.close();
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
      const res = await fetch(`${API}/chat/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: chatInput, client_id: clientId.current })
      });
      if (!res.ok) throw new Error();
      setChatInput("");
    } catch {
      showToast("Failed to send message", "error");
    }
  };

  const uploadRef = useRef(null);

  const uploadFiles = async (fileList) => {
    if (!fileList.length) return;
    setUploading(true);
    setProgress(0);
    const form = new FormData();
    Array.from(fileList).forEach((f) => form.append("files", f));

    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      setUploading(false);
      setProgress(0);
      if (xhr.status >= 200 && xhr.status < 300) {
        showToast(`${fileList.length} file(s) sent!`);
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
      setUploading(false);
      showToast("Upload failed", "error");
    };
    xhr.open("POST", `${API}/upload`);
    xhr.send(form);
  };

  uploadRef.current = uploadFiles;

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

  const copyLink = () => {
    navigator.clipboard.writeText(window.location.origin + "/");
    showToast("Link copied!");
  };

  const onDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    uploadFiles(e.dataTransfer.files);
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
      <div className="scanlines" />
      <header className="header">
        <div className="logo">
          <span className="logo-icon">⬡</span>
          <span className="logo-text">DROP<span className="accent">LINK</span></span>
        </div>
        <button className="clear-btn" onClick={copyLink}>COPY LINK</button>
        <div className={`status ${connected ? "online" : "offline"}`}>
          <span className="dot" />
          {connected ? "CONNECTED" : "RECONNECTING..."}
        </div>
      </header>

      <main className="main">
        {/* Drop Zone */}
        <div
          ref={dropRef}
          className={`dropzone ${dragging ? "dragging" : ""} ${uploading ? "uploading" : ""}`}
          onDrop={onDrop}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onClick={() => !uploading && fileInputRef.current.click()}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={(e) => uploadFiles(e.target.files)}
          />
          {uploading ? (
            <div className="upload-progress">
              <div className="progress-ring">
                <svg viewBox="0 0 80 80">
                  <circle cx="40" cy="40" r="34" className="ring-bg" />
                  <circle
                    cx="40" cy="40" r="34"
                    className="ring-fill"
                    strokeDasharray={`${2 * Math.PI * 34}`}
                    strokeDashoffset={`${2 * Math.PI * 34 * (1 - progress / 100)}`}
                  />
                </svg>
                <span className="ring-label">{progress}%</span>
              </div>
              <p>Transmitting...</p>
            </div>
          ) : (
            <div className="drop-content">
              <div className="drop-icon">⬆</div>
              <p className="drop-title">Drop files here</p>
              <p className="drop-sub">or tap to browse · PC ⟷ Mobile</p>
            </div>
          )}
        </div>

        {/* Text Share */}
        <div className="file-section">
          <div className="section-header">
            <span className="section-title">SEND TEXT</span>
          </div>
          <div style={{ display: "flex", gap: "8px" }}>
            <textarea
              className="text-input"
              placeholder="Type or paste text, links, notes..."
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              rows={3}
            />
            <button className="send-btn" onClick={sendText}>SEND</button>
          </div>

          {texts.length > 0 && (
            <div className="file-list" style={{ marginTop: "12px" }}>
              {texts.map((t) => (
                <div className="file-card" key={t.id}>
                  <span className="file-icon">💬</span>
                  <div className="file-info">
                    <span className="file-name" style={{ whiteSpace: "normal", wordBreak: "break-all" }}>
                      {t.text}
                    </span>
                    <span className="file-meta">{formatTime(t.sent_at)}</span>
                  </div>
                  <button
                    className="btn-dl"
                    style={{ fontSize: "0.75rem", width: "auto", padding: "0 10px" }}
                    onClick={() => { navigator.clipboard.writeText(t.text); showToast("Copied!"); }}
                  >COPY</button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* File List */}
        <div className="file-section">
          <div className="section-header">
            <span className="section-title">FILES <span className="count">{files.length}</span></span>
            {files.length > 0 && (
              <button className="clear-btn" onClick={clearAll}>CLEAR ALL</button>
            )}
          </div>

          {files.length === 0 ? (
            <div className="empty">
              <span className="empty-icon">◈</span>
              <p>No files yet. Drop something.</p>
            </div>
          ) : (
            <div>
              {groupFiles(files).map((g) => (
                <div className="batch" key={g.batch}>
                  <div className="batch-header">
                    <span className="batch-title">
                      {dayLabel(g.ts)} · {formatTime(g.ts)}
                      <span className="count">{g.files.length}</span>
                    </span>
                    {g.files.length > 1 && (
                      <a className="clear-btn" href={`${API}/download-zip/${g.batch}`} download>
                        ZIP ↓
                      </a>
                    )}
                  </div>
                  <div className="file-list">
                    {g.files.map((f) => (
                      <div className="file-card" key={f.filename}>
                        <span className="file-icon">{getIcon(f.extension)}</span>
                        <div className="file-info">
                          <span className="file-name">{f.name}</span>
                          <span className="file-meta">{formatSize(f.size)}</span>
                        </div>
                        <div className="file-actions">
                          {IMAGE_EXTS.has(f.extension) && (
                            <button className="btn-dl" onClick={() => setPreviewFile(f)}>👁</button>
                          )}
                          <a
                            className="btn-dl"
                            href={f.url || `${API}/download/${encodeURIComponent(f.filename)}`}
                            download
                          >↓</a>
                          <button className="btn-del" onClick={() => deleteFile(f.filename)}>✕</button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>

      {toast && (
        <div className={`toast ${toast.type}`}>{toast.msg}</div>
      )}

      {previewFile && (
        <div className="preview-overlay" onClick={() => setPreviewFile(null)}>
          <div className="preview-modal" onClick={(e) => e.stopPropagation()}>
            <div className="preview-header">
              <span className="file-name">{previewFile.name}</span>
              <button className="preview-close" onClick={() => setPreviewFile(null)}>✕</button>
            </div>
            <img
              className="preview-image"
              src={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
              alt={previewFile.name}
            />
            <div className="preview-footer">
              <a
                className="send-btn"
                href={previewFile.url || `${API}/download/${encodeURIComponent(previewFile.filename)}`}
                download
              >DOWNLOAD</a>
            </div>
          </div>
        </div>
      )}

      <button className="chat-fab" onClick={toggleChat}>
        💬
        {unreadCount > 0 && !chatOpen && (
          <span className="chat-badge">{unreadCount}</span>
        )}
      </button>

      {chatOpen && (
        <div className="chat-panel">
          <div className="chat-header">
            <span className="section-title">CHAT</span>
            <button className="preview-close" onClick={toggleChat}>✕</button>
          </div>
          <div className="chat-messages" ref={chatMessagesRef}>
            {chatMessages.length === 0 ? (
              <div className="empty">
                <p>No messages yet.</p>
              </div>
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
            <button className="send-btn" onClick={sendChat}>SEND</button>
          </div>
        </div>
      )}
    </div>
  );
}