

/**
 * Convert a Monaco 1-based range into an LSP 0-based range.
 * @param {{ startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number }} range
 */
function monacoRangeToLspRange(range) {
  if (!range) {
    return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  }
  const {
    startLineNumber = 1,
    startColumn = 1,
    endLineNumber = 1,
    endColumn = 1,
  } = range;
  return {
    start: { line: startLineNumber - 1, character: startColumn - 1 },
    end:   { line: endLineNumber - 1,   character: endColumn - 1 },
  };
}


/**
 * Minimal Phoenix Channel + JSON-RPC 2.0 client for ElixirLS.
 */
class LspClient {
  constructor(options = {}) {
    this.url = options.url ?? "ws://localhost:4000/socket/websocket?vsn=2.0.0";
    this.topic = options.topic ?? "lsp:session";
    this.rootUri = options.rootUri ?? "file:///project/path";
    this.capabilities = options.capabilities ?? {};
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30000;

    this.socket = null;
    this.joinRef = "1";
    this.phxRef = 1;
    this.rpcId = 1;
    this.initialized = false;
    this.serverCapabilities = null;

    this.pendingRequests = new Map();
    this.notificationHandlers = new Map();
    this._connectPromise = null;
    this._heartbeatTimer = null;
  }

  isOpen() {
    return Boolean(this.socket && this.socket.readyState === 1);
  }

  /**
   * Open WebSocket, join Phoenix channel, and perform LSP initialize/initialized handshake.
   * @returns {Promise<object>} The LSP initialize result.
   */
  connect() {
    if (this._connectPromise) return this._connectPromise;

    if (!this.WebSocketImpl) {
      return Promise.reject(new Error("WebSocket implementation is not available"));
    }

    this._connectPromise = new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.url);
      this.socket = ws;
      let joined = false;

      ws.onopen = () => {
        this._sendPhx("phx_join", {});
      };

      ws.onerror = (err) => {
        if (!joined) {
          this._connectPromise = null;
          reject(err instanceof Error ? err : new Error("WebSocket error"));
        }
      };

      ws.onclose = (event) => {
        this._stopHeartbeat();
        this.initialized = false;
        this.socket = null;
        this._connectPromise = null;
        this._rejectAllPending(new Error("WebSocket closed"));
        if (!joined) {
          reject(new Error("WebSocket closed before channel join"));
        } else {
          console.warn("[LspClient] WebSocket closed", event?.code ?? "", event?.reason ?? "");
        }
      };

      ws.onmessage = async (event) => {
        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }

        const [, , topic, eventName, payload] = frame;
        if (topic !== this.topic) return;

        if (eventName === "phx_reply" && !joined) {
          if (payload?.status === "ok") {
            joined = true;
            this._startHeartbeat();
            try {
              const initResult = await this.request("initialize", {
                processId: null,
                rootUri: this.rootUri,
                capabilities: this.capabilities,
              });
              this.serverCapabilities = initResult?.capabilities ?? {};
              this.initialized = true;
              this.notify("initialized", {});
              resolve(initResult);
            } catch (err) {
              reject(err);
            }
          } else {
            reject(new Error(`Channel join failed: ${JSON.stringify(payload)}`));
          }
          return;
        }

