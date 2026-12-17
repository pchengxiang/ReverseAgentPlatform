// src/main.js
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import cssWorker from "monaco-editor/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/language/html/html.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import { bindLspToMonaco } from "./monaco_lsp_adapter.js";

const WORKER_FACTORIES = {
  json: jsonWorker,
  css: cssWorker,
  scss: cssWorker,
  less: cssWorker,
  html: htmlWorker,
  handlebars: htmlWorker,
  razor: htmlWorker,
  typescript: tsWorker,
  javascript: tsWorker,
};

self.MonacoEnvironment = {
  getWorker(_, label) {
    const WorkerCtor = WORKER_FACTORIES[label] ?? editorWorker;
    return new WorkerCtor();
  },
};

// ── 1. 建立 Monaco 編輯器 ─────────────────────────────────────
const editorElement = document.getElementById("monaco-editor");
export const editor = monaco.editor.create(editorElement, {
  value: `defmodule Hello do
  def greet(name) do
    "Hello, #{name}"
  end
end`,
  language: "elixir",
  theme: "vs-dark",
  automaticLayout: true,
});

// ── 2. 綁定 LSP（單一實例：連線 + didOpen + 診斷 + hover + completion）─
let lspClient = null;

export const lspReady = bindLspToMonaco(editor, {
  url:      "ws://localhost:7000/socket/websocket?vsn=2.0.0",
  rootUri:  "file:///workspace",
})
  .then(({ client, dispose }) => {
    lspClient = client;
    console.log("✅ LSP 完整整合成功！可以開始使用 Hover / 自動完成 / 診斷了");
    window.addEventListener("beforeunload", dispose);
    return client;
  })
  .catch((e) => {
    console.warn("❌ LSP 整合失敗，將以無 LSP 模式執行", e);
    return null;
  });

export function getLspClient() {
  return lspClient;
}
