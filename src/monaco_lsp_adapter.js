// src/monaco_lsp_adapter.js
import * as monaco from "monaco-editor";           // ← 必須 import，才能用 MarkerSeverity
import LspClientModule from "./lsp_client.js";
const { LspClient } = LspClientModule;

function normalizeUri(uri) {
  if (!uri) return "";
  try {
    return monaco.Uri.parse(uri).toString();
  } catch {
    return uri;
  }
}

/**
 * 把 LSP 客戶端與 Monaco 編輯器完整綁定：
 *   - 連線 & 握手
 *   - didOpen / didChange
 *   - publishDiagnostics → Monaco Markers（波浪線）
 *   - hover → 透過 Monaco HoverProvider 顯示 Tooltip
 *   - Completion → Monaco CompletionItemProvider
 *
 * @param {monaco.editor.IStandaloneCodeEditor} editor
 * @param {object} options
 * @returns {Promise<{ client: LspClient, dispose: () => void }>}
 */
export async function bindLspToMonaco(editor, options = {}) {
  const languageId = options.languageId ?? "elixir";

  // ── 1. 建立客戶端並連線 ──────────────────────────────────────
  const client = new LspClient({
    url:          options.url      ?? "ws://localhost:4000/socket/websocket?vsn=2.0.0",
    rootUri:      options.rootUri  ?? "file:///workspace",
    capabilities: options.capabilities ?? {},
    WebSocketImpl: options.WebSocketImpl,
  });

  try {
    const initResult = await client.connect();
    console.info("%c✅ LSP 已連線", "color:green;font-weight:bold;", initResult.serverInfo);
  } catch (err) {
    console.error("%c❌ LSP 連線失敗", "color:red;font-weight:bold;", err);
    throw err;
  }

  let disposed = false;
  let reconnecting = null;
  let changeTimer = null;
  const didChangeDebounceMs = options.didChangeDebounceMs ?? 250;

  const ensureConnected = () => {
    if (disposed || client.isOpen() || reconnecting) return;
    reconnecting = client
      .connect()
      .then(() => {
        const curModel = editor.getModel?.();
        if (!disposed && curModel) {
          const uri = curModel.uri?.toString() ?? "file:///untitled.ex";
          client.didOpen(uri, languageId, curModel.getVersionId?.() ?? 1, curModel.getValue());
        }
      })
      .catch((err) => {
        console.warn("[LSP] 自動重連失敗:", err?.message ?? err);
      })
      .finally(() => {
        reconnecting = null;
      });
  };

  // ── 2. didOpen ───────────────────────────────────────────────
  const model = editor.getModel();
  if (model) {
    const uri = model.uri?.toString() ?? "file:///untitled.ex";
    client.didOpen(uri, languageId, model.getVersionId?.() ?? 1, model.getValue());
  }

  // ── 3. didChange（防抖 + 傳送完整文件內容避免增量錯位）────────
  const contentDisposable = editor.onDidChangeModelContent((e) => {
    const editedModel = editor.getModel?.();
    if (!editedModel) return;
    if (typeof editedModel.getLanguageId === "function" && editedModel.getLanguageId() !== languageId) {
      return;
    }

    const editedUri = editedModel.uri?.toString() ?? "file:///untitled.ex";
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      if (disposed) return;
      if (!client.isOpen()) {
        ensureConnected();
        return;
      }
      const curModel = editor.getModel?.();
      if (!curModel) return;
      const curUri = curModel.uri?.toString() ?? "file:///untitled.ex";
      if (curUri !== editedUri) return;

      client.didChange(curUri, curModel.getVersionId?.() ?? e.versionId, [
        { text: curModel.getValue() },
      ]);
    }, didChangeDebounceMs);
  });

  // ── 4. publishDiagnostics → Monaco Markers（紅/黃波浪線）────
  client.onNotification("textDocument/publishDiagnostics", (params) => {
    const markers = (params.diagnostics ?? []).map((d) => ({
      startLineNumber: d.range.start.line + 1,
      startColumn:     d.range.start.character + 1,
      endLineNumber:   d.range.end.line + 1,
      endColumn:       d.range.end.character + 1,
      severity: d.severity === 1
        ? monaco.MarkerSeverity.Error
        : monaco.MarkerSeverity.Warning,
      message: d.message,
      code:    d.code,
      source:  d.source,
    }));
    const targetUri = normalizeUri(params.uri);
    const models = monaco.editor.getModels?.() ?? [];
    const matchedModel = targetUri
      ? models.find((m) => normalizeUri(m.uri?.toString()) === targetUri)
      : null;
    const curModel = editor.getModel?.();
    const modelToUpdate =
      matchedModel ??
      (curModel && (!targetUri || normalizeUri(curModel.uri?.toString()) === targetUri)
        ? curModel
        : null);

    if (modelToUpdate) {
      monaco.editor.setModelMarkers(modelToUpdate, "elixir-lsp", markers);
    }
  });

  // ── 5. Hover Provider（滑鼠 Hover 時在編輯器內顯示 Tooltip）─
  const hoverProvider = monaco.languages.registerHoverProvider(languageId, {
    async provideHover(hoverModel, hoverPosition) {
      // 確保 provider 只針對目前編輯器的 model
      if (hoverModel.uri.toString() !== editor.getModel()?.uri?.toString()) return null;
      if (!client.isOpen()) return null;

      try {
        const hover = await client.request("textDocument/hover", {
          textDocument: { uri: hoverModel.uri.toString() },
          position: {
            line:      hoverPosition.lineNumber - 1,
            character: hoverPosition.column - 1,
          },
        });
        if (!hover || !hover.contents) return null;

        // 把各種 contents 格式統一成 markdown 字串
        const toMarkdown = (c) => {
          if (typeof c === "string") return { value: c };
          if (c.kind === "markdown" || c.kind === "plaintext") return { value: c.value };
          return { value: c.value ?? c };
        };

        const contents = Array.isArray(hover.contents)
          ? hover.contents.map(toMarkdown)
          : [toMarkdown(hover.contents)];

        return { contents };
      } catch {
        return null;
      }
    },
  });

  // ── 6. Completion Provider（輸入時彈出自動完成選單）─────────
  const completionProvider = monaco.languages.registerCompletionItemProvider(languageId, {
    triggerCharacters: [".", "@", "&", "%", "^", ":", "!", "-", "~"],
    async provideCompletionItems(compModel, compPosition) {
      if (compModel.uri.toString() !== editor.getModel()?.uri?.toString()) return null;
      if (!client.isOpen()) return { suggestions: [] };

      try {
        const result = await client.request("textDocument/completion", {
          textDocument: { uri: compModel.uri.toString() },
          position: {
            line:      compPosition.lineNumber - 1,
            character: compPosition.column - 1,
          },
        });
        if (!result) return { suggestions: [] };

        const items = Array.isArray(result) ? result : result.items ?? [];
        const suggestions = items.map((item) => ({
          label:            item.label,
          kind:             item.kind ?? monaco.languages.CompletionItemKind.Text,
          detail:           item.detail,
          documentation:    item.documentation,
          insertText:       item.insertText ?? item.label,
          insertTextRules:  monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          range: {
            startLineNumber: compPosition.lineNumber,
            startColumn:     compPosition.column,
            endLineNumber:   compPosition.lineNumber,
            endColumn:       compPosition.column,
          },
        }));

        return { suggestions };
      } catch {
        return { suggestions: [] };
      }
    },
  });

  // ── 7. 回傳 dispose（讓呼叫端可以在頁面卸載時清理）─────────
  return {
    client,
    dispose: () => {
      disposed = true;
      clearTimeout(changeTimer);
      contentDisposable?.dispose();
      hoverProvider?.dispose();
      completionProvider?.dispose();
      client.close?.();
    },
  };
}
