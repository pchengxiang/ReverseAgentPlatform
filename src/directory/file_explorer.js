import { openFile } from "../editor/editor.js";
import { setProjectFiles } from "../desk/desk_filter.js";
import {
    addDeskReference,
    createDeskButton,
    isDeskMode,
    renderDesk,
    syncDeskWithProjectFiles
} from "../desk/desk_file.js";
import { deleteProjectFile } from "./load_project.js";

const fileTree = document.getElementById("fileTree");

let projectTree = null;
let fileNoticeTimer = null;

/** Show a short, accessible status message beside the file explorer. */
export function showFileNotice(message) {
    const notice = document.getElementById("fileNotice");
    if (!notice) return;

    notice.textContent = message;
    notice.classList.remove("hidden");

    window.clearTimeout(fileNoticeTimer);
    fileNoticeTimer = window.setTimeout(() => {
        notice.classList.add("hidden");
    }, 5000);
}

/**
 * 顯示專案檔案樹，並更新篩選器可用的相對路徑清單。
 * 工作桌清單會依專案名稱保留或清除，並在檔案樹更新後接回本機 handle。
 */
export function renderFileExplorer(directory = null, _options = {}) {
    if (directory) {
        projectTree = directory;
    } else {
        directory = projectTree;
    }

    if (!directory) return;

    const files = [];
    for (const child of directory.children ?? []) {
        collectFiles(child, "", files);
    }

    setProjectFiles(files);
    syncDeskWithProjectFiles(files, directory.name);
    fileTree.replaceChildren(createDirectoryElement(directory, "", true));

    if (isDeskMode()) renderDesk();
}

/** Recursively collect files, keeping paths relative to the selected project. */
function collectFiles(item, parentPath, files) {
    const path = parentPath ? `${parentPath}/${item.name}` : item.name;

    if (item.type === "file") {
        files.push({ path, item });
        return;
    }

    for (const child of item.children ?? []) {
        collectFiles(child, path, files);
    }
}

document.addEventListener("editor-notice", (event) => {
    if (event.detail?.message) {
        showFileNotice(event.detail.message);
    }
});

/** Build one explorer row or recursively build a folder and its children. */
function createDirectoryElement(item, parentPath, isProjectRoot = false) {
    const container = document.createElement("div");
    container.className = "tree-item";

    const row = document.createElement("div");
    row.className = "tree-row";

    const icon = document.createElement("span");
    const name = document.createElement("span");
    name.textContent = item.name;

    if (item.type === "directory") {
        icon.textContent = "📁";
        row.append(icon, name);

        const childrenContainer = document.createElement("div");
        childrenContainer.className = "tree-children";
        childrenContainer.hidden = true;

        row.addEventListener("click", event => {
            event.preventDefault();
            childrenContainer.hidden = !childrenContainer.hidden;
            icon.textContent = childrenContainer.hidden ? "📁" : "📂";
        });

        // 專案根目錄只作為樹狀標題，不加入相對路徑。
        const folderPath = isProjectRoot
            ? parentPath
            : parentPath
                ? `${parentPath}/${item.name}`
                : item.name;

        for (const child of item.children ?? []) {
            childrenContainer.appendChild(
                createDirectoryElement(child, folderPath)
            );
        }

        container.append(row, childrenContainer);
        return container;
    }

    if (item.type === "file") {
        icon.textContent = getFileIcon(item.name);
        row.append(icon, name);

        const path = parentPath
            ? `${parentPath}/${item.name}`
            : item.name;

        row.appendChild(createDeskButton(path, { ...item, path }));

        row.title = eventTitle(path);
        row.addEventListener("click",async event => {
            event.preventDefault();

              if (event.ctrlKey) {
                    const confirmed = confirm(`確定刪除「${item.name}」嗎？`);

                    if (!confirmed) return;

                    await deleteProjectFile({ ...item, path });

                    renderFileExplorer();
                    return;
                }

            // Shift+左鍵會同時開啟編輯器並加入工作桌。
            if (event.shiftKey) addDeskReference(path, item);
            openFile({ ...item, path });
        });

        container.appendChild(row);
    }

    return container;
}

function eventTitle(path) {
    return `左鍵：在編輯器開啟\nShift+左鍵：開啟並加入工作桌\n${path}`;
}

/** Return a familiar icon based on the file extension. */
function getFileIcon(filename) {
    const extension = filename.split(".").pop().toLowerCase();
    const icons = {
        ex: "💧", exs: "💧", js: "🟨", json: "📋", html: "🌐",
        css: "🎨", md: "📝", txt: "📄", gitignore: "🔧", env: "🔒",
        lock: "🔐", toml: "⚙️", yaml: "⚙️", yml: "⚙️", sql: "🗄️",
        png: "🖼️", jpg: "🖼️", jpeg: "🖼️", svg: "🖼️", pdf: "📕"
    };

    return icons[extension] || "📄";
}
