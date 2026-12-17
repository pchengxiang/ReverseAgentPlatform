// 右側 AI 工作區：以工作桌為唯一 RAG 來源，搭配即時工作站訊息。
// 不會呼叫檔案樹掃描，也不會把整個專案送進提示。

import { editor } from "../main.js";
import { openFile } from "../editor/editor.js";
import { getProjectInfo } from "../directory/load_project.js";
import { removeDeskReference } from "../desk/desk_file.js";
import {
    agentFileTool, ensureAgentWorkspace, changeAgentDesk, closeAgentWorkspace
} from "./agent_files_client.js";
import {
    buildIndex,
    search,
    citationLabel
} from "./rag_index.mjs";
import {
    buildVectorIndex,
    hybridSearch,
    searchVectorIndex
} from "./vector_index.mjs";
import {
    SYSTEM_PROMPT,
    buildRetrievalFallback,
    buildUserPrompt
} from "./rag_prompt.mjs";
import {
    collectDeskDocuments,
    getScopedDeskReferences,
    collectWorkspaceSnapshot,
    formatWorkspaceText
} from "./workspace_context.js";
import {
    embedTexts,
    generateAgentTurn,
    hasGeminiKey,
    loadAiSettings,
    modelLabel,
    saveAiSettings,
    streamChat
} from "./ai_client.js";
import { runAgentLoop } from "./agent_runner.mjs";

const aiPanel = document.getElementById("aiPanel");
const aiMessages = document.getElementById("aiMessages");
const outputTabs = document.querySelectorAll("[data-output-tab]");
const outputPanelMap = {
    chat: document.getElementById("outputTabChat"),
    terminal: document.getElementById("outputTabTerminal"),
    output: document.getElementById("outputTabOutput")
};
const deskIndexedCount = document.getElementById("deskIndexedCount");
const aiOpenSettings = document.getElementById("aiOpenSettings");
const aiIndexStatus = document.getElementById("aiIndexStatus");
const aiRebuildIndex = document.getElementById("aiRebuildIndex");
const aiComposer = document.getElementById("aiComposer");
const aiQuestion = document.getElementById("aiQuestion");
const aiSend = document.getElementById("aiSend");
const aiModelLabel = document.getElementById("aiModelLabel");
const aiModeAgent = document.getElementById("aiModeAgent");
const aiModeAsk = document.getElementById("aiModeAsk");
const aiSettingsDrawer = document.getElementById("aiSettingsDrawer");
const aiToggleSettings = document.getElementById("aiToggleSettings");
const aiClearChat = document.getElementById("aiClearChat");
const aiApiKey = document.getElementById("aiApiKey");
const aiModel = document.getElementById("aiModel");
const aiEmbeddingModel = document.getElementById("aiEmbeddingModel");
const aiUseEmbeddings = document.getElementById("aiUseEmbeddings");
const aiSettingsHint = document.getElementById("aiSettingsHint");
const aiSaveSettings = document.getElementById("aiSaveSettings");

const DEFAULT_WELCOME_TEXT =
    "已就緒。Agent 可以唯讀掃描整個專案，但只會修改工作桌上的檔案；AI 產生的新程式碼會依「全工作桌自動導入」篩選規則直接加入工作桌。";

let index = null;
let vectorIndex = null;
let indexStale = true;
let building = null;
let busy = false;
let conversation = [];
let rebuildTimer = null;
let deskRevision = 0;
let indexedFileCount = 0;
let indexableCount = 0;
let availabilityRevision = 0;

const isPanelOpen = () => aiPanel && !aiPanel.classList.contains("hidden");

function activateOutputTab(tabName) {
    outputTabs.forEach(tab => {
        const active = tab.dataset.outputTab === tabName;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", String(active));
    });
    Object.entries(outputPanelMap).forEach(([name, panel]) => {
        panel?.classList.toggle("is-active", name === tabName);
    });
}