        if (eventName === "lsp:response" && payload) {
          this._handleLspMessage(payload);
        }
      };
    });

    return this._connectPromise;
  }

  /**
   * Send a JSON-RPC request and await its response.
   */
  request(method, params = {}) {
    const id = this.rpcId++;
    const msg = { jsonrpc: "2.0", id, method, params };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      try {
        this._sendPhx("lsp:request", msg);
      } catch (err) {
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  /**
   * Send a JSON-RPC notification (no id, no response expected).
   */
  notify(method, params = {}) {
    const msg = { jsonrpc: "2.0", method, params };
    this._sendPhx("lsp:request", msg);
  }

  /**
   * Subscribe to server-initiated LSP notifications (e.g. "textDocument/publishDiagnostics").
   * Returns an unsubscribe function.
   */
  onNotification(method, handler) {
    if (!this.notificationHandlers.has(method)) {
      this.notificationHandlers.set(method, new Set());
    }
    this.notificationHandlers.get(method).add(handler);
    return () => {
      this.notificationHandlers.get(method)?.delete(handler);
    };
  }

  didOpen(uri, languageId, version, text) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
  }

  didChange(uri, version, contentChanges) {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges,
    });
  }

  didSave(uri, text) {
    this.notify("textDocument/didSave", {
      textDocument: { uri },
      ...(text !== undefined ? { text } : {}),
    });
  }

  didClose(uri) {
    this.notify("textDocument/didClose", {
      textDocument: { uri },
    });
  }

  /**
   * Attach a Monaco editor instance to sync open/change events.
   * Returns a disposable with `.dispose()`.
   */
  attachEditor(editor, options = {}) {
    const model = editor.getModel?.();
    const uri = options.uri ?? model?.uri?.toString() ?? "file:///untitled.ex";
    const languageId = options.languageId ?? "elixir";

    if (model && typeof model.getValue === "function") {
      this.didOpen(uri, languageId, model.getVersionId?.() ?? 1, model.getValue());
    }

        return editor.onDidChangeModelContent((e) => {
      if (!this.isOpen()) return;
      const currentModel = editor.getModel?.();
      const docUri = options.uri ?? currentModel?.uri?.toString() ?? uri;
      // Guard: ensure each change has a valid range before converting
      const contentChanges = (e.changes || []).map((c) => {
        if (!c || !c.range) {
          // If the change has no range (e.g., full model replace), send the whole text
          return { text: c?.text ?? '' };
        }
        return {
          range: monacoRangeToLspRange(c.range),
          text: c.text,
        };
      });
      this.didChange(
        docUri,
        e.versionId,
        contentChanges
      );
    });
  }

  close() {
    this._stopHeartbeat();
    this._rejectAllPending(new Error("LSP client closed"));
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.initialized = false;
    this._connectPromise = null;
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    if (!this.heartbeatIntervalMs || this.heartbeatIntervalMs <= 0) return;

    this._heartbeatTimer = setInterval(() => {
      if (!this.isOpen()) {
        this._stopHeartbeat();
        return;
      }
      const ref = String(this.phxRef++);
      this.socket.send(JSON.stringify([null, ref, "phoenix", "heartbeat", {}]));
    }, this.heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _sendPhx(event, payload) {
    if (!this.socket || this.socket.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    const ref = String(this.phxRef++);
    this.socket.send(JSON.stringify([this.joinRef, ref, this.topic, event, payload]));
  }

  _handleLspMessage(payload) {
    if (payload.id !== undefined && payload.id !== null && this.pendingRequests.has(payload.id)) {
      const { resolve, reject } = this.pendingRequests.get(payload.id);
      this.pendingRequests.delete(payload.id);
      if (payload.error) {
        const err = new Error(payload.error.message || "LSP request failed");
        err.code = payload.error.code;
        err.data = payload.error.data;
        reject(err);
      } else {
        resolve(payload.result);
      }
      return;
    }

    if (payload.method) {
      const handlers = this.notificationHandlers.get(payload.method);
      if (handlers) {
        for (const handler of handlers) {
          handler(payload.params, payload);
        }
      }
    }
  }

  _rejectAllPending(err) {
    for (const [, { reject }] of this.pendingRequests) {
      reject(err);
    }
    this.pendingRequests.clear();
  }
}

function createLspClient(options = {}) {
  return new LspClient(options);
}

/**
 * Convenience helper to connect an LspClient and bind a Monaco editor.
 */
async function connectLSP(editor, options = {}) {
  const client = createLspClient(options);
  await client.connect();
  if (editor) {
    client.attachEditor(editor, options);
  }
  return client;
}

module.exports = { LspClient, monacoRangeToLspRange, createLspClient, connectLSP };