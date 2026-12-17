import test from "node:test";
import assert from "node:assert/strict";
import {
    loadAiSettings, saveAiSettings, modelLabel, generateAgentTurn, streamChat
} from "../src/ai/ai_client.js";

test("模式標籤與實際使用的共用模型一致，未設定時不顯示金鑰", async () => {
    const store = new Map();
    globalThis.localStorage = {
        getItem: key => store.get(key) ?? null,
        setItem: (key, value) => store.set(key, value)
    };
    assert.equal(modelLabel(loadAiSettings()), "未設定");
    const settings = saveAiSettings({ apiKey: "test-secret", model: "models/test-model" });
    assert.equal(loadAiSettings().model, settings.model);
    assert.equal(modelLabel({ ...settings, mode: "agent" }), "Agent · test-model");
    assert.equal(modelLabel({ ...settings, mode: "ask" }), "問答 · test-model");
    const urls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        urls.push(url);
        if (url.includes(":generateContent")) {
            return { ok: true, json: async () => ({ candidates: [] }) };
        }
        return { ok: true, body: new ReadableStream({ start(controller) { controller.close(); } }) };
    };
    try {
        await generateAgentTurn({ settings });
        await streamChat({ settings, messages: [], onToken() {} });
        assert.ok(urls[0].includes("/models/test-model:generateContent"));
        assert.ok(urls[1].includes("/models/test-model:streamGenerateContent"));
    } finally {
        globalThis.fetch = originalFetch;
        delete globalThis.localStorage;
    }
});