function setSettingsOpen(open) {
    if (!aiSettingsDrawer) return;
    aiSettingsDrawer.classList.toggle("hidden", !open);
    aiToggleSettings?.setAttribute("aria-expanded", String(open));
}

function setBusy(next) {
    busy = next;
    aiSend.disabled = next;
    refreshScope();
    if (aiClearChat) aiClearChat.disabled = next;
    if (aiModeAgent) aiModeAgent.disabled = next;
    if (aiModeAsk) aiModeAsk.disabled = next;
    aiSend.textContent = next ? "執行中…" : "送出";
}

function applyModeUi(mode) {
    const isAgent = mode !== "ask";
    aiModeAgent?.classList.toggle("is-active", isAgent);
    aiModeAsk?.classList.toggle("is-active", !isAgent);
    aiModeAgent?.setAttribute("aria-pressed", String(isAgent));
    aiModeAsk?.setAttribute("aria-pressed", String(!isAgent));
    if (aiQuestion) {
        aiQuestion.placeholder = isAgent
            ? "下達 Agent 任務，例如：修改目前模組或新增測試檔案…"
            : "詢問工作桌上的檔案，例如：這個模組的進入點在哪裡？";
    }
}

function setIndexStatus(text, stale = false) {
    aiIndexStatus.textContent = text;
    aiIndexStatus.title = text;
    aiIndexStatus.classList.toggle("is-stale", stale);
}

function refreshScope() {
    if (deskIndexedCount) deskIndexedCount.textContent = `已索引 ${indexedFileCount} 檔`;
    aiRebuildIndex.disabled = busy || Boolean(building) || indexableCount === 0;
}

async function refreshIndexAvailability() {
    const revision = ++availabilityRevision;
    indexableCount = 0;
    refreshScope();
    try {
        const { documents } = await collectDeskDocuments();
        if (revision !== availabilityRevision) return;
        indexableCount = documents.length;
        if (!indexableCount) setIndexStatus("工作桌沒有可索引的檔案。");
        refreshScope();
    } catch {
        if (revision === availabilityRevision) setIndexStatus("無法讀取工作桌索引來源。", true);
    }
}

function applySettingsToForm(settings) {
    aiApiKey.value = "";
    aiApiKey.placeholder = hasGeminiKey(settings) ? "已設定，留空保留原值" : "輸入 API Key";
    aiModel.value = settings.model;
    aiEmbeddingModel.value = settings.embeddingModel;
    aiUseEmbeddings.checked = Boolean(settings.useEmbeddings);
    aiModelLabel.textContent = modelLabel(settings);
    aiModelLabel.title = aiModelLabel.textContent;
    aiOpenSettings?.classList.toggle("hidden", modelLabel(settings) !== "未設定");
    applyModeUi(settings.mode);
}

function currentFormSettings() {
    return {
        ...loadAiSettings(),
        apiKey: aiApiKey.value.trim() || loadAiSettings().apiKey,
        model: aiModel.value.trim(),
        embeddingModel: aiEmbeddingModel.value.trim(),
        useEmbeddings: aiUseEmbeddings.checked
    };
}

function scrollMessagesToEnd() {
    if (aiMessages) aiMessages.scrollTop = aiMessages.scrollHeight;
}

function createMessage(role, text = "") {
    const article = document.createElement("article");
    article.className = `ai-message ${role}`;
    const body = document.createElement("div");
    body.className = "ai-message-body";
    body.textContent = text;
    article.appendChild(body);
    aiMessages.appendChild(article);
    scrollMessagesToEnd();
    return { article, body };
}

function addSystemNote(text) {
    const { article } = createMessage("system-note", text);
    return article;
}

