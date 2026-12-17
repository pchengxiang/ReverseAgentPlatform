// Gemini API 連線層：對話使用 streamGenerateContent，RAG 使用 Gemini Embeddings。
// API Key 只存在瀏覽器 localStorage；正式部署建議改由後端代理。

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const SETTINGS_KEY = "reverse-agent-ai-settings";

export const DEFAULT_SETTINGS = {
    apiKey: "",
    model: "gemini-3.5-flash-lite",
    embeddingModel: "gemini-embedding-001",
    useEmbeddings: true,
    embeddingDimensions: 768,
    temperature: 0.3,
    mode: "agent"
};

export function loadAiSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
        return { ...DEFAULT_SETTINGS, ...saved };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

export function saveAiSettings(settings) {
    const next = { ...DEFAULT_SETTINGS, ...settings };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    return next;
}

export function modelLabel(settings) {
    if (!hasGeminiKey(settings) || !String(settings?.model ?? "").trim()) return "未設定";
    const prefix = settings.mode === "ask" ? "問答" : "Agent";
    return `${prefix} · ${modelPath(settings.model)}`;
}

export function hasGeminiKey(settings) {
    return Boolean(settings?.apiKey?.trim());
}

function modelPath(model) {
    const value = String(model || "").trim();
    return value.startsWith("models/") ? value.slice("models/".length) : value;
}

function apiKeyParam(settings) {
    if (!hasGeminiKey(settings)) {
        throw new Error("尚未設定 Gemini API Key。請在上方設定區填入 Key 後儲存。");
    }
    return encodeURIComponent(settings.apiKey.trim());
}

async function readError(response, settings) {
    const redact = text => {
        const key = settings?.apiKey?.trim();
        return key ? String(text).replaceAll(key, "[已隱藏]").replaceAll(encodeURIComponent(key), "[已隱藏]") : String(text);
    };
    try {
        const text = await response.text();
        if (!text) return `HTTP ${response.status}`;
        try {
            const payload = JSON.parse(text);
            return redact(payload.error?.message ?? text.slice(0, 400));
        } catch {
            return redact(text.slice(0, 400));
        }
    } catch {
        return `HTTP ${response.status}`;
    }
}

/** 將通用 messages 轉成 Gemini contents；連續同角色訊息會合併。 */
export function buildGeminiRequest(settings, messages) {
    const systemParts = [];
    const contents = [];

    for (const message of messages) {
        const text = String(message.content ?? "");
        if (!text) continue;

        if (message.role === "system") {
            systemParts.push(text);
            continue;
        }

        const role = message.role === "assistant" ? "model" : "user";
        const last = contents.at(-1);
        if (last?.role === role) {
            last.parts[0].text += `\n\n${text}`;
        } else {
            contents.push({ role, parts: [{ text }] });
        }
    }

    return {
        ...(systemParts.length
            ? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } }
            : {}),
        contents,
        generationConfig: {
            temperature: Number(settings.temperature) || 0
        }
    };
}

function extractCandidateText(payload) {
    if (payload?.error) {
        throw new Error(payload.error.message ?? String(payload.error));
    }
    if (payload?.promptFeedback?.blockReason) {
        throw new Error(`Gemini 阻擋了此請求：${payload.promptFeedback.blockReason}`);
    }

    const candidate = payload?.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    return parts
        .filter(part => typeof part.text === "string" && !part.thought)
        .map(part => part.text)
        .join("");
}

/** 組合支援 Function Calling 的 Gemini generateContent 請求。 */
export function buildGeminiAgentRequest(
    settings,
    { systemInstruction = "", contents = [], tools = [] } = {}
) {
    return {
        ...(systemInstruction
            ? { systemInstruction: { parts: [{ text: String(systemInstruction) }] } }
            : {}),
        contents,
        ...(tools.length ? { tools } : {}),
        generationConfig: {
            temperature: Number(settings?.temperature) || 0
        }
    };
}

