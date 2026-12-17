// 向量檢索與混合排序：純函式，不依賴 DOM 或網路。
// 由 ai_panel 傳入 Gemini Embeddings 產生的向量。

export function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;

    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }

    if (!normA || !normB) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function buildVectorIndex(chunks, vectors) {
    if (!Array.isArray(chunks) || !Array.isArray(vectors)) {
        throw new TypeError("chunks 與 vectors 必須是陣列");
    }

    return chunks
        .map((chunk, index) => ({ chunk, vector: vectors[index] }))
        .filter(({ vector }) => Array.isArray(vector) && vector.length)
        .map(({ chunk, vector }) => ({ ...chunk, vector }));
}

/** 以 cosine similarity 找出相近片段；回傳格式與 BM25 search 相同。 */
export function searchVectorIndex(entries, queryVector, { limit = 6, minScore = 0.1 } = {}) {
    if (!Array.isArray(entries) || !entries.length) return [];

    const results = [];
    for (const entry of entries) {
        const score = cosineSimilarity(entry.vector, queryVector);
        if (score < minScore) continue;
        const { vector, ...hit } = entry;
        results.push({ ...hit, score });
    }

    return results
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine)
        .slice(0, limit);
}

/**
 * 合併 Gemini 向量與 BM25 分數。兩邊各自正規化後加權，
 * 讓語意相近與精確識別字命中都能被保留。
 */
export function hybridSearch({
    denseHits = [],
    lexicalHits = [],
    limit = 6,
    denseWeight = 0.75,
    minScore = 0.08
} = {}) {
    const lexicalMax = Math.max(...lexicalHits.map(hit => hit.score), 0) || 1;
    const merged = new Map();

    for (const hit of denseHits) {
        merged.set(hit.chunkId, { ...hit, score: hit.score * denseWeight });
    }

    for (const hit of lexicalHits) {
        const lexicalScore = (hit.score / lexicalMax) * (1 - denseWeight);
        const existing = merged.get(hit.chunkId);
        if (existing) {
            existing.score += lexicalScore;
        } else {
            merged.set(hit.chunkId, { ...hit, score: lexicalScore });
        }
    }

    return [...merged.values()]
        .filter(hit => hit.score >= minScore)
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine)
        .slice(0, limit);
}
