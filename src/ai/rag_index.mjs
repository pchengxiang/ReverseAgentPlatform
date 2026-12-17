// 純函式 RAG 核心：不依賴 DOM，方便以 node --test 驗證。
// 設計原則：只處理呼叫端明確傳入的文件（工作桌檔案），不會自行掃描專案。

const CJK_PART = /^[\u3400-\u9fff\uf900-\ufaff]+$/;
const TOKEN_PATTERN = /[A-Za-z0-9_]+|[\u3400-\u9fff\uf900-\ufaff]+/g;

/** 將程式碼與中英文切成可檢索的詞；中文採單字＋相鄰雙字。 */
export function tokenize(text) {
    const normalized = String(text ?? "").normalize("NFKC");
    const tokens = [];
    let match;

    TOKEN_PATTERN.lastIndex = 0;
    while ((match = TOKEN_PATTERN.exec(normalized))) {
        const part = match[0];

        if (CJK_PART.test(part)) {
            for (const char of part) tokens.push(char);
            for (let i = 0; i < part.length - 1; i += 1) {
                tokens.push(part.slice(i, i + 2));
            }
            continue;
        }

        tokens.push(part.toLowerCase());

        // snake_case 與 camelCase 都拆成子詞，讓 Router 能命中 SampleRouter。
        const pieces = part
            .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
            .split("_")
            .filter(Boolean);
        if (pieces.length > 1) {
            for (const piece of pieces) tokens.push(piece.toLowerCase());
        }
    }

    return tokens;
}

function countLines(text) {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) count += 1;
    }
    return count;
}

/**
 * 以字元上限切塊，盡量停在換行處，並保留少量重疊避免跨塊語意斷裂。
 * 回傳的 startLine / endLine 為 1-based，可直接作為引用標示。
 */
export function chunkText(text, { maxChars = 1200, overlapChars = 160 } = {}) {
    const source = String(text ?? "").replace(/\r\n?/g, "\n");
    if (!source.trim()) return [];
    if (maxChars < 80) throw new RangeError("maxChars 至少需為 80");

    const chunks = [];
    let position = 0;
    let line = 1;

    while (position < source.length) {
        let end = Math.min(position + maxChars, source.length);

        if (end < source.length) {
            const newline = source.lastIndexOf("\n", end - 1);
            if (newline > position + Math.floor(maxChars * 0.5)) {
                end = newline + 1;
            }
        }

        const content = source.slice(position, end);
        const lineSpan = countLines(content);

        chunks.push({
            text: content,
            startLine: line,
            endLine: line + lineSpan
        });

        if (end >= source.length) break;

        const overlapStart = Math.max(position + 1, end - overlapChars);
        let nextPosition = source.lastIndexOf("\n", overlapStart);
        nextPosition = nextPosition < position ? overlapStart : nextPosition + 1;
        if (nextPosition <= position) nextPosition = end;

        line += countLines(source.slice(position, nextPosition));
        position = nextPosition;
    }

    return chunks;
}

function addToMap(map, key) {
    map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * 建立 BM25 索引。documents 每筆需有 { id, path, text, kind? }。
 * 呼叫端必須自行決定文件範圍；本函式不會讀取任何檔案。
 */
export function buildIndex(documents, options = {}) {
    const { maxChars = 1200, overlapChars = 160 } = options;
    const chunks = [];
    const documentFrequency = new Map();
    let totalLength = 0;

    for (const document of documents) {
        const pieces = Array.isArray(document.chunks)
            ? document.chunks
            : chunkText(document.text, { maxChars, overlapChars });

        pieces.forEach((piece, index) => {
            const tokens = tokenize(piece.text);
            if (!tokens.length) return;

            const termCounts = new Map();
            for (const token of tokens) addToMap(termCounts, token);
            for (const token of termCounts.keys()) addToMap(documentFrequency, token);

            totalLength += tokens.length;
            chunks.push({
                chunkId: `${document.id ?? document.path}#${index}`,
                documentId: document.id ?? document.path,
                path: document.path,
                title: document.title ?? document.path.split("/").pop(),
                kind: document.kind ?? "file",
                text: piece.text,
                startLine: piece.startLine,
                endLine: piece.endLine,
                length: tokens.length,
                termCounts
            });
        });
    }

    return {
        chunks,
        documentFrequency,
        documentCount: chunks.length,
        averageLength: chunks.length ? totalLength / chunks.length : 0
    };
}

/**
 * BM25 檢索。只會回傳索引內的文件，因此天然限制在工作桌範圍。
 * 另加入路徑／檔名命中加分，讓「這個檔案在做什麼」更容易命中正確來源。
 */
export function search(index, query, { limit = 6, minScore = 0.01 } = {}) {
    if (!index?.chunks?.length) return [];

    const queryTokens = [...new Set(tokenize(query))];
    if (!queryTokens.length) return [];

    const normalizedQuery = String(query ?? "").trim().toLowerCase();
    const k1 = 1.2;
    const b = 0.75;
    const results = [];

    for (const chunk of index.chunks) {
        let score = 0;

        for (const token of queryTokens) {
            const frequency = chunk.termCounts.get(token) ?? 0;
            if (!frequency) continue;

            const documentFrequency = index.documentFrequency.get(token) ?? 0;
            const idf = Math.log(1 + (index.documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
            const denominator = frequency + k1 * (1 - b + b * (chunk.length / (index.averageLength || 1)));

            score += idf * ((frequency * (k1 + 1)) / denominator);
        }

        if (normalizedQuery.length >= 2) {
            const haystack = `${chunk.path} ${chunk.text.slice(0, 400)}`.toLowerCase();
            if (haystack.includes(normalizedQuery)) score += 3;
            const filename = chunk.path.split("/").pop().toLowerCase();
            if (normalizedQuery.includes(filename)) score += 2;
        }

        if (score >= minScore) {
            results.push({ ...chunk, score });
        }
    }

    return results
        .sort((a, b2) => b2.score - a.score || a.path.localeCompare(b2.path) || a.startLine - b2.startLine)
        .slice(0, limit);
}

export function citationLabel(hit) {
    const range = hit.startLine
        ? `:${hit.startLine}${hit.endLine && hit.endLine !== hit.startLine ? `-${hit.endLine}` : ""}`
        : "";
    return `${hit.path}${range}`;
}