/** 建立索引：只讀取工作桌檔案內容。 */
async function rebuildIndex({ silent = false } = {}) {
    if (building) return building;

    const revisionAtStart = deskRevision;
    building = (async () => {
        if (!silent) setIndexStatus("正在讀取工作桌檔案…");
        const settings = loadAiSettings();
        const { documents, notes } = await collectDeskDocuments();
        const nextIndex = buildIndex(documents, { maxChars: 1200, overlapChars: 160 });

        index = nextIndex;
        vectorIndex = null;
        indexStale = revisionAtStart !== deskRevision;
        if (indexStale) {
            setIndexStatus("工作桌在索引期間有變更，下次提問時會再重建。", true);
            refreshScope();
            return index;
        }

        let retrievalMode = "本地 BM25";
        let embeddingNote = "";

        if (!documents.length) {
            setIndexStatus("工作桌沒有可索引的檔案；仍可詢問工作站訊息。");
            refreshScope();
            return index;
        }

        if (settings.useEmbeddings && hasGeminiKey(settings) && nextIndex.chunks.length) {
            try {
                if (!silent) setIndexStatus("正在建立 Gemini 向量索引…");
                const vectors = await embedTexts({
                    settings,
                    texts: nextIndex.chunks.map(chunk => chunk.text),
                    taskType: "RETRIEVAL_DOCUMENT"
                });
                vectorIndex = buildVectorIndex(nextIndex.chunks, vectors);
                retrievalMode = `Gemini 向量 + BM25（${vectors[0]?.length ?? 0} 維）`;
            } catch (error) {
                embeddingNote = `向量索引失敗，已改用 BM25：${error.message}`;
            }
        } else if (settings.useEmbeddings) {
            embeddingNote = "尚未設定 Gemini API Key，使用本地 BM25。";
        }

        if (revisionAtStart !== deskRevision) {
            indexStale = true;
            setIndexStatus("工作桌已變更，請重新建立索引。", true);
            return index;
        }
        indexedFileCount = documents.length;
        const total = `索引 ${nextIndex.chunks.length} 個片段 · ${retrievalMode}`;
        const details = [notes[0], embeddingNote].filter(Boolean).join("；");
        setIndexStatus(details ? `${total}；${details}` : total, Boolean(embeddingNote));
        refreshScope();
        return index;
    })();

    try {
        return await building;
    } catch (error) {
        indexStale = true;
        setIndexStatus(`索引建立失敗：${error.message}`, true);
        throw error;
    } finally {
        building = null;
        refreshScope();
    }
}

async function ensureIndex() {
    if (!index || indexStale) return rebuildIndex({ silent: true });
    return index;
}

function findDeskItem(path) {
    return getScopedDeskReferences().find(reference => reference.path === path)?.item ?? null;
}

/** 將檢索命中列為可點擊的引用；點擊會開啟原始檔案並跳到行號。 */
function renderSources(container, hits) {
    if (!hits.length) return;

    const sources = document.createElement("div");
    sources.className = "ai-sources";
    const title = document.createElement("div");
    title.className = "ai-sources-title";
    title.textContent = "引用來源（僅工作桌）";
    sources.appendChild(title);

    hits.forEach((hit, position) => {
        const item = findDeskItem(hit.path);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ai-source";
        button.textContent = `[${position + 1}] ${citationLabel(hit)}${item ? "" : "（無法開啟）"}`;
        button.disabled = !item;

        if (item) {
            button.addEventListener("click", async () => {
                try {
                    await openFile({ ...item, path: hit.path });
                    if (hit.startLine && editor) {
                        editor.revealLineInCenter(hit.startLine);
                        editor.setPosition({ lineNumber: hit.startLine, column: 1 });
                        editor.focus();
                    }
                } catch (error) {
                    addSystemNote(`開啟引用失敗：${error.message}`);
                }
            });
        }

        sources.appendChild(button);
    });

    container.appendChild(sources);
}

function createAgentToolExecutors() {
    return {
        list_project_files: () => agentFileTool("list"),
        read_project_file: ({ path }) => agentFileTool("read", { path }),
        list_desk_files: () => agentFileTool("list_desk"),
        write_project_file: ({ path, content, reason }) => agentFileTool("write", { path, content, reason })
    };
}

