// 工作站範圍收集：唯一來源是「工作桌」與工作站狀態。
// 刻意不讀取 load_project 的檔案樹，確保 RAG 不會擴大為整個專案。

import { checkDeskPolicy, getDeskPolicy } from "../desk/desk_filter.js";
import {
    getDeskReferences,
    isDeskMode,
    readDeskReference
} from "../desk/desk_file.js";
import { getCurrentFile } from "../editor/editor.js";
import { getProjectInfo } from "../directory/load_project.js";
import { getLspClient } from "../main.js";

const MAX_FILE_CHARS = 200_000;
const MAX_TOTAL_CHARS = 600_000;

/** 取得工作桌上仍符合篩選政策、可被 AI 參考的檔案。 */
export function getScopedDeskReferences() {
    return getDeskReferences().filter(reference => checkDeskPolicy(reference.path));
}

export function collectWorkspaceSnapshot() {
    const references = getScopedDeskReferences();
    const currentFile = getCurrentFile();
    let lspConnected = false;

    try {
        lspConnected = Boolean(getLspClient()?.isOpen?.());
    } catch {
        lspConnected = false;
    }

    return {
        projectName: getProjectInfo().name,
        mode: isDeskMode() ? "工作桌模式" : "檔案櫃模式",
        activeFile: currentFile?.path ?? currentFile?.name ?? null,
        references: references.map(({ path }) => path),
        lspConnected,
        policy: getDeskPolicy()
    };
}

/** 工作站訊息文字；每次提問即時產生，不進入索引也能回答狀態問題。 */
export function formatWorkspaceText(snapshot = collectWorkspaceSnapshot()) {
    const lines = [
        `專案：${snapshot.projectName ?? "尚未開啟"}`,
        `工作區模式：${snapshot.mode}`,
        `目前編輯檔案：${snapshot.activeFile ?? "無"}`,
        `工作桌參考檔案：${snapshot.references.length} 個`,
        `Elixir LSP：${snapshot.lspConnected ? "已連線" : "未連線"}`
    ];

    if (snapshot.references.length) {
        lines.push("工作桌檔案清單：");
        for (const path of snapshot.references) lines.push(`- ${path}`);
    }

    return lines.join("\n");
}

/**
 * 讀取工作桌檔案內容並建立文件集。只處理呼叫端已確認的檔案；
 * 超過上限的檔案會截斷並記錄，避免把大量內容塞進模型。
 */
export async function collectDeskDocuments() {
    const snapshot = collectWorkspaceSnapshot();
    const documents = [];
    const notes = [];
    let totalChars = 0;

    for (const reference of getScopedDeskReferences()) {
        if (totalChars >= MAX_TOTAL_CHARS) {
            notes.push(`已達內容上限，略過 ${reference.path}`);
            continue;
        }

        try {
            const content = await readDeskReference(reference.path);
            if (content == null) {
                notes.push(`無法讀取 ${reference.path}`);
                continue;
            }

            const remaining = Math.min(MAX_FILE_CHARS, MAX_TOTAL_CHARS - totalChars);
            const text = content.length > remaining ? content.slice(0, remaining) : content;
            if (text.length < content.length) notes.push(`${reference.path} 已截斷`);
            if (!text.trim()) continue;

            totalChars += text.length;
            documents.push({
                id: `desk:${reference.path}`,
                path: reference.path,
                title: reference.path.split("/").pop(),
                kind: "desk",
                text
            });
        } catch (error) {
            notes.push(`讀取 ${reference.path} 失敗：${error.message}`);
        }
    }

    return { documents, snapshot, notes, totalChars };
}
