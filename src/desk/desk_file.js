import { hasEditorModel, openFile, saveFile } from "../editor/editor.js";
import {
    checkAutoImport,
    checkDeskPolicy,
    getDeskPolicy
} from "./desk_filter.js";
import { showFileNotice } from "../directory/file_explorer.js";

const deskView = document.getElementById("deskView");
const STORAGE_KEY = "reverse-agent-desk-references";

let deskMode = false;
let deskProjectName = null;

// 工作桌只記錄使用者以 Shift+左鍵加入，或 AI 依自動導入規則產生的檔案。
// 顯示前仍會重新套用篩選政策，確保黑名單和語法限制有效。
const deskReferences = new Map();

function normalizePath(path) {
    return String(path ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function basename(path) {
    return normalizePath(path).split("/").pop() || normalizePath(path);
}

/** 從 localStorage 還原工作桌清單；handle 需等專案重新開啟後再接回。 */
function loadSavedDesk() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        // 相容舊版只存陣列的格式。
        const entries = Array.isArray(saved) ? saved : saved?.entries;
        if (!Array.isArray(saved) && saved?.projectName) deskProjectName = saved.projectName;
        if (!Array.isArray(entries)) return;
        for (const entry of entries) {
            const path = normalizePath(entry?.path);
            if (!path) continue;
            const item = { name: entry.name || basename(path) };
            if (typeof entry.content === "string") item.content = entry.content;
            deskReferences.set(path, item);
        }
    } catch {
        // 損壞的快取不影響目前工作桌。
    }
}

/** 保存工作桌清單；內容型檔案（尚無本機 handle）會一併保存內容快照。 */
function persistDesk() {
    try {
        const entries = [...deskReferences.entries()].map(([path, item]) => {
            const entry = { path, name: item?.name ?? basename(path) };
            if (item?.content != null) entry.content = String(item.content).slice(0, 200_000);
            return entry;
        });
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
            projectName: deskProjectName,
            entries
        }));
    } catch {
        // 行動瀏覽器或私密模式可能無法寫入；工作桌仍可在目前工作階段使用。
    }
}

export function isDeskMode() {
    return deskMode;
}

export function clearDeskReferences() {
    const hadReferences = deskReferences.size > 0;
    deskReferences.clear();
    persistDesk();
    if (hadReferences) notifyDeskChanged({ action: "clear" });
}

/** 通知 AI 工作區等監聽者：工作桌範圍已改變。 */
function notifyDeskChanged(detail) {
    document.dispatchEvent(new CustomEvent("desk-references-changed", { detail }));
}

/** 回傳目前工作桌的檔案參考（尚未套用最新篩選政策）。 */
export function getDeskReferences() {
    return [...deskReferences.entries()].map(([path, item]) => ({ path, item }));
}

export function hasDeskReference(path) {
    return deskReferences.has(normalizePath(path));
}

export function removeDeskReference(path) {
    const normalized = normalizePath(path);
    if (!deskReferences.delete(normalized)) return false;
    persistDesk();
    renderDesk();
    notifyDeskChanged({ action: "remove", path: normalized });
    return true;
}

function updateDeskButton(button) {
    const path = button.dataset.deskPath;
    const added = hasDeskReference(path);
    button.textContent = added ? "移除" : "加入";
    button.disabled = !added && !checkDeskPolicy(path);
    button.title = button.disabled ? "不符合工作桌篩選規則" : `${added ? "移除" : "加入"}工作桌：${path}`;
    button.setAttribute("aria-label", button.title);
}

export function createDeskButton(path, item) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "desk-toggle";
    button.dataset.deskPath = path;
    updateDeskButton(button);
    button.addEventListener("click", event => {
        event.stopPropagation();
        if (hasDeskReference(path)) removeDeskReference(path);
        else addDeskReference(path, item);
    });
    return button;
}

document.addEventListener("desk-references-changed", () => {
    document.querySelectorAll(".desk-toggle").forEach(updateDeskButton);
});

/** 依路徑讀取工作桌檔案內容；內容可能來自記憶體或 File System Access handle。 */
export async function readDeskReference(path) {
    const item = deskReferences.get(normalizePath(path));
    if (!item) return null;

    if (item.content != null) return String(item.content);
    if (!item.handle?.getFile) return null;

    const file = await item.handle.getFile();
    return file.text();
}

