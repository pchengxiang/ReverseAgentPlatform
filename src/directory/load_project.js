import { renderFileExplorer, showFileNotice } from "./file_explorer.js";
import { openFile } from "../editor/editor.js";
import {
    loadLastProject,
    queryHandlePermission,
    requestHandlePermission,
    saveLastProject
} from "./project_store.js";

var openProjectButton = document.querySelector("#openProject")
let directoryHandle = null;
let projectStructure = null;

const projectResume = document.getElementById("projectResume");
const projectResumeName = document.getElementById("projectResumeName");
const restoreProjectButton = document.getElementById("restoreProject");

/** 目前專案的摘要資訊，供工作站訊息使用（不含檔案內容）。 */
export function getProjectInfo() {
    return directoryHandle
        ? { name: projectStructure?.name ?? directoryHandle.name }
        : { name: null };
}

/** 載入指定專案 handle：掃描檔案樹、渲染，並記住它供下次自動接續。 */
async function activateProject(handle, { remember = true } = {}) {
    try {
        directoryHandle = handle;
        projectStructure = await scanDirectory(handle);

        renderFileExplorer(projectStructure);

        if (remember) await saveLastProject(handle, projectStructure.name ?? handle.name);
        hideProjectResume();

        console.log("已開啟專案：", projectStructure.name);
        document.dispatchEvent(new CustomEvent("project-changed", {
            detail: getProjectInfo()
        }));
        return true;
    } catch (error) {
        directoryHandle = null;
        projectStructure = null;
        console.error("專案讀取失敗：", error);
        showFileNotice(`專案讀取失敗：${error.message}`);
        return false;
    }
}

/** 顯示「上次開啟的專案」接續按鈕；權限需要使用者點擊才能重新取得。 */
function showProjectResume(record) {
    if (!projectResume || !projectResumeName) return;
    projectResumeName.textContent = `上次專案：${record.name || record.handle?.name || "未命名專案"}`;
    projectResume.classList.remove("hidden");
    if (restoreProjectButton) restoreProjectButton.disabled = false;
}

function hideProjectResume() {
    projectResume?.classList.add("hidden");
}

/**
 * 嘗試接回上次開啟的專案。
 * 已授權時直接載入；需要權限時顯示一鍵接續按鈕，由使用者手勢重新授權。
 */
export async function restoreLastProject({ interactive = false } = {}) {
    const record = await loadLastProject();
    if (!record?.handle) {
        hideProjectResume();
        return false;
    }

    const permission = interactive
        ? await requestHandlePermission(record.handle)
        : await queryHandlePermission(record.handle);

    if (permission === "granted") {
        const restored = await activateProject(record.handle, { remember: true });
        if (restored && interactive) {
            showFileNotice(`已接續上次專案「${record.name ?? record.handle.name}」。`);
        }
        if (!restored) hideProjectResume();
        return restored;
    }

    if (permission === "denied") {
        showFileNotice("瀏覽器已拒絕上次專案的資料夾權限，請按「開啟專案」重新選擇。");
        hideProjectResume();
        return false;
    }

    showProjectResume(record);
    return false;
}

// 選擇專案
openProjectButton.addEventListener("click", async () => {
    try {
        const handle = await window.showDirectoryPicker({
            mode: "readwrite"
        });

        console.log("已選擇專案：", handle.name);
        await activateProject(handle);
    } catch (error) {
        if (error.name === "AbortError") {
            console.log("使用者取消選擇");
            return;
        }

        console.error("專案讀取失敗：", error);
    }
});

restoreProjectButton?.addEventListener("click", async () => {
    restoreProjectButton.disabled = true;
    const restored = await restoreLastProject({ interactive: true });
    if (!restored) restoreProjectButton.disabled = false;
});

// 頁面啟動時嘗試自動接回上次專案；沒有既有權限時只顯示接續按鈕。
restoreLastProject().catch(error => {
    console.warn("接回上次專案失敗：", error);
});


// 遞迴掃描資料夾
// async function scanDirectory(directoryHandle) {

//     const directory = {
//         name: directoryHandle.name,
//         type: "directory",
//         children: []
//     };

//     for await (const entry of directoryHandle.values()) {

//         if (entry.kind === "directory") {

//             // 遇到資料夾，繼續遞迴
//             const childDirectory = await scanDirectory(entry);

//             directory.children.push(childDirectory);

//         } else {

//             // 遇到檔案
//             directory.children.push({
//                 name: entry.name,
//                 type: "file",
//                 handle: entry
//             });

//         }
//     }

//     return directory;
// }



async function scanDirectory(directoryHandle) {
    const directory = {
        name: directoryHandle.name,
        type: "directory",
        children: [],
        handle: directoryHandle,
    };

    for await (const entry of directoryHandle.values()) {
        console.log(
            "掃描項目：",
            entry.name,
            "類型：",
            entry.kind
        );

        if (entry.kind === "directory") {
            const childDirectory = await scanDirectory(entry);
            directory.children.push(childDirectory);

        } else if (entry.kind === "file") {
            directory.children.push({
                name: entry.name,
                type: "file",
                handle: entry,
                parentHandle: directoryHandle
            });
        }
    }

    console.log(
        `資料夾 ${directoryHandle.name}，項目數：`,
        directory.children.length
    );

    return directory;
}

