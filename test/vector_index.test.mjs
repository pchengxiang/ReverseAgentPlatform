import test from "node:test";
import assert from "node:assert/strict";
import {
    buildVectorIndex,
    cosineSimilarity,
    hybridSearch,
    searchVectorIndex
} from "../src/ai/vector_index.mjs";
import { buildGeminiRequest } from "../src/ai/ai_client.js";

test("cosineSimilarity 處理相同、正交與維度不符", () => {
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 2], [1]), 0);
    assert.equal(cosineSimilarity([], []), 0);
});

test("buildVectorIndex 保留有效的片段與向量", () => {
    const chunks = [
        { chunkId: "a#0", path: "a.ex", text: "alpha" },
        { chunkId: "a#1", path: "a.ex", text: "beta" }
    ];
    const index = buildVectorIndex(chunks, [[1, 0], []]);

    assert.equal(index.length, 1);
    assert.equal(index[0].chunkId, "a#0");
    assert.deepEqual(index[0].vector, [1, 0]);
});

test("searchVectorIndex 依 cosine 分數排序並回傳引用欄位", () => {
    const entries = buildVectorIndex(
        [
            { chunkId: "router#0", path: "src/router.ex", startLine: 1, endLine: 2, text: "route" },
            { chunkId: "mix#0", path: "mix.exs", startLine: 1, endLine: 2, text: "deps" }
        ],
        [[1, 0], [0.2, 0.98]]
    );

    const hits = searchVectorIndex(entries, [1, 0], { limit: 2, minScore: 0.1 });
    assert.equal(hits[0].path, "src/router.ex");
    assert.equal(hits[0].startLine, 1);
    assert.equal("vector" in hits[0], false);
    assert.ok(hits[0].score > hits[1].score);
});

test("hybridSearch 合併向量與 BM25，保留精確命中", () => {
    const denseHits = [
        { chunkId: "a#0", path: "a.ex", startLine: 1, score: 0.9 },
        { chunkId: "b#0", path: "b.ex", startLine: 1, score: 0.7 }
    ];
    const lexicalHits = [
        { chunkId: "b#0", path: "b.ex", startLine: 1, score: 10 },
        { chunkId: "c#0", path: "c.ex", startLine: 1, score: 8 }
    ];

    const hits = hybridSearch({ denseHits, lexicalHits, limit: 3, minScore: 0 });
    assert.equal(hits.length, 3);
    // 精確詞彙命中讓 b#0 同時獲得向量與 BM25 分數，排在純向量命中的 a#0 前面。
    assert.equal(hits[0].chunkId, "b#0");

    const b = hits.find(hit => hit.chunkId === "b#0");
    assert.ok(b.score > 0.7 * 0.75);
    assert.ok(hits.some(hit => hit.chunkId === "c#0"));
});

test("buildGeminiRequest 轉換角色並合併系統提示", () => {
    const payload = buildGeminiRequest(
        { temperature: 0.2 },
        [
            { role: "system", content: "只使用工作桌內容。" },
            { role: "user", content: "第一個問題" },
            { role: "assistant", content: "第一個回答" },
            { role: "user", content: "第二個問題" }
        ]
    );

    assert.equal(payload.systemInstruction.parts[0].text, "只使用工作桌內容。");
    assert.equal(payload.contents[0].role, "user");
    assert.equal(payload.contents[1].role, "model");
    assert.equal(payload.contents[0].parts[0].text, "第一個問題");
    assert.equal(payload.generationConfig.temperature, 0.2);
});