/** Switch between the regular explorer and the filtered work desk. */
export function setWorkspaceMode(mode) {
    const fileTree = document.getElementById("fileTree");
    deskMode = mode === "desk";
    fileTree?.classList.toggle("hidden", deskMode);
    deskView?.classList.toggle("hidden", !deskMode);

    if (deskMode) renderDesk();
    notifyDeskChanged({ action: "mode", mode: deskMode ? "desk" : "explorer" });
}

/**
 * Add a file to the work desk only when the active policy allows it.
 * auto=true 代表 AI 產生的檔案：必須再通過「全工作桌自動導入」規則。
 * @returns {boolean} 是否已加入工作桌。
 */
export function addDeskReference(path, item, { auto = false, silent = false } = {}) {
    const normalized = normalizePath(path);

    if (!checkDeskPolicy(normalized)) {
        if (!silent) showFileNotice(`「${normalized}」篩選未通過，已開啟編輯器但未加入工作桌。`);
        return false;
    }

    if (auto && !checkAutoImport(normalized)) {
        if (!silent) showFileNotice(`「${normalized}」不符合自動導入規則，未加入工作桌。`);
        return false;
    }

    deskReferences.set(normalized, {
        ...item,
        name: item?.name ?? basename(normalized),
        path: normalized
    });
    persistDesk();

    if (!silent) {
        showFileNotice(auto
            ? `AI 已自動導入「${basename(normalized)}」到工作桌。`
            : `「${basename(normalized)}」已加入工作桌。`);
    }

    renderDesk();
    notifyDeskChanged({ action: auto ? "auto-import" : "add", path: normalized });
    return true;
}

/** AI 產生的檔案：只有在全工作桌自動導入規則允許時才加入。 */
export function addGeneratedDeskReference(path, item, options = {}) {
    return addDeskReference(path, item, { ...options, auto: true });
}

/**
 * 專案載入或檔案樹更新後，把工作桌中同路徑項目接回真實 File System handle。
 * 這樣重新整理頁面後仍可讀取與儲存工作桌檔案；切換到不同專案時會清空舊參考。
 */
export function syncDeskWithProjectFiles(files = [], projectName = null) {
    if (projectName && deskProjectName && projectName !== deskProjectName) {
        const hadReferences = deskReferences.size > 0;
        deskReferences.clear();
        deskProjectName = projectName;
        persistDesk();
        if (deskMode) renderDesk();
        if (hadReferences) notifyDeskChanged({ action: "clear", reason: "project-changed" });
        return;
    }

    if (projectName) deskProjectName = projectName;

    const byPath = new Map(
        files.map(file => [normalizePath(file.path), file.item])
    );
    let changed = false;

    // 專案檔案樹是權威來源：已不存在的參考直接移除，避免工作桌殘留幽靈檔案。
    for (const path of [...deskReferences.keys()]) {
        if (!byPath.has(path)) {
            deskReferences.delete(path);
            changed = true;
        }
    }

    for (const [path, item] of deskReferences) {
        const projectItem = byPath.get(path);
        if (!projectItem) continue;

        // 一律以磁碟上的檔案為準；舊的內容快照只作為尚未連結時的暫存。
        deskReferences.set(path, {
            ...projectItem,
            name: projectItem.name ?? item?.name ?? basename(path),
            path
        });
        changed = true;
    }

    if (!changed) {
        persistDesk();
        return;
    }

    persistDesk();
    if (deskMode) renderDesk();
    notifyDeskChanged({ action: "hydrate" });
}

/**
 * 儲存工作桌：保存清單，並把所有已在編輯器開啟的工作桌檔案寫回磁碟。
 * 未連結本機磁碟的參考會保留在清單中，待重新開啟專案後再接回。
 */