//工作:確認目前有開啟專案。 在專案根目錄建立實際檔案。 把新檔案加入 projectStructure。 重新渲染檔案樹。
export function hasOpenProject() {
    return Boolean(directoryHandle);
}

/** 攤平目前專案的所有檔案，供 AI 唯讀掃描與工作桌接回使用。 */
export function getProjectFiles() {
    if (!projectStructure) return [];
    const files = [];
    const walk = (directory, parentPath) => {
        for (const child of directory.children ?? []) {
            const path = parentPath ? `${parentPath}/${child.name}` : child.name;
            if (child.type === "file") {
                files.push({ path, item: child });
            } else {
                walk(child, path);
            }
        }
    };
    walk(projectStructure, "");
    return files;
}

/** 只在目前專案檔案樹中尋找檔案，不做任何寫入。 */
export function findProjectFile(relativePath) {
    const normalized = String(relativePath ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .trim();
    return getProjectFiles().find(file => file.path === normalized) ?? null;
}

export function projectFileExists(relativePath) {
    return Boolean(findProjectFile(relativePath));
}

/** 讀取專案中任一檔案（AI 唯讀掃描用）。 */
export async function readProjectFile(relativePath) {
    const file = findProjectFile(relativePath);
    if (!file) return null;

    if (file.item.content != null) return String(file.item.content);
    if (!file.item.handle?.getFile) return null;

    const handle = await file.item.handle.getFile();
    return handle.text();
}

/** 在已開啟的專案中建立或覆寫檔案（支援子目錄如 lib/foo.ex），並更新檔案樹。 */
export async function writeProjectFile(relativePath, content) {
    if (!directoryHandle || !projectStructure) {
        throw new Error("尚未開啟專案資料夾，請先點選左側「開啟專案」。");
    }

    const normalized = String(relativePath ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .trim();
    const parts = normalized.split("/").filter(Boolean);
    if (!parts.length || parts.some(part => part === "." || part === "..")) {
        throw new Error(`無效的檔案路徑：${relativePath}`);
    }

    const filename = parts.pop();
    let currentHandle = directoryHandle;
    let currentNode = projectStructure;

    for (const dirName of parts) {
        currentHandle = await currentHandle.getDirectoryHandle(dirName, { create: true });
        let childDir = currentNode.children.find(
            child => child.type === "directory" && child.name === dirName
        );
        if (!childDir) {
            childDir = {
                name: dirName,
                type: "directory",
                children: [],
                handle: currentHandle
            };
            currentNode.children.push(childDir);
        }
        currentNode = childDir;
    }

    const fileHandle = await currentHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(String(content ?? ""));
    await writable.close();

    let fileNode = currentNode.children.find(
        child => child.type === "file" && child.name === filename
    );
    if (fileNode) {
        fileNode.handle = fileHandle;
        fileNode.parentHandle = currentHandle;
    } else {
        fileNode = {
            name: filename,
            type: "file",
            handle: fileHandle,
            parentHandle: currentHandle
        };
        currentNode.children.push(fileNode);
    }

    renderFileExplorer(projectStructure, { preserveDesk: true });
    return { ...fileNode, path: normalized };
}

export async function createProjectFile(filename) {
    if (!directoryHandle) {
        throw new Error("尚未開啟專案資料夾，請先點選左側「開啟專案」。");
    }

    const normalized = String(filename ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .trim();
    if (!normalized) throw new Error("請輸入檔案名稱。");

    // 與 AI 寫檔共用同一條路徑處理，支援 lib/foo.ex 這類子目錄。
    return writeProjectFile(normalized, "");
}


export async function promptCreateProjectFile() {
    if (!hasOpenProject()) {
        alert("請先開啟專案資料夾，再新增專案檔案。");
        return;
    }

    const filename = prompt("請輸入檔案名稱（可含子目錄，例如 lib/hello.ex）：");

    if (!filename || !filename.trim()) return;

    try {
        const created = await createProjectFile(filename);
        if (!created) return;

        await openFile({ ...created, content: "" });
        document.dispatchEvent(new CustomEvent("project-file-created", {
            detail: { path: created.path }
        }));
    } catch (error) {
        console.error("新增檔案失敗：", error);
        alert(`新增檔案失敗：${error.message}`);
    }
}

function findParentDirectory(directory, targetPath, parentPath = "") {
    for (const child of directory.children) {
        const path = parentPath
            ? `${parentPath}/${child.name}`
            : child.name;

        if (path === targetPath) {
            return directory;
        }

        if (child.type === "directory") {
            const result = findParentDirectory(
                child,
                targetPath,
                path
            );

            if (result) return result;
        }
    }

    return null;
}

export async function deleteProjectFile(item) {
    const parent = findParentDirectory(projectStructure, item.path);
    const parentHandle = item.parentHandle ?? parent?.handle;

    if (!parentHandle) {
        throw new Error(`找不到「${item.name}」的父目錄 handle`);
    }

    await parentHandle.removeEntry(item.name);

    if (parent) {
        parent.children = parent.children.filter(
            child => child.name !== item.name
        );
    }

    renderFileExplorer(projectStructure);
}