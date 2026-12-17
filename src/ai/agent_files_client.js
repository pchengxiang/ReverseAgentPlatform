// Control-plane calls are made only by explicit workspace/desk UI actions.
// Agent tools receive access solely to agentFileTool, which cannot grant permissions.
let csrf = null;
let activeProject = null;
let pending = Promise.resolve();

function enqueue(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
}

async function request(route, body) {
    if (!csrf) {
        const response = await fetch("/api/agent/session", { credentials: "same-origin" });
        if (!response.ok) throw new Error("無法建立 Agent 工作階段。");
        csrf = (await response.json()).csrf;
    }
    if (!route) return;
    const response = await fetch(`/api/agent/${route}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body ?? {})
    });
    const result = await response.json().catch(() => null);
    if (!result?.ok) {
        const error = result?.error;
        throw new Error(typeof error === "string" ? error :
            error ? `${error.message} 路徑：${error.path}；理由：${error.reason}` : "Agent 權限請求失敗。");
    }
    return result;
}

export function ensureAgentWorkspace(projectName, paths) {
    return enqueue(async () => {
        if (!projectName) throw new Error("請先開啟專案。");
        if (activeProject === projectName) return;
        const root = window.prompt(`請輸入已開啟專案「${projectName}」的本機完整路徑，授權 Phoenix 存取。`);
        if (!root?.trim()) throw new Error("已取消專案授權。");
        const approved = [...new Set(paths)];
        activeProject = null;
        await request("open", { root: root.trim() });
        try {
            if (approved.length) await request("desk", { paths: approved, grant: true });
            activeProject = projectName;
        } catch (error) {
            await request("close").catch(() => {});
            throw error;
        }
    });
}

export function changeAgentDesk(path, grant) {
    return enqueue(async () => {
        if (!activeProject) return;
        try {
            await request("desk", path == null ? { clear: true } : { path, grant });
        } catch (error) {
            activeProject = null;
            await request("close").catch(() => {});
            throw error;
        }
    });
}

export function closeAgentWorkspace() {
    return enqueue(async () => {
        if (!activeProject && !csrf) return;
        activeProject = null;
        await request("close");
    });
}

export function agentFileTool(operation, params = {}) {
    return enqueue(() => {
        if (!activeProject) throw new Error("尚未授權 Agent 專案。");
        return request("tool", { ...params, operation });
    });
}
