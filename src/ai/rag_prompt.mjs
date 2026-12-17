// 提示組裝：確保模型只看到「工作站訊息」與檢索出的工作桌片段。
// 這裡不讀取檔案，也不接受整個專案，避免範圍意外擴大。

export const SYSTEM_PROMPT = [
    "你是「Elixir 特化編碼平台」右側 AI 工作區的助理。",
    "你只能根據使用者提供的工作站訊息與工作桌參考片段回答。",
    "工作桌以外的專案檔案一律視為未知；不要假裝看過，也不要要求掃描整個專案。",
    "回答使用繁體中文，簡潔且可操作。",
    "引用片段時使用 [1]、[2] 這種編號，並在必要時標出檔案路徑與行號。",
    "若提供的資訊不足，直接說明不足之處，不要編造。"
].join("\n");

/**
 * 將檢索結果整理成有編號的上下文。每筆 hit 需有 path、text、startLine。
 * 最多保留 maxChars 字元，避免把無關內容塞進提示。
 */
export function formatContextHits(hits, { maxChars = 6000 } = {}) {
    const blocks = [];
    let used = 0;

    hits.forEach((hit, index) => {
        const range = hit.startLine
            ? `:${hit.startLine}${hit.endLine && hit.endLine !== hit.startLine ? `-${hit.endLine}` : ""}`
            : "";
        const block = `[${index + 1}] ${hit.path}${range}\n${hit.text}`;

        if (used + block.length > maxChars && blocks.length) return;
        blocks.push(block);
        used += block.length;
    });

    return blocks.join("\n\n");
}

/**
 * 組出給模型的使用者訊息。workspaceText 每次即時產生，
 * 因此「目前開啟哪個檔案」這類問題不需要向量檢索也能回答。
 */
export function buildUserPrompt(question, { workspaceText = "", hits = [] } = {}) {
    const sections = [];

    if (workspaceText.trim()) {
        sections.push(`<workspace>\n${workspaceText.trim()}\n</workspace>`);
    }

    const context = formatContextHits(hits);
    if (context) {
        sections.push(`<workdesk_context>\n${context}\n</workdesk_context>`);
    }

    sections.push(`<question>\n${String(question ?? "").trim()}\n</question>`);
    return sections.join("\n\n");
}

/** 沒有模型可用時的檢索摘要，仍然只呈現工作站訊息與工作桌片段。 */
export function buildRetrievalFallback(question, hits, { workspaceText = "" } = {}) {
    const workspace = workspaceText.trim()
        ? `工作站訊息：\n${workspaceText.trim()}`
        : "";

    if (!hits.length) {
        return [
            workspace,
            "工作桌目前沒有與問題直接相關的片段。以上為即時工作站訊息；請把相關檔案加入工作桌後再試。"
        ].filter(Boolean).join("\n\n");
    }

    const lines = hits.map((hit, index) => {
        const range = hit.startLine
            ? `:${hit.startLine}${hit.endLine && hit.endLine !== hit.startLine ? `-${hit.endLine}` : ""}`
            : "";
        const preview = hit.text.trim().split("\n").slice(0, 6).join("\n");
        return `[${index + 1}] ${hit.path}${range}\n${preview}`;
    });

    return [
        workspace,
        `目前未連線語言模型，先提供與「${String(question ?? "").trim()}」最相關的工作桌片段：`,
        ...lines
    ].filter(Boolean).join("\n\n");
}
