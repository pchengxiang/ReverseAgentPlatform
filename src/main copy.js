// ──────────────────────────────────────────────────────────────
// src/main.js – Monaco + LspClient integration (ready‑to‑run)
// ──────────────────────────────────────────────────────────────
import * as monaco from "monaco-editor";

// 1️⃣ 取得 CommonJS 匯出的物件
import LspClientModule from "./lsp_client.js";   // ← 注意是 default import
const { LspClient, monacoRangeToLspRange } = LspClientModule;

// 2️⃣ 建立 Monaco 編輯器（你已經有這段，保留不變）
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

/* --------------------------------------------------------------
   3️⃣ LSP 客戶端 – 立即執行的 IIFE（async）讓程式在載入時自動連線
   -------------------------------------------------------------- */
(async () => {
  // ─── 建立客戶端（url/rootUri 如有需要自行調整) ────────
  const client = new LspClient({
    // Phoenix socket 端點（若你改成別的埠或 host，請一起改）
    url: "ws://localhost:4000/socket/websocket?vsn=2.0.0",
    // 後端會把這個 URI 當成工作目錄根目錄
    rootUri: "file:///workspace",
    // 其他 LSP 客戶端可自行傳入的能力（目前用預設即可）
    capabilities: {},
  });

  try {
    // ─── 完成 Phaser join + LSP initialize handshake ────────
    const initResult = await client.connect();
    console.log("%c✅ LSP 已連線", "color:green;font-weight:bold;", initResult);
    // 取得 server capabilities（例如 hoverProvider、completionProvider …）
    console.log("Server capabilities:", client.serverCapabilities);

    // ─── 把 Monaco 編輯器掛到 LSP 客戶端 ──────────────────────
    client.attachEditor(editor);
    // 從現在起，編輯器的開啟 / 變更 / 儲存都會自動以 LSP 訊息傳給 ElixirLS

    // ─── 訂閱 diagnostics（錯誤、警告）──────────────────────
    client.onNotification("textDocument/publishDiagnostics", (params) => {
      // params 形態：{ uri: "...", diagnostics: [{range, severity, message, …}] }
      const markers = params.diagnostics.map((d) => ({
        // LSP uses 0‑based coordinates → Monaco uses 1‑based
        startLineNumber: d.range.start.line + 1,
        startColumn: d.range.start.character + 1,
        endLineNumber: d.range.end.line + 1,
        endColumn: d.range.end.character + 1,
        severity:
          d.severity === 1
            ? monaco.MarkerSeverity.Error
            : monaco.MarkerSeverity.Warning,
        message: d.message,
        code: d.code,
        source: d.source,
      }));

      // 只要拿到目前編輯器的 model 就把 markers 設回去
      const model = editor.getModel();
      if (model) {
        monaco.editor.setModelMarkers(model, "elixir", markers);
      }
    });

    // ─── (可選) Hover 範例 – 當游標變動時請求 hover 資訊 ───────
    editor.onDidChangeCursorSelection(async (e) => {
      const position = {
        line: e.position.lineNumber - 1,        // 0‑based for LSP
        character: e.position.column - 1,
      };
      const uri = editor.getModel()?.uri?.toString() ?? "file:///untitled.ex";

      try {
        const hover = await client.request("textDocument/hover", {
          textDocument: { uri },
          position,
        });
        if (hover && hover.contents) {
          // hover.contents 可能是 string、MarkupContent、或 [{value,…}]
          const txt = Array.isArray(hover.contents)
            ? hover.contents.map((c) => c.value || c).join("\n")
            : typeof hover.contents === "object"
            ? hover.contents.value
            : hover.contents;
          console.log("%c🔎 Hover:", "color:#555;font-style:italic;", txt);
          // 你可以改寫成顯示在自訂的 tooltip、Popover…等 UI
        }
      } catch (_) {
        // hover 失敗（例如該位置沒有 hover）時不必顯示錯誤
      }
    });

    // ─── 其他 LSP 請求（如 completion）可自行在此加入 ───────
    // e.g. client.request('textDocument/completion', …)

  } catch (err) {
    console.error("%c❌ LSP 連線失敗", "color:red;font-weight:bold;", err);
  }
})();