export async function saveAllDeskFiles() {
    let savedFiles = 0;

    for (const [path, item] of deskReferences) {
        if (!item?.handle) continue;
        if (!hasEditorModel({ ...item, path })) continue;
        if (await saveFile({ ...item, path })) savedFiles += 1;
    }

    persistDesk();

    const linked = [...deskReferences.values()].filter(item => item?.handle).length;
    const total = deskReferences.size;
    showFileNotice(
        savedFiles
            ? `工作桌已儲存：${savedFiles} 個開啟中的檔案已寫回磁碟（共 ${total} 個參考，${linked} 個已連結）。`
            : `工作桌清單已儲存（${total} 個參考，${linked} 個已連結本機檔案）。`
    );
    notifyDeskChanged({ action: "save" });
    return savedFiles;
}

/** Render selected references after applying the latest filter policy. */
export function renderDesk() {
    const list = document.getElementById("deskFiles");
    const count = document.getElementById("deskFileCount");

    if (!list || !count) return;

    const references = [...deskReferences.entries()]
        .filter(([path]) => checkDeskPolicy(path));

    list.replaceChildren();
    count.textContent = `Agent 可修改：${references.length} 個檔案`;

    if (!references.length) {
        const empty = document.createElement("p");
        empty.className = "empty-project";
        empty.textContent = deskReferences.size
            ? "已加入的檔案目前都被篩選規則排除。"
            : "尚未加入檔案。請在檔案櫃使用「加入」或 Shift+左鍵。";
        list.appendChild(empty);
        return;
    }

    for (const [path, item] of references) {
        list.appendChild(createDeskEntry(path, item));
    }
}

/** Create a work desk row with a filename, optional reference details and actions. */
function createDeskEntry(path, item) {
    const policy = getDeskPolicy();
    const entry = document.createElement("div");
    entry.className = "desk-file-entry";

    const openButton = document.createElement("button");
    openButton.className = "desk-file";
    openButton.type = "button";
    openButton.title = `左鍵：在編輯器開啟\nShift+左鍵：從工作桌移除\n${path}`;

    const label = document.createElement("span");
    label.textContent = path.split("/").pop();
    openButton.appendChild(label);

    // 一般左鍵開檔；Shift+左鍵則從工作桌移出，不觸發編輯器載入。
    openButton.addEventListener("click", async event => {
        if (event.shiftKey) {
            event.preventDefault();
            removeDeskReference(path);
            showFileNotice(`「${path.split("/").pop()}」已從工作桌移除。`);
            return;
        }

        if (!item.handle && item.content == null) {
            showFileNotice(`「${path.split("/").pop()}」尚未連結本機檔案，請重新開啟專案後再試。`);
            return;
        }

        const content = await openFile({ ...item, path });

        if (content != null && policy.output.full) {
            let preview = entry.querySelector("pre");
            if (!preview) {
                preview = document.createElement("pre");
                preview.className = "desk-file-content";
                entry.appendChild(preview);
            }
            preview.textContent = content;
        }
    });

    const actions = document.createElement("div");
    actions.className = "desk-entry-actions";
    actions.append(openButton, createDeskButton(path, item));
    entry.appendChild(actions);

    const flags = [];
    if (checkAutoImport(path)) flags.push("自動導入");
    else if (checkDeskPolicy(path)) flags.push("手動加入");
    if (!item.handle) flags.push("未連結磁碟");

    if (policy.output.reference || policy.output.metadata || flags.length) {
        const details = document.createElement("small");
        details.className = "desk-file-reference";
        details.textContent = [
            policy.output.reference ? `引用：${path}` : "",
            policy.output.metadata ? `語法：.${path.split(".").pop()}` : "",
            flags.join(" · ")
        ].filter(Boolean).join(" · ");
        entry.appendChild(details);
    }

    return entry;
}

// 儲存篩選規則後，重新計算工作桌上每個參考檔案的可見狀態。
document.addEventListener("desk-policy-changed", () => {
    if (deskMode) renderDesk();
    notifyDeskChanged({ action: "policy" });
});

document.getElementById("saveDesk")?.addEventListener("click", () => {
    saveAllDeskFiles().catch(error => {
        showFileNotice(`儲存工作桌失敗：${error.message}`);
    });
});

// 頁面載入時先還原上次的工作桌清單；開啟專案後再由 syncDeskWithProjectFiles 接回 handle。
loadSavedDesk();
renderDesk();
