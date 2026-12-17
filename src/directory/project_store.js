// 記住上次開啟的專案資料夾。
// File System Access handle 可存進 IndexedDB；權限仍需使用者手勢重新確認。

const DB_NAME = "reverse-agent-projects";
const DB_VERSION = 1;
const STORE_NAME = "handles";
const LAST_PROJECT_KEY = "last-project";

function openDatabase() {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === "undefined") {
            reject(new Error("此瀏覽器不支援 IndexedDB"));
            return;
        }

        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME);
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("無法開啟專案資料庫"));
    });
}

function runTransaction(mode, action) {
    return openDatabase().then(db => new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        const store = transaction.objectStore(STORE_NAME);
        let result;

        try {
            result = action(store);
        } catch (error) {
            db.close();
            reject(error);
            return;
        }

        transaction.oncomplete = () => {
            db.close();
            resolve(result?.result ?? result);
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error ?? new Error("專案資料庫操作失敗"));
        };
        transaction.onabort = () => {
            db.close();
            reject(transaction.error ?? new Error("專案資料庫操作中止"));
        };
    }));
}

/** 儲存最近一次開啟的專案 handle 與名稱。 */
export async function saveLastProject(handle, name = handle?.name ?? "") {
    if (!handle) return;

    try {
        await runTransaction("readwrite", store => store.put({
            handle,
            name,
            savedAt: Date.now()
        }, LAST_PROJECT_KEY));
    } catch {
        // 私密模式或瀏覽器限制時單純略過，不影響本次專案使用。
    }
}

/** 讀取上次開啟的專案紀錄；沒有紀錄時回傳 null。 */
export async function loadLastProject() {
    try {
        const record = await runTransaction("readonly", store => store.get(LAST_PROJECT_KEY));
        return record?.handle ? record : null;
    } catch {
        return null;
    }
}

/** 清除記住的專案（例如使用者取消接續）。 */
export async function clearLastProject() {
    try {
        await runTransaction("readwrite", store => store.delete(LAST_PROJECT_KEY));
    } catch {
        // 清除失敗不影響目前工作階段。
    }
}

/** 查詢 handle 目前權限：granted、prompt 或 denied。 */
export async function queryHandlePermission(handle, mode = "readwrite") {
    if (!handle?.queryPermission) return "granted";

    try {
        return await handle.queryPermission({ mode });
    } catch {
        return "prompt";
    }
}

/** 在使用者手勢中要求權限；成功回傳 granted。 */
export async function requestHandlePermission(handle, mode = "readwrite") {
    if (!handle?.requestPermission) return "granted";

    try {
        return await handle.requestPermission({ mode });
    } catch {
        return "denied";
    }
}