/** 執行單輪 Gemini Agent（支援 Function Calling，並保留完整 content 供多輪工具呼叫）。 */
export async function generateAgentTurn({
    settings,
    systemInstruction = "",
    contents = [],
    tools = [],
    signal
} = {}) {
    const key = apiKeyParam(settings);
    const model = modelPath(settings.model);
    if (!model) throw new Error("尚未設定 Gemini 對話模型。");

    const response = await fetch(
        `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${key}`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
                buildGeminiAgentRequest(settings, { systemInstruction, contents, tools })
            ),
            signal
        }
    );

    if (!response.ok) throw new Error(await readError(response, settings));

    const payload = await response.json();
    if (payload?.error) {
        throw new Error(payload.error.message ?? String(payload.error));
    }
    if (payload?.promptFeedback?.blockReason) {
        throw new Error(`Gemini 阻擋了此請求：${payload.promptFeedback.blockReason}`);
    }

    const candidate = payload?.candidates?.[0];
    const content = candidate?.content ?? { role: "model", parts: [] };
    const parts = content.parts ?? [];

    const text = parts
        .filter(part => typeof part.text === "string" && !part.thought)
        .map(part => part.text)
        .join("");

    const functionCalls = parts
        .filter(part => part.functionCall)
        .map(part => ({
            id: part.functionCall.id,
            name: part.functionCall.name,
            args: part.functionCall.args ?? {}
        }));

    return { content, text, functionCalls };
}

/** 串流 Gemini 對話；onToken 會逐段收到文字。 */
export async function streamChat({ settings, messages, signal, onToken }) {
    const key = apiKeyParam(settings);
    const model = modelPath(settings.model);
    if (!model) throw new Error("尚未設定 Gemini 對話模型。");

    const response = await fetch(
        `${GEMINI_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${key}`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(buildGeminiRequest(settings, messages)),
            signal
        }
    );

    if (!response.ok) throw new Error(await readError(response, settings));
    if (!response.body) throw new Error("Gemini 回應沒有內容");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const data = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
        if (!data || data === "[DONE]") return;

        let payload;
        try {
            payload = JSON.parse(data);
        } catch {
            return;
        }

        const token = extractCandidateText(payload);
        if (token) {
            fullText += token;
            onToken(token);
        }
    };

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
            handleLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
        }
    }

    if (buffer.trim()) handleLine(buffer);
    return fullText;
}

/**
 * 使用 Gemini Embeddings 產生向量。文件與查詢分開 taskType，
 * 一次最多 100 筆，避免超過批次限制。
 */
export async function embedTexts({
    settings,
    texts,
    taskType = "RETRIEVAL_DOCUMENT",
    signal
} = {}) {
    const key = apiKeyParam(settings);
    const model = modelPath(settings.embeddingModel);
    if (!model) throw new Error("尚未設定 Gemini Embedding 模型。");
    if (!Array.isArray(texts) || !texts.length) return [];

    const vectors = [];
    const batchSize = 100;

    for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const requests = batch.map(text => ({
            model: `models/${model}`,
            content: { parts: [{ text: String(text) }] },
            taskType,
            ...(settings.embeddingDimensions
                ? { outputDimensionality: Number(settings.embeddingDimensions) }
                : {})
        }));

        const response = await fetch(
            `${GEMINI_BASE}/models/${encodeURIComponent(model)}:batchEmbedContents?key=${key}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ requests }),
                signal
            }
        );

        if (!response.ok) throw new Error(await readError(response, settings));

        const payload = await response.json();
        const embeddings = payload.embeddings ?? [];
        if (embeddings.length !== batch.length) {
            throw new Error(`Gemini Embeddings 回傳數量不符：預期 ${batch.length}，實際 ${embeddings.length}`);
        }

        for (const embedding of embeddings) {
            vectors.push(embedding.values ?? []);
        }
    }

    return vectors;
}
