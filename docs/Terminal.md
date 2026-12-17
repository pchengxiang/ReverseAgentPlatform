# 本機 Terminal

下方工作區的 `Terminal` 分頁可以直接執行本機指令，例如 `mix compile`、`mix test`、`git status`。

## 啟動方式

Terminal 後端掛在 Vite 的 HTTP server 上，因此只要照平常方式啟動即可：

```bash
npm run dev
# 或測試 production build
npm run build
npm run preview
```

前端會連線到同一個 origin 的 `/terminal` WebSocket。

## 使用方式

- 輸入指令後按 Enter。
- `cd <路徑>`：切換 Terminal 工作目錄（由後端記住）。
- `pwd`：顯示目前工作目錄。
- `clear`：清空畫面。
- 上下方向鍵：瀏覽指令歷史。
- `Ctrl+C`：中斷目前指令，或清空未送出的輸入。
- `Ctrl+L`：清空畫面。
- 指令執行中仍可輸入文字，會送到該指令的 stdin，用來回應互動提示。
- 工具列的「停止」會終止目前指令；「重連」會重新建立 WebSocket。

Terminal 的起始目錄是啟動 Vite 的目錄，不一定是瀏覽器左側「開啟專案」選取的資料夾；可用 `cd` 切換。

## 安全限制

- 預設只接受 loopback（`127.0.0.1` / `::1`）連線，避免把任意指令執行暴露到區網或公網。
- 需要從其他主機連線時，必須明確設定環境變數：

```bash
TERMINAL_ALLOW_REMOTE=1 npm run dev
```

- 不想啟用 Terminal 時：

```bash
TERMINAL_DISABLED=1 npm run dev
```

- 可用 `TERMINAL_CWD` 指定 Terminal 起始目錄：

```bash
TERMINAL_CWD=C:\path\to\project npm run dev
```

## 實作位置

| 檔案 | 職責 |
| --- | --- |
| `server/terminal_server.mjs` | WebSocket、指令執行、`cd`、串流輸出與終止 process tree |
| `vite.config.js` | 將 Terminal server 掛到 dev / preview server |
| `src/terminal/terminal.js` | 終端機介面、輸入、歷史、狀態與重連 |
| `styles.css` | Terminal 樣式 |
