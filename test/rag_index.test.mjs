import test from "node:test";
import assert from "node:assert/strict";
import {
    buildIndex,
    chunkText,
    citationLabel,
    search,
    tokenize
} from "../src/ai/rag_index.mjs";
import {
    buildRetrievalFallback,
    buildUserPrompt,
    formatContextHits
} from "../src/ai/rag_prompt.mjs";

test("tokenize 保留程式識別字並為中文產生單字與雙字詞", () => {
    const tokens = tokenize("defmodule SampleRouter 路由設定 foo_bar");

    assert.ok(tokens.includes("defmodule"));
    assert.ok(tokens.includes("samplerouter"));
    assert.ok(tokens.includes("sample"));
    assert.ok(tokens.includes("router"));
    assert.ok(tokens.includes("路"));
    assert.ok(tokens.includes("路由"));
    assert.ok(tokens.includes("由設"));
    assert.ok(tokens.includes("foo_bar"));
    assert.ok(tokens.includes("foo"));
    assert.ok(tokens.includes("bar"));
});

test("chunkText 產生 1-based 行號且不超過字元上限", () => {
    const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
    const chunks = chunkText(text, { maxChars: 80, overlapChars: 10 });

    assert.ok(chunks.length > 1);
    assert.equal(chunks[0].startLine, 1);
    assert.equal(chunks.at(-1).endLine, 30);

    for (const chunk of chunks) {
        assert.ok(chunk.text.length <= 80);
        assert.ok(chunk.startLine >= 1);
        assert.ok(chunk.endLine >= chunk.startLine);
    }

    // 重疊策略下，行號必須單調前進。
    for (let i = 1; i < chunks.length; i += 1) {
        assert.ok(chunks[i].startLine > chunks[i - 1].startLine);
    }
});

test("chunkText 對空白內容回傳空陣列", () => {
    assert.deepEqual(chunkText(" \n\t\n"), []);
});

test("search 只回傳索引内的文件，並把最相關片段排在前面", () => {
    const index = buildIndex([
        {
            id: "desk:src/router.ex",
            path: "src/router.ex",
            text: "defmodule Router do\n  def route(path), do: dispatch(path)\nend"
        },
        {
            id: "desk:mix.exs",
            path: "mix.exs",
            text: "defmodule Demo.MixProject do\n  defp deps, do: []\nend"
        },
        {
            id: "desk:docs/guide.md",
            path: "docs/guide.md",
            text: "部署流程與環境變數說明"
        }
    ]);

    const results = search(index, "Router route dispatch", { limit: 3 });
    assert.equal(results.length > 0, true);
    assert.equal(results[0].path, "src/router.ex");
    assert.equal(results[0].startLine, 1);

    const unrelated = search(index, "kubernetes ingress", { limit: 3 });
    assert.equal(unrelated.length, 0);
});

test("search 支援中文查詢，且不會跨越未索引的檔案", () => {
    const index = buildIndex([
        {
            path: "src/session.ex",
            text: "工作階段逾時設定：預設為 30 分鐘。"
        }
    ]);

    const results = search(index, "工作階段逾時", { limit: 3 });
    assert.equal(results.length, 1);
    assert.equal(results[0].path, "src/session.ex");

    const missing = search(index, "資料庫連線池", { limit: 3 });
    assert.equal(missing.length, 0);
});

test("citationLabel 產生路徑與行號範圍", () => {
    assert.equal(citationLabel({ path: "src/a.ex", startLine: 3, endLine: 3 }), "src/a.ex:3");
    assert.equal(citationLabel({ path: "src/a.ex", startLine: 3, endLine: 8 }), "src/a.ex:3-8");
});

test("提示只包含工作站訊息與檢索片段", () => {
    const hits = [
        { path: "src/a.ex", startLine: 2, endLine: 4, text: "def hello, do: :world" }
    ];
    const prompt = buildUserPrompt("hello 在哪裡？", {
        workspaceText: "專案：demo\n目前編輯檔案：src/a.ex",
        hits
    });

    assert.match(prompt, /<workspace>/);
    assert.match(prompt, /專案：demo/);
    assert.match(prompt, /<workdesk_context>/);
    assert.match(prompt, /\[1\] src\/a\.ex:2-4/);
    assert.doesNotMatch(prompt, /node_modules/);
});

test("formatContextHits 遵守字元上限", () => {
    const hits = [
        { path: "a.ex", startLine: 1, text: "x".repeat(50) },
        { path: "b.ex", startLine: 1, text: "y".repeat(50) }
    ];
    const context = formatContextHits(hits, { maxChars: 60 });
    assert.match(context, /a\.ex/);
    assert.doesNotMatch(context, /b\.ex/);
});

test("無模型時的替代回覆只列出工作桌片段", () => {
    const fallback = buildRetrievalFallback("路由", [
        { path: "src/router.ex", startLine: 5, endLine: 6, text: "def route(_), do: :ok" }
    ]);
    assert.match(fallback, /未連線語言模型/);
    assert.match(fallback, /src\/router\.ex:5-6/);

    const empty = buildRetrievalFallback("不存在", []);
    assert.match(empty, /沒有與問題直接相關/);

    const withWorkspace = buildRetrievalFallback("狀態", [], {
        workspaceText: "專案：demo\n目前編輯檔案：src/a.ex"
    });
    assert.match(withWorkspace, /專案：demo/);
    assert.match(withWorkspace, /src\/a\.ex/);
});
