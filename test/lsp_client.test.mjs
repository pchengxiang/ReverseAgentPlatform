import test from "node:test";
import assert from "node:assert/strict";
import pkg from "../src/lsp_client.js";
const { LspClient, monacoRangeToLspRange } = pkg;

class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 1; // OPEN
    this.sent = [];
    queueMicrotask(() => this.onopen?.());
  }

  send(raw) {
    const parsed = JSON.parse(raw);
    this.sent.push(parsed);
    const [joinRef, ref, topic, event, payload] = parsed;

    // Auto-reply to phx_join
    if (event === "phx_join") {
      queueMicrotask(() => {
        this.emitMessage([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]);
      });
    }

    // Auto-reply to initialize
    if (event === "lsp:request" && payload?.method === "initialize") {
      queueMicrotask(() => {
        this.emitMessage([
          joinRef,
          null,
          topic,
          "lsp:response",
          {
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              capabilities: { hoverProvider: true, completionProvider: { triggerCharacters: ["."] } },
              serverInfo: { name: "ElixirLS", version: "0.31.1" },
            },
          },
        ]);
      });
    }
  }

  emitMessage(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close() {
    this.readyState = 3; // CLOSED
    this.onclose?.();
  }
}

test("monacoRangeToLspRange converts 1-based Monaco coordinates to 0-based LSP coordinates", () => {
  const lspRange = monacoRangeToLspRange({
    startLineNumber: 3,
    startColumn: 5,
    endLineNumber: 4,
    endColumn: 10,
  });

  assert.deepEqual(lspRange, {
    start: { line: 2, character: 4 },
    end: { line: 3, character: 9 },
  });
});

test("LspClient.connect joins channel, sends initialize, and sends initialized notification", async () => {
  const client = new LspClient({
    WebSocketImpl: MockWebSocket,
    rootUri: "file:///workspace/demo",
  });

  const initResult = await client.connect();

  assert.equal(client.initialized, true);
  assert.equal(initResult.serverInfo.name, "ElixirLS");
  assert.equal(client.serverCapabilities.hoverProvider, true);

  const events = client.socket.sent.map(([, , , event, payload]) => ({
    event,
    method: payload?.method,
    id: payload?.id,
  }));

  assert.deepEqual(events, [
    { event: "phx_join", method: undefined, id: undefined },
    { event: "lsp:request", method: "initialize", id: 1 },
    { event: "lsp:request", method: "initialized", id: undefined },
  ]);

  client.close();
});

test("LspClient.request resolves on result and rejects on JSON-RPC error", async () => {
  const client = new LspClient({ WebSocketImpl: MockWebSocket });
  await client.connect();

  const hoverPromise = client.request("textDocument/hover", { position: { line: 0, character: 1 } });
  const sentHover = client.socket.sent.at(-1)[4];
  assert.equal(sentHover.method, "textDocument/hover");

  client.socket.emitMessage([
    "1",
    null,
    "lsp:session",
    "lsp:response",
    { jsonrpc: "2.0", id: sentHover.id, result: { contents: "ok" } },
  ]);

  assert.deepEqual(await hoverPromise, { contents: "ok" });

  const failPromise = client.request("textDocument/definition", {});
  const sentDef = client.socket.sent.at(-1)[4];

  client.socket.emitMessage([
    "1",
    null,
    "lsp:session",
    "lsp:response",
    { jsonrpc: "2.0", id: sentDef.id, error: { code: -32601, message: "Method not found" } },
  ]);

  await assert.rejects(failPromise, { message: "Method not found", code: -32601 });
  client.close();
});

test("LspClient.onNotification dispatches server notifications and supports unsubscribe", async () => {
  const client = new LspClient({ WebSocketImpl: MockWebSocket });
  await client.connect();

  const received = [];
  const off = client.onNotification("textDocument/publishDiagnostics", (params) => {
    received.push(params);
  });

  client.socket.emitMessage([
    "1",
    null,
    "lsp:session",
    "lsp:response",
    {
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///a.ex", diagnostics: [{ message: "unused var" }] },
    },
  ]);

  assert.equal(received.length, 1);
  assert.equal(received[0].diagnostics[0].message, "unused var");

  off();
  client.socket.emitMessage([
    "1",
    null,
    "lsp:session",
    "lsp:response",
    {
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///a.ex", diagnostics: [] },
    },
  ]);

  assert.equal(received.length, 1);
  client.close();
});

test("LspClient.attachEditor sends didOpen and converts Monaco changes to LSP didChange", async () => {
  const client = new LspClient({ WebSocketImpl: MockWebSocket });
  await client.connect();

  let changeListener = null;
  const mockEditor = {
    getModel: () => ({
      uri: { toString: () => "file:///demo.ex" },
      getVersionId: () => 1,
      getValue: () => "defmodule Demo do\nend",
    }),
    onDidChangeModelContent: (fn) => {
      changeListener = fn;
      return { dispose: () => {} };
    },
  };

  client.attachEditor(mockEditor);

  const openPayload = client.socket.sent.at(-1)[4];
  assert.equal(openPayload.method, "textDocument/didOpen");
  assert.equal(openPayload.params.textDocument.uri, "file:///demo.ex");
  assert.equal(openPayload.params.textDocument.languageId, "elixir");

  changeListener({
    versionId: 2,
    changes: [
      {
        range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 },
        text: "  def hi, do: :ok\n",
      },
    ],
  });

  const changePayload = client.socket.sent.at(-1)[4];
  assert.equal(changePayload.method, "textDocument/didChange");
  assert.equal(changePayload.params.textDocument.version, 2);
  assert.deepEqual(changePayload.params.contentChanges, [
    {
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
      text: "  def hi, do: :ok\n",
    },
  ]);

  client.close();
});

test("LspClient sends periodic Phoenix heartbeats and does not throw in attachEditor after disconnect", async () => {
  const client = new LspClient({
    WebSocketImpl: MockWebSocket,
    heartbeatIntervalMs: 15,
  });

  await client.connect();
  assert.equal(client.isOpen(), true);

  let changeListener = null;
  const mockEditor = {
    getModel: () => ({
      uri: { toString: () => "file:///demo.ex" },
      getVersionId: () => 1,
      getValue: () => "defmodule Demo do\nend",
    }),
    onDidChangeModelContent: (fn) => {
      changeListener = fn;
      return { dispose: () => {} };
    },
  };
  client.attachEditor(mockEditor);

  await new Promise((r) => setTimeout(r, 40));
  const heartbeats = client.socket.sent.filter(
    ([joinRef, , topic, event]) => joinRef === null && topic === "phoenix" && event === "heartbeat"
  );
  assert.ok(heartbeats.length >= 1, "expected at least one Phoenix heartbeat frame");

  // Simulate unexpected socket close and subsequent editor change
  client.socket.close();
  assert.equal(client.isOpen(), false);
  assert.doesNotThrow(() => {
    changeListener({
      versionId: 2,
      changes: [
        {
          range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 },
          text: "",
        },
      ],
    });
  });

  // Should be able to reconnect cleanly after close
  const reconnected = await client.connect();
  assert.equal(reconnected.serverInfo.name, "ElixirLS");
  assert.equal(client.isOpen(), true);

  client.close();
});