function formatToolStep(name, args = {}) {
    switch (name) {
        case "get_workspace_status":
            return "檢查工作區狀態";
        case "get_active_editor":
            return "讀取目前編輯器";
        case "list_project_files":
            return "掃描專案檔案";
        case "read_project_file":
            return `唯讀讀取專案：${args.path ?? ""}`;
        case "list_desk_files":
            return "列出工作桌檔案";
        case "read_desk_file":
            return `讀取工作桌：${args.path ?? ""}`;
        case "add_desk_file":
            return `加入工作桌：${args.path ?? ""}`;
        case "edit_active_editor":
            return args.reason ? `修改編輯器：${args.reason}` : "修改編輯器程式碼";
        case "write_project_file":
            return `寫入檔案：${args.path ?? ""}`;
        case "save_active_file":
            return "儲存目前檔案";
        default:
            return name;
    }
}

async function runAgentTask({ settings, trimmed, history, workspaceText, hits, assistant }) {
    if (!hasGeminiKey(settings)) {
        setSettingsOpen(true);
        assistant.body.textContent = "Antigravity Agent 需要 Gemini API Key 才能執行工具與生成程式碼。請先於上方設定填入 Key 後儲存。";
        return assistant.body.textContent;
    }

    const stepsContainer = document.createElement("div");
    stepsContainer.className = "ai-tool-steps hidden";
    assistant.article.insertBefore(stepsContainer, assistant.body);

    const activeStepEls = [];
    const result = await runAgentLoop({
        settings,
        userTask: trimmed,
        history,
        workspaceText,
        hits,
        toolExecutors: createAgentToolExecutors(),
        callModel: generateAgentTurn,
        onEvent: event => {
            if (event.type === "tool_start") {
                stepsContainer.classList.remove("hidden");
                const el = document.createElement("div");
                el.className = "ai-tool-step";
                el.textContent = `⏳ ${formatToolStep(event.name, event.args)}`;
                stepsContainer.appendChild(el);
                activeStepEls.push(el);
                scrollMessagesToEnd();
            } else if (event.type === "tool_end") {
                const el = activeStepEls.at(-1);
                if (el) {
                    el.classList.add(event.ok ? "is-ok" : "is-error");
                    const label = formatToolStep(event.name, event.args);
                    el.textContent = event.ok
                        ? `✓ ${label}`
                        : `✕ ${label}（${event.result?.error ?? "失敗"}）`;
                }
                scrollMessagesToEnd();
            }
        }
    });

    const answer = result.answer || "已完成操作，請確認編輯器內容。";
    assistant.body.textContent = answer;
    return answer;
}

