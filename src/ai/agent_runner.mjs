import { buildUserPrompt } from "./rag_prompt.mjs";

export const AGENT_SYSTEM_PROMPT = [
    "你是編碼平台的開發 Agent。",
    "使用 list_project_files 和 read_project_file 讀取專案。工作桌清單由使用者授權，不能自行變更。",
    "write_project_file 只能修改工作桌內既有檔案。需要修改桌外檔案或新增檔案時，回報路徑與理由，等待使用者明確授權。",
    "所有檔案操作以工具回傳的實際結果為準。無權限時不得繞過限制。"
].join("\n");

const string = description => ({ type: "STRING", description });
const tool = (name, description, properties = {}, required = []) => ({
    name, description, parameters: { type: "OBJECT", properties, ...(required.length ? { required } : {}) }
});
export const AGENT_FUNCTION_DECLARATIONS = [
    tool("list_project_files", "列出專案內可讀取的檔案。"),
    tool("read_project_file", "讀取專案內檔案。", { path: string("專案相對路徑") }, ["path"]),
    tool("list_desk_files", "列出使用者授權可修改的檔案。"),
    tool("write_project_file", "修改工作桌內既有檔案。未授權時回報路徑與理由。", {
        path: string("專案相對路徑"), content: string("完整新內容"), reason: string("修改理由")
    }, ["path", "content", "reason"])
];

function buildInitialContents(history, userPromptText) {
    const contents = [];

    for (const message of history) {
        const text = String(message?.content ?? "");
        if (!text) continue;
        const role = message.role === "assistant" ? "model" : "user";
        const last = contents.at(-1);
        if (last?.role === role) {
            last.parts[0].text += `\n\n${text}`;
        } else {
            contents.push({ role, parts: [{ text }] });
        }
    }

    const last = contents.at(-1);
    if (last?.role === "user") {
        last.parts[0].text += `\n\n${userPromptText}`;
    } else {
        contents.push({ role: "user", parts: [{ text: userPromptText }] });
    }

    return contents;
}

/**
 * 執行 Antigravity Agent 多輪 Function Calling 迴圈。
 * @returns {Promise<{ answer: string, steps: number, toolLogs: Array<object> }>}
 */
export async function runAgentLoop({
    settings,
    userTask,
    history = [],
    workspaceText = "",
    hits = [],
    toolExecutors = {},
    callModel,
    maxSteps = 8,
    onEvent,
    signal
}) {
    if (typeof callModel !== "function") {
        throw new TypeError("callModel 必須是函式");
    }

    const promptText = buildUserPrompt(userTask, { workspaceText, hits });
    const contents = buildInitialContents(history, promptText);
    const tools = [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }];
    const toolLogs = [];

    for (let step = 1; step <= maxSteps; step += 1) {
        const turn = await callModel({
            settings,
            systemInstruction: AGENT_SYSTEM_PROMPT,
            contents,
            tools,
            signal
        });

        const modelContent = turn?.content ?? {
            role: "model",
            parts: turn?.text ? [{ text: turn.text }] : []
        };
        contents.push(modelContent);

        const calls = Array.isArray(turn?.functionCalls) ? turn.functionCalls : [];
        if (!calls.length) {
            return {
                answer: String(turn?.text ?? "").trim(),
                steps: step,
                toolLogs
            };
        }

        const responseParts = [];
        for (const call of calls) {
            onEvent?.({ type: "tool_start", name: call.name, args: call.args ?? {} });

            let result;
            const executor = toolExecutors[call.name];
            if (typeof executor !== "function") {
                result = { ok: false, error: `未知工具：${call.name}` };
            } else {
                try {
                    result = await executor(call.args ?? {});
                } catch (error) {
                    result = { ok: false, error: error?.message ?? String(error) };
                }
            }

            const ok = result?.ok !== false && !result?.error;
            const logEntry = { name: call.name, args: call.args ?? {}, result, ok };
            toolLogs.push(logEntry);
            onEvent?.({ type: "tool_end", ...logEntry });

            responseParts.push({
                functionResponse: {
                    ...(call.id ? { id: call.id } : {}),
                    name: call.name,
                    response: { result }
                }
            });
        }

        contents.push({ role: "user", parts: responseParts });
    }

    return {
        answer: `已完成 ${toolLogs.length} 次工具操作（已達單次步數上限 ${maxSteps}）。請確認目前編輯器與檔案結果。`,
        steps: maxSteps,
        toolLogs
    };
}
