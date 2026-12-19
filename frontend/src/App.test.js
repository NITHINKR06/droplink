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
});