async function ask(question) {
    const trimmed = question.trim();
    if (!trimmed || busy) return;

    const settings = loadAiSettings();
    setBusy(true);
    activateOutputTab("chat");
    createMessage("user", trimmed);
    aiQuestion.value = "";
    scrollMessagesToEnd();

    let assistant = null;

    try {
        const isAgent = settings.mode !== "ask";
        if (isAgent) {
            await ensureAgentWorkspace(getProjectInfo().name, getScopedDeskReferences().map(ref => ref.path));
        }
        const activeIndex = isAgent ? (indexStale ? null : index) : await ensureIndex();
        const snapshot = collectWorkspaceSnapshot();
        const workspaceText = isAgent
            ? `專案：${snapshot.projectName}；目前編輯路徑：${snapshot.activeFile ?? "無"}。工作桌權限請使用 list_desk_files 查詢。`
            : formatWorkspaceText(snapshot);
        const lexicalHits = activeIndex ? search(activeIndex, trimmed, { limit: 12 }) : [];
        let hits = lexicalHits.slice(0, 6);

        if (activeIndex && vectorIndex && settings.useEmbeddings && hasGeminiKey(settings)) {
            try {
                const [queryVector] = await embedTexts({
                    settings,
                    texts: [trimmed],
                    taskType: "RETRIEVAL_QUERY"
                });
                const denseHits = searchVectorIndex(vectorIndex, queryVector, { limit: 12, minScore: 0.1 });
                const combined = hybridSearch({ denseHits, lexicalHits, limit: 6 });
                if (combined.length) hits = combined;
            } catch (error) {
                addSystemNote(`Gemini 查詢向量失敗，已改用 BM25：${error.message}`);
            }
        }

        // Cached snippets may only enter the Agent prompt after a fresh backend read.
        if (isAgent) {
            const verified = [];
            for (const hit of hits) {
                try {
                    const file = await agentFileTool("read", { path: hit.path });
                    const normalized = file.content.replace(/\r\n?/g, "\n");
                    if (file.onDesk && normalized.includes(hit.text)) verified.push(hit);
                } catch { /* Unavailable or no longer authorized. */ }
            }
            hits = verified;
        }

        assistant = createMessage("assistant", "");
        const body = assistant.body;
        let answer = "";
        const history = conversation.slice(-6).map(message => ({
            role: message.role,
            content: message.content
        }));

        if (settings.mode !== "ask") {
            try {
                answer = await runAgentTask({
                    settings,
                    trimmed,
                    history,
                    workspaceText,
                    hits,
                    assistant
                });
            } catch (error) {
                answer = `Antigravity Agent 執行失敗：${error.message}`;
                body.textContent = answer;
            }
        } else {
            try {
                const messages = [
                    { role: "system", content: SYSTEM_PROMPT },
                    ...history,
                    {
                        role: "user",
                        content: buildUserPrompt(trimmed, { workspaceText, hits })
                    }
                ];

                await streamChat({
                    settings,
                    messages,
                    onToken: token => {
                        answer += token;
                        body.textContent = answer;
                        scrollMessagesToEnd();
                    }
                });

                if (!answer.trim()) {
                    answer = "模型沒有回傳內容。請確認模型名稱與端點設定。";
                    body.textContent = answer;
                }
            } catch (error) {
                if (!answer.trim()) {
                    answer = buildRetrievalFallback(trimmed, hits, { workspaceText });
                    body.textContent = answer;
                    if (!hasGeminiKey(settings)) {
                        addSystemNote("尚未設定 Gemini API Key，目前只顯示工作站訊息與工作桌片段。");
                    } else {
                        addSystemNote(`Gemini 呼叫失敗：${error.message}`);
                    }
                } else {
                    body.textContent = answer;
                    addSystemNote(`模型串流中斷：${error.message}`);
                }
            }
        }

        renderSources(assistant.article, hits);
        conversation.push({ role: "user", content: trimmed });
        conversation.push({ role: "assistant", content: answer });
        conversation = conversation.slice(-8);
    } catch (error) {
        if (!assistant) assistant = createMessage("assistant", "");
        assistant.body.textContent = settings.mode !== "ask"
            ? `Agent 工作階段失敗：${error.message}`
            : `無法建立工作桌索引：${error.message}`;
    } finally {
        setBusy(false);
        scrollMessagesToEnd();
    }
}

// ── 事件綁定 ────────────────────────────────────────────────

[aiModeAgent, aiModeAsk].forEach(button => {
    button?.addEventListener("click", () => {
        if (busy) return;
        const nextMode = button.dataset.mode === "ask" ? "ask" : "agent";
        const saved = saveAiSettings({ ...loadAiSettings(), mode: nextMode });
        applyModeUi(saved.mode);
        aiModelLabel.textContent = modelLabel(saved);
        aiModelLabel.title = aiModelLabel.textContent;
        aiOpenSettings?.classList.toggle("hidden", modelLabel(saved) !== "未設定");
    });
});

