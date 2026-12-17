# AI 工作區（RAG）設計

右上角 `◫`（Ctrl+Alt+B）可開啟右側 AI 工作區。問答模式只以「工作桌」和即時工作站訊息作為檢索範圍；Agent 模式可唯讀掃描整個專案，但寫入仍只允許工作桌檔案。

## 範圍保證

- 問答模式的檔案來源只有 `deskReferences`：使用者以 Shift+左鍵加入工作桌的檔案，或通過「全工作桌自動導入」規則的 AI 產生檔案。
- Agent 模式可透過 `list_project_files`、`read_project_file` 唯讀掃描整個專案，但 `edit_active_editor` 與 `write_project_file` 只接受工作桌上的檔案。
- 既有但不是工作桌的專案檔案，Agent 必須先呼叫 `add_desk_file`（或請使用者手動加入），才能修改。
- 工作站訊息每次提問即時產生，包含：
  - 專案名稱
  - 目前工作區模式（檔案櫃／工作桌）
  - 目前編輯器開啟的檔案
  - 工作桌檔案清單
  - Elixir LSP 連線狀態
- 工作桌檔案仍需通過既有黑白名單與語法篩選政策。

## 全工作桌自動導入

篩選器的「自動導入」分頁決定 AI 產生的程式碼是否直接進入工作桌：

1. 先通過工作桌黑白名單與允許語法。
2. 再符合自動導入路徑規則（留空表示全部允許）。
3. 符合的新檔案由 `write_project_file` 建立後直接加入工作桌；不符合時 AI 不得建立該檔案。

工作桌清單會保存在瀏覽器 localStorage；重新開啟同一專案後，會用檔案路徑接回實際的 File System handle，因此仍可讀取與儲存。

## 資料流

1. 使用者在檔案櫃按 Shift+左鍵，將必要檔案加入工作桌。
2. 面板開啟或工作桌變更時，讀取這些檔案的內容（每個檔案上限 200k 字元，總量 600k 字元）。
3. 以換行為優先切塊（最多 1200 字元、160 字元重疊）。
4. 使用 Gemini Embeddings（`gemini-embedding-001`，預設 768 維）建立向量索引，同時保留本地 BM25 索引。
5. 提問時以「Gemini 向量 75% + BM25 25%」混合排序，取回最多 6 個工作桌片段，再與即時工作站訊息一起組成提示。
6. 向量索引失敗、關閉 Embeddings 或尚未設定 API Key 時，自動退回本地 BM25；模型呼叫失敗時再退回純檢索結果。
7. 回答下方列出引用來源；點擊來源會開啟原檔案並跳到對應行號。

## Gemini 設定與 RAG 範圍

「Gemini 與 RAG 範圍」集中在右側面板的同一個卡片：

- **Gemini API Key**：只儲存在此瀏覽器的 localStorage；正式部署建議改由後端代理。
- **對話模型**：可直接輸入 Gemini 模型 ID，表單提供 `gemini-3.5-flash-lite`、`gemini-2.5-flash`、`gemini-2.5-pro`、`gemini-2.5-flash-lite`、`gemini-2.0-flash` 建議值。
- **Embedding 模型**：預設 `gemini-embedding-001`，另可選 `text-embedding-004`。
- **Gemini Embeddings**：勾選時使用向量＋BM25 混合檢索；取消時只使用本地 BM25。
- **RAG 範圍摘要與索引狀態**：顯示工作桌檔案數、專案名稱、索引片段數與目前使用的檢索方式。

沒有 API Key 時仍可使用問答模式（僅顯示工作站訊息與工作桌片段），Agent 模式則需要 Key。

## 程式結構

| 檔案 | 職責 |
| --- | --- |
| `src/ai/rag_index.mjs` | 純函式：切塊、中文／程式碼斷詞、BM25 索引與檢索、引用標籤 |
| `src/ai/vector_index.mjs` | 純函式：cosine similarity、Gemini 向量檢索、向量＋BM25 混合排序 |
| `src/ai/rag_prompt.mjs` | 系統提示、上下文組裝、無模型時的替代回覆 |
| `src/ai/workspace_context.js` | 收集工作桌檔案與工作站訊息，實施內容上限 |
| `src/ai/ai_client.js` | Gemini 串流對話、Function Calling、Gemini Embeddings 與設定保存 |
| `src/ai/agent_runner.mjs` | Antigravity Agent 多輪工具呼叫迴圈 |
| `src/ai/ai_panel.js` | 面板 UI、索引生命週期、對話、Agent 工具與來源互動 |
| `src/desk/desk_file.js` | 提供工作桌參考、讀取內容與變更事件 |
| `src/editor/editor.js` | 提供目前編輯檔案 |
| `src/directory/load_project.js` | 提供目前專案名稱與專案檔案讀寫 |

## 測試

```bash
npm test
```

`test/rag_index.test.mjs` 涵蓋斷詞、切塊行號、BM25 排序、中文檢索、提示範圍與無模型替代回覆。
`test/vector_index.test.mjs` 涵蓋 cosine similarity、向量排序、混合排序與 Gemini 請求轉換。
`test/agent_runner.test.mjs` 涵蓋 Agent 工具呼叫與多輪控制。
