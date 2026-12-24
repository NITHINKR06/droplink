import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import App, { collectDroppedFiles } from "./App";

class MockWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
    this.closed = false;
    MockWebSocket.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emitOpen() {
    if (this.onopen) this.onopen();
  }

  emitMessage(payload) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(payload) });
    }
  }

  emitClose() {
    if (this.onclose) this.onclose();
  }
}

describe("DropLink App", () => {
  let container;
  let root;

  beforeEach(() => {
    MockWebSocket.instances = [];
    window.sessionStorage.clear();
    global.WebSocket = MockWebSocket;
    global.IS_REACT_ACT_ENVIRONMENT = true;

    if (!global.crypto) global.crypto = {};
    global.crypto.randomUUID = jest.fn(() => "test-client-id");

    Element.prototype.scrollTo = jest.fn();

    Object.assign(navigator, {
      clipboard: { writeText: jest.fn(() => Promise.resolve()) },
    });

    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
      })
    );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    jest.restoreAllMocks();
  });

  async function renderApp() {
    await act(async () => {
      root.render(<App />);
    });
    return MockWebSocket.instances[0];
  }

  test("renders header, empty state, and updates connection status via WebSocket", async () => {
    const ws = await renderApp();
    expect(container.textContent).toContain("DropLink");
    expect(container.textContent).toContain("Reconnecting…");
    expect(container.textContent).toContain("Nothing here yet.");

    await act(async () => {
      ws.emitOpen();
    });
    expect(container.textContent).toContain("Live");
  });

  test("groups files by batch, shows ZIP link for multi-file batches, and handles delete", async () => {
    const ws = await renderApp();
    const batch = "1700000000";
    const sampleFiles = [
      {
        id: `${batch}_a1_photo.png`,
        name: "photo.png",
        filename: `${batch}_a1_photo.png`,
        size: 2048,
        uploaded_at: 1700000000,
        batch,
        extension: ".png",
      },
      {
        id: `${batch}_b2_notes.txt`,
        name: "notes.txt",
        filename: `${batch}_b2_notes.txt`,
        size: 512,
        uploaded_at: 1700000000,
        batch,
        extension: ".txt",
      },
    ];

    await act(async () => {
      ws.emitOpen();
      ws.emitMessage({ type: "files", data: sampleFiles });
    });

    expect(container.textContent).toContain("photo.png");
    expect(container.textContent).toContain("notes.txt");
    expect(container.textContent).toContain("DOWNLOAD ZIP");

    // Image preview modal opens for .png and closes on click
    const previewBtn = container.querySelector(".file-actions button.preview-btn");
    expect(previewBtn).not.toBeNull();
    await act(async () => {
      previewBtn.click();
    });
    expect(container.querySelector(".preview-modal")).not.toBeNull();
    await act(async () => {
      container.querySelector(".preview-close").click();
    });
    expect(container.querySelector(".preview-modal")).toBeNull();

    // Delete first file
    const delBtn = container.querySelector(".file-actions button.del");
    await act(async () => {
      delBtn.click();
    });
    expect(global.fetch).toHaveBeenCalledWith(
      `/files/${encodeURIComponent(`${batch}_a1_photo.png`)}`,
      { method: "DELETE" }
    );

    await act(async () => {
      ws.emitMessage({
        type: "deleted",
        data: { filename: `${batch}_a1_photo.png` },
      });
    });
    const fileListText = container.querySelector(".file-list").textContent;
    expect(fileListText).not.toContain("photo.png");
    expect(fileListText).toContain("notes.txt");
  });

  test("sends text share and renders incoming text_message", async () => {
    const ws = await renderApp();
    const textarea = container.querySelector("textarea.text-input");
    const sendBtn = container.querySelector(".send-text-btn");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(textarea, "hello mobile");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      sendBtn.click();
    });

    expect(global.fetch).toHaveBeenCalledWith(
      "/send-text",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "Idempotency-Key": expect.any(String),
        }),
        body: JSON.stringify({ text: "hello mobile" }),
      })
    );

    await act(async () => {
      ws.emitMessage({
        type: "text_message",
        data: { id: "t1", text: "hello mobile", sent_at: 1700000000 },
      });
    });
    expect(container.textContent).toContain("hello mobile");
  });

  test("tracks unread chat badge and opens chat panel to display messages", async () => {
    const ws = await renderApp();

    await act(async () => {
      ws.emitMessage({
        type: "chat_message",
        data: {
          id: "m1",
          text: "ping from phone",
          client_id: "other-device",
          sent_at: 1700000000,
        },
      });
    });

    const badge = container.querySelector(".chat-badge");
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe("1");

    const fab = container.querySelector(".chat-fab");
    await act(async () => {
      fab.click();
    });

    expect(container.querySelector(".chat-panel")).not.toBeNull();
    expect(container.querySelector(".chat-badge")).toBeNull();
    expect(container.textContent).toContain("ping from phone");
  });

  test("mounts cleanly when crypto.randomUUID is unavailable (LAN HTTP)", async () => {
    delete global.crypto.randomUUID;
    await renderApp();
    expect(container.textContent).toContain("DropLink");
  });

  test("deduplicates files when new_files arrives for an already-listed file", async () => {
    const ws = await renderApp();
    const file = {
      id: "1700000000_a1_dup.txt",
      name: "dup.txt",
      filename: "1700000000_a1_dup.txt",
      size: 100,
      uploaded_at: 1700000000,
      batch: "1700000000",
      extension: ".txt",
    };

    await act(async () => {
      ws.emitMessage({ type: "files", data: [file] });
      ws.emitMessage({ type: "new_files", data: [file] });
    });

    expect(container.querySelectorAll(".file-card").length).toBe(1);
  });

  test("shows error toast when sendText fails", async () => {
    global.fetch = jest.fn((url) => {
      if (url === "/send-text") {
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await renderApp();
    const textarea = container.querySelector("textarea.text-input");
    const sendBtn = container.querySelector(".send-text-btn");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(textarea, "will fail");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      sendBtn.click();
    });

    expect(container.querySelector(".toast.error").textContent).toBe("Failed to send text");
  });

  test("reconnects WebSocket with exponential backoff on close", async () => {
    jest.useFakeTimers();
    const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
    try {
      const ws1 = await renderApp();
      expect(MockWebSocket.instances.length).toBe(1);

      await act(async () => {
        ws1.emitClose();
      });

      await act(async () => {
        jest.advanceTimersByTime(999);
      });
      expect(MockWebSocket.instances.length).toBe(1);

      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(MockWebSocket.instances.length).toBe(2);

      // Second consecutive close doubles delay to 2000ms
      await act(async () => {
        MockWebSocket.instances[1].emitClose();
        jest.advanceTimersByTime(1999);
      });
      expect(MockWebSocket.instances.length).toBe(2);

      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(MockWebSocket.instances.length).toBe(3);
    } finally {
      randomSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  test("clears file input value after selection so same file can be re-selected", async () => {
    const origXhr = global.XMLHttpRequest;
    const instances = [];
    global.XMLHttpRequest = class {
      constructor() {
        this.upload = {};
        this.status = 200;
        this.responseText = "{}";
        instances.push(this);
      }
      open() {}
      setRequestHeader() {}
      send() {}
    };

    try {
      await renderApp();
      const input = container.querySelector('input[type="file"]');
      let currentValue = "C:\\fakepath\\same.txt";
      Object.defineProperty(input, "value", {
        configurable: true,
        get: () => currentValue,
        set: (v) => {
          currentValue = v;
        },
      });
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File(["hello"], "same.txt", { type: "text/plain" })],
      });

      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });

      expect(instances.length).toBe(1);
      expect(currentValue).toBe("");
    } finally {
      global.XMLHttpRequest = origXhr;
    }
  });

  test("collectDroppedFiles recursively traverses dropped folders and multi-batch entries", async () => {
    const fileA = new File(["a"], "a.txt", { type: "text/plain" });
    const fileB = new File(["b"], "b.txt", { type: "text/plain" });
    const fileC = new File(["c"], "c.txt", { type: "text/plain" });

    const makeFileEntry = (file) => ({
      isFile: true,
      isDirectory: false,
      file: (cb) => cb(file),
    });

    const subDirEntry = {
      isFile: false,
      isDirectory: true,
      createReader: () => {
        let called = false;
        return {
          readEntries: (cb) => {
            if (!called) {
              called = true;
              cb([makeFileEntry(fileB)]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const rootDirEntry = {
      isFile: false,
      isDirectory: true,
      createReader: () => {
        let batch = 0;
        return {
          readEntries: (cb) => {
            if (batch === 0) {
              batch += 1;
              cb([makeFileEntry(fileA)]);
            } else if (batch === 1) {
              batch += 1;
              cb([subDirEntry]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const files = await collectDroppedFiles({
      items: [
        { webkitGetAsEntry: () => rootDirEntry },
        { webkitGetAsEntry: () => makeFileEntry(fileC) },
      ],
      files: [],
    });

    expect(files.map((f) => f.name)).toEqual(["a.txt", "b.txt", "c.txt"]);

    const fallback = await collectDroppedFiles({
      items: [],
      files: [fileC],
    });
    expect(fallback).toEqual([fileC]);
  });

  test("dropping a folder onto dropzone uploads all nested files", async () => {
    const origXhr = global.XMLHttpRequest;
    const sentForms = [];
    global.XMLHttpRequest = class {
      constructor() {
        this.upload = {};
        this.status = 200;
        this.responseText = "{}";
      }
      open() {}
      setRequestHeader() {}
      send(form) {
        sentForms.push(form);
      }
    };

    try {
      await renderApp();
      const dropzone = container.querySelector(".dropzone");
      const nestedFile = new File(["nested"], "nested.txt", { type: "text/plain" });
      const dirEntry = {
        isFile: false,
        isDirectory: true,
        createReader: () => {
          let done = false;
          return {
            readEntries: (cb) => {
              if (!done) {
                done = true;
                cb([
                  {
                    isFile: true,
                    isDirectory: false,
                    file: (ok) => ok(nestedFile),
                  },
                ]);
              } else {
                cb([]);
              }
            },
          };
        },
      };

      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", {
        value: {
          items: [{ webkitGetAsEntry: () => dirEntry }],
          files: [],
        },
      });

      await act(async () => {
        dropzone.dispatchEvent(dropEvent);
        await Promise.resolve();
      });

      expect(sentForms.length).toBe(1);
      expect(sentForms[0].getAll("files").map((f) => f.name)).toEqual(["nested.txt"]);
    } finally {
      global.XMLHttpRequest = origXhr;
    }
  });

  test("overlapping showToast calls reset the dismiss timer", async () => {
    jest.useFakeTimers();
    try {
      await renderApp();
      const copyBtn = container.querySelector("header .btn-outline");
      const sendBtn = container.querySelector(".send-text-btn");
      const textarea = container.querySelector("textarea.text-input");

      await act(async () => {
        copyBtn.click();
      });
      expect(container.querySelector(".toast").textContent).toBe("Link copied!");

      await act(async () => {
        jest.advanceTimersByTime(2000);
      });

      global.fetch = jest.fn(() => Promise.resolve({ ok: false }));
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value"
        ).set;
        setter.call(textarea, "fail");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        sendBtn.click();
      });
      expect(container.querySelector(".toast.error").textContent).toBe("Failed to send text");

      // At t=3000ms (1000ms after second toast), second toast must still be visible
      await act(async () => {
        jest.advanceTimersByTime(1500);
      });
      expect(container.querySelector(".toast.error")).not.toBeNull();

      // At t=5000ms (3000ms after second toast), second toast should dismiss
      await act(async () => {
        jest.advanceTimersByTime(1600);
      });
      expect(container.querySelector(".toast")).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("falls back to execCommand copy when navigator.clipboard is undefined", async () => {
    const origClipboard = navigator.clipboard;
    const origExecCommand = document.execCommand;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    document.execCommand = jest.fn(() => true);

    try {
      const ws = await renderApp();
      await act(async () => {
        ws.emitMessage({
          type: "text_message",
          data: { id: "t1", text: "lan-secret", sent_at: 1700000000 },
        });
      });

      const headerCopyBtn = container.querySelector("header .btn-outline");
      await act(async () => {
        headerCopyBtn.click();
      });
      expect(document.execCommand).toHaveBeenCalledWith("copy");
      expect(container.querySelector(".toast").textContent).toBe("Link copied!");

      const textCopyBtn = Array.from(container.querySelectorAll(".text-share-section button"))
        .find((b) => b.textContent.trim() === "Copy");
      await act(async () => {
        textCopyBtn.click();
      });
      expect(document.execCommand).toHaveBeenCalledTimes(2);
      expect(container.querySelector(".toast").textContent).toBe("Copied!");

      document.execCommand = jest.fn(() => false);
      await act(async () => {
        headerCopyBtn.click();
      });
      expect(container.querySelector(".toast.error").textContent).toBe("Failed to copy");
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: origClipboard,
      });
      document.execCommand = origExecCommand;
    }
  });

  test("Room button opens overlay over homepage without Room ID input or Copy link inside overlay", async () => {
    await renderApp();
    const initialHref = window.location.href;
    const roomBtn = Array.from(container.querySelectorAll("header button"))
      .find((b) => b.textContent.trim() === "Room");
    expect(roomBtn).toBeDefined();

    await act(async () => {
      roomBtn.click();
    });

    expect(window.location.href).toBe(initialHref);
    // Homepage stays rendered underneath with Copy link untouched
    expect(container.querySelector("main .hero-title")).not.toBeNull();
    expect(container.querySelector("main .link-bar")).not.toBeNull();
    expect(container.querySelector("header")?.textContent).toContain("Copy link");

    const overlay = container.querySelector(".room-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay.textContent).toContain("Create Room");
    expect(overlay.textContent).toContain("Open Room");
    expect(overlay.textContent).toContain("Do not keep sensitive, confidential, or personal data here");
    expect(overlay.textContent).not.toContain("Back to Public");
    const overlayCopyLinkBtns = Array.from(overlay.querySelectorAll("button"))
      .filter((b) => b.textContent.includes("Copy link"));
    expect(overlayCopyLinkBtns).toHaveLength(0);
    // No Room Name / ID input on Create Room
    expect(overlay.textContent).not.toContain("Room Name / ID");

    // Submitting without risk acknowledgment shows validation error
    const createForm = overlay.querySelector(".room-form");
    await act(async () => {
      createForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(overlay.querySelector(".room-error").textContent).toContain("acknowledge the risk notice");

    // Check risk acknowledgment and submit
    const checkbox = overlay.querySelector(".room-checkbox input[type='checkbox']");
    await act(async () => {
      checkbox.click();
    });

    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            room_id: "room-auto99",
            code: "A3K9MZ",
            token: "tok-123",
            expires_at: Math.floor(Date.now() / 1000) + 172800,
          }),
      })
    );

    await act(async () => {
      createForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(overlay.textContent).toContain("A3K9MZ");
    expect(overlay.textContent).not.toContain("room-auto99");
    expect(window.sessionStorage.getItem("droplink_active_room")).toContain("room-auto99");
    expect(container.querySelector("main .link-bar")).not.toBeNull();
  });

  test("Open Room uses single 6-char code input and restores unlocked room from sessionStorage on refresh", async () => {
    const futureExp = Math.floor(Date.now() / 1000) + 200000;
    window.sessionStorage.setItem(
      "droplink_active_room",
      JSON.stringify({ room_id: "room-persisted", token: "tok-abc", expires_at: futureExp })
    );

    global.fetch = jest.fn((url) => {
      if (url === "/rooms/room-persisted/files") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              room_id: "room-persisted",
              expires_at: futureExp,
              files: [],
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    await renderApp();
    const overlay = container.querySelector(".room-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay.textContent).toContain("Private Room · Unlocked");

    const origXhr = global.XMLHttpRequest;
    const sentRequests = [];
    global.XMLHttpRequest = class MockXHR {
      constructor() {
        this.upload = {};
        this.headers = {};
        this.status = 200;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader(k, v) {
        this.headers[k] = v;
      }
      send() {
        sentRequests.push(this);
        if (this.onload) this.onload();
      }
    };

    try {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      pasteEvent.clipboardData = {
        files: [new File(["hello"], "clip.txt", { type: "text/plain" })],
      };
      await act(async () => {
        window.dispatchEvent(pasteEvent);
      });
      expect(sentRequests).toHaveLength(1);
      expect(sentRequests[0].url).toBe("/rooms/room-persisted/upload");
      expect(sentRequests[0].withCredentials).toBe(true);
      expect(JSON.parse(window.sessionStorage.getItem("droplink_active_room")).token).toBeUndefined();
    } finally {
      global.XMLHttpRequest = origXhr;
    }
  });

  test("blocks Open Room and unlocked room when DevTools shortcut is triggered", async () => {
    await renderApp();
    const roomBtn = Array.from(container.querySelectorAll("header button"))
      .find((b) => b.textContent.trim() === "Room");
    await act(async () => {
      roomBtn.click();
    });

    const openTabBtn = Array.from(container.querySelectorAll(".room-tab"))
      .find((b) => b.textContent.trim() === "Open Room");
    await act(async () => {
      openTabBtn.click();
    });
    const openInputs = container.querySelectorAll(".room-overlay .room-form input");
    expect(openInputs).toHaveLength(1);
    expect(container.querySelector(".room-code-input")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F12", bubbles: true }));
    });
    expect(container.querySelector(".room-overlay").textContent).toContain("Room Access Paused");
    expect(container.querySelector(".room-code-input")).toBeNull();
  });

  test("closes room overlay with X without affecting homepage, reopens unlocked room, and clears stale session on 401", async () => {
    window.sessionStorage.setItem(
      "droplink_active_room",
      JSON.stringify({
        room_id: "room-stale",
        token: "tok-stale",
        expires_at: Math.floor(Date.now() / 1000) + 172800,
      })
    );

    global.fetch = jest.fn((url, opts) => {
      if (url === "/files") {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      if (url === "/rooms/room-stale/files" && (!opts || !opts.method || opts.method === "GET")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            room_id: "room-stale",
            expires_at: Math.floor(Date.now() / 1000) + 172800,
            files: [{ filename: "1_abc_secret.txt", name: "secret.txt", size: 5, extension: ".txt", uploaded_at: 1700000000, batch: "1" }],
          }),
        });
      }
      if (url.startsWith("/rooms/room-stale/files/") && opts?.method === "DELETE") {
        return Promise.resolve({ ok: false, status: 401 });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    await renderApp();
    expect(container.querySelector(".room-overlay").textContent).toContain("Private Room · Unlocked");

    const closeBtn = container.querySelector('button[aria-label="Close room"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn.click();
    });
    expect(container.querySelector(".room-overlay")).toBeNull();
    expect(container.querySelector("header")?.textContent).toContain("Copy link");
    expect(container.querySelector("main .link-bar")).not.toBeNull();

    const roomBtn = Array.from(container.querySelectorAll("header button"))
      .find((b) => b.textContent.trim() === "Room");
    await act(async () => {
      roomBtn.click();
    });
    expect(container.querySelector(".room-overlay").textContent).toContain("Private Room · Unlocked");
    const delBtn = container.querySelector('button[aria-label="Delete secret.txt"]');
    await act(async () => {
      delBtn.click();
    });
    expect(window.sessionStorage.getItem("droplink_active_room")).toBeNull();
    expect(container.querySelector(".room-tabs")).not.toBeNull();
  });

  test("submits Open Room with single 6-char code and clears session on wiped 403", async () => {
    await renderApp();
    const roomBtn = Array.from(container.querySelectorAll("header button"))
      .find((b) => b.textContent.trim() === "Room");
    await act(async () => {
      roomBtn.click();
    });

    const openTabBtn = Array.from(container.querySelectorAll(".room-tab"))
      .find((b) => b.textContent.trim() === "Open Room");
    await act(async () => {
      openTabBtn.click();
    });

    const codeInput = container.querySelector(".room-code-input");
    expect(codeInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(codeInput, "a3k9mz");
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const fetchCalls = [];
    global.fetch = jest.fn((url, opts) => {
      fetchCalls.push({ url, opts });
      if (url === "/rooms/open") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            room_id: "room-unlocked1",
            token: "tok-unlocked",
            expires_at: Math.floor(Date.now() / 1000) + 172800,
          }),
        });
      }
      if (url === "/rooms/room-unlocked1/files") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ room_id: "room-unlocked1", expires_at: Math.floor(Date.now() / 1000) + 172800, files: [] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const openForm = container.querySelector(".room-overlay .room-form");
    await act(async () => {
      openForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const openCall = fetchCalls.find((c) => c.url === "/rooms/open");
    expect(openCall).toBeDefined();
    expect(JSON.parse(openCall.opts.body)).toEqual({ code: "A3K9MZ" });
    expect(container.querySelector(".room-overlay").textContent).toContain("Private Room · Unlocked");
    expect(window.sessionStorage.getItem("droplink_active_room")).toContain("room-unlocked1");

    // Lock / Leave Room and test 4th-attempt wiped response
    const leaveBtn = Array.from(container.querySelectorAll(".room-overlay button"))
      .find((b) => b.textContent.includes("Lock / Leave Room"));
    await act(async () => {
      leaveBtn.click();
    });
    expect(window.sessionStorage.getItem("droplink_active_room")).toBeNull();

    const openTabBtn2 = Array.from(container.querySelectorAll(".room-tab"))
      .find((b) => b.textContent.trim() === "Open Room");
    await act(async () => {
      openTabBtn2.click();
    });
    const codeInput2 = container.querySelector(".room-code-input");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(codeInput2, "000000");
      codeInput2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: false,
        status: 403,
        json: async () => ({ detail: "4th wrong attempt: wiped", wiped: true, locked: true }),
      })
    );
    await act(async () => {
      container.querySelector(".room-overlay .room-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".room-error").textContent).toContain("4th wrong attempt: wiped");
  });
});