aiComposer?.addEventListener("submit", event => {
    event.preventDefault();
    ask(aiQuestion.value);
});

aiQuestion?.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        ask(aiQuestion.value);
    }
});

aiRebuildIndex?.addEventListener("click", async () => {
    try {
        await rebuildIndex();
    } catch {
        // 狀態列已顯示錯誤。
    }
});

aiToggleSettings?.addEventListener("click", () => {
    const isOpen = aiSettingsDrawer && !aiSettingsDrawer.classList.contains("hidden");
    setSettingsOpen(!isOpen);
});

aiOpenSettings?.addEventListener("click", () => {
    setSettingsOpen(true);
    aiApiKey.focus();
});

outputTabs.forEach(tab => {
    tab.addEventListener("click", () => {
        activateOutputTab(tab.dataset.outputTab);
    });
});

aiClearChat?.addEventListener("click", () => {
    if (busy || !aiMessages) return;
    activateOutputTab("chat");
    conversation = [];
    aiMessages.replaceChildren();
    createMessage("assistant", DEFAULT_WELCOME_TEXT);
});

aiSaveSettings?.addEventListener("click", () => {
    const settings = saveAiSettings(currentFormSettings());
    applySettingsToForm(settings);

    indexStale = true;
    vectorIndex = null;
    aiSettingsHint.textContent = "設定已儲存，正在重建索引…";
    setIndexStatus("Gemini 設定已更新，準備重建索引。", true);

    if (isPanelOpen() && !busy) {
        rebuildIndex({ silent: true })
            .then(() => { aiSettingsHint.textContent = "設定已儲存"; })
            .catch(() => { aiSettingsHint.textContent = "設定已儲存，但索引重建失敗"; })
            .finally(() => {
                window.setTimeout(() => { aiSettingsHint.textContent = ""; }, 3000);
            });
    } else {
        aiSettingsHint.textContent = "設定已儲存";
        window.setTimeout(() => { aiSettingsHint.textContent = ""; }, 2500);
    }
});

document.addEventListener("desk-references-changed", event => {
    const { action, path, reason } = event.detail ?? {};
    if (["add", "remove", "clear"].includes(action) && reason !== "project-changed") {
        changeAgentDesk(action === "clear" ? null : path, action === "add").catch(error => {
            if (action === "add") removeDeskReference(path);
            addSystemNote(`Agent 工作桌授權更新失敗：${error.message}`);
        });
    }
    deskRevision += 1;
    indexStale = true;
    indexedFileCount = 0;
    refreshScope();
    refreshIndexAvailability();
    setIndexStatus("工作桌已變更，下次提問時會重建索引。", true);

    if (!isPanelOpen() || busy) return;
    window.clearTimeout(rebuildTimer);
    rebuildTimer = window.setTimeout(() => {
        if (!busy && isPanelOpen()) {
            rebuildIndex({ silent: true }).catch(() => {});
        }
    }, 600);
});

document.addEventListener("project-changed", () => {
    closeAgentWorkspace().catch(error => addSystemNote(`Agent 專案授權關閉失敗：${error.message}`));
    index = null;
    vectorIndex = null;
    indexStale = true;
    indexedFileCount = 0;
    conversation = [];
    refreshScope();
    refreshIndexAvailability();
    setIndexStatus("已開啟新專案，請將必要檔案加入工作桌。");
});

// 面板一打開就同步範圍，並在尚未建立索引時自動索引工作桌。
if (aiPanel) {
    new MutationObserver(() => {
        if (!isPanelOpen()) return;
        refreshScope();
        if ((!index || indexStale) && !building) {
            rebuildIndex({ silent: true }).catch(() => {});
        }
    }).observe(aiPanel, { attributes: true, attributeFilter: ["class"] });
}

const initialSettings = loadAiSettings();
applySettingsToForm(initialSettings);
setSettingsOpen(false);
refreshScope();
refreshIndexAvailability();
