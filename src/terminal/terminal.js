// 本機 Terminal 前端：透過 Vite 的 /terminal WebSocket 執行指令並串流輸出。
// 沒有使用 node-pty，因此這是一個「逐指令執行」的終端機；支援 cd、互動輸入與中止。

import { PhoenixTerminalSocket } from "./phoenix_terminal_socket.js";

const tabButton = document.querySelector('[data-output-tab="terminal"]');
const terminalPanel = document.getElementById("outputTabTerminal");
const statusEl = document.getElementById("terminalStatus");
const cwdEl = document.getElementById("terminalCwd");
const outputEl = document.getElementById("terminalOutput");
const form = document.getElementById("terminalForm");
const input = document.getElementById("terminalInput");
const promptEl = document.getElementById("terminalPrompt");
const clearButton = document.getElementById("terminalClear");
const stopButton = document.getElementById("terminalStop");
const reconnectButton = document.getElementById("terminalReconnect");

const MAX_OUTPUT_CHARS = 400_000;
const TRIM_TO_CHARS = 300_000;

const state = {
    ws: null,
    connected: false,
    busy: false,
    cwd: "",
    started: false,
    history: [],
    historyIndex: 0,
    retryCount: 0,
    retryTimer: null,
    manualClose: false
};

function terminalUrl() {
    if (!location.host) return null;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}/terminal`;
}

function setStatus(text, mode = "offline") {
    statusEl.textContent = text;
    statusEl.dataset.mode = mode;
}

function renderStatus() {
    if (!state.connected) {
        setStatus(state.started ? "未連線" : "待連線", "offline");
        return;
    }
    setStatus(state.busy ? "執行中…" : "已連線", state.busy ? "busy" : "online");
}

function updateCwd(cwd) {
    state.cwd = cwd || "";
    cwdEl.textContent = state.cwd || "—";
    cwdEl.title = state.cwd;
    promptEl.textContent = state.cwd ? `${state.cwd}>` : "$";
}

function nearBottom() {
    return outputEl.scrollHeight - outputEl.scrollTop - outputEl.clientHeight < 48;
}

const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

function sanitize(text) {
    return String(text ?? "")
        .replace(ANSI_OSC, "")
        .replace(ANSI_CSI, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n");
}

function trimOutput() {
    if (outputEl.textContent.length <= MAX_OUTPUT_CHARS) return;
    outputEl.textContent = outputEl.textContent.slice(-TRIM_TO_CHARS);
}

function append(text, type = "stdout") {
    const clean = sanitize(text);
    if (!clean) return;

    const stick = nearBottom();
    if (type === "stderr" || type === "error" || type === "muted" || type === "command") {
        const span = document.createElement("span");
        span.className = `terminal-line terminal-${type}`;
        span.textContent = clean;
        outputEl.appendChild(span);
    } else {
        outputEl.appendChild(document.createTextNode(clean));
    }

    trimOutput();
    if (stick) outputEl.scrollTop = outputEl.scrollHeight;
}

function setBusy(running) {
    state.busy = Boolean(running);
    stopButton.disabled = !state.busy;
    input.placeholder = state.busy
        ? "輸入互動回應後按 Enter（或按「停止」中止）"
        : "輸入指令，例如 mix compile / mix test";
    renderStatus();
}

function send(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        append("Terminal 尚未連線。請確認已使用 npm run dev 啟動，或按「重連」。\n", "error");
        return false;
    }
    state.ws.send(JSON.stringify(payload));
    return true;
}

function scheduleReconnect() {
    if (state.manualClose || !state.started) return;
    if (state.retryCount >= 5) {
        append("自動重連已停止。請確認 Vite 伺服器仍在執行，再按「重連」。\n", "error");
        return;
    }

    const delay = Math.min(1500 * (state.retryCount + 1), 6000);
    state.retryCount += 1;
    window.clearTimeout(state.retryTimer);
    state.retryTimer = window.setTimeout(() => connect(), delay);
}

function connect() {
    if (!state.started) return;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
        return;
    }

    const url = terminalUrl();
    if (!url) {
        setStatus("需要 HTTP 伺服器", "offline");
        append("無法連線：請透過 npm run dev 或 npm run preview 開啟此頁面。\n", "error");
        return;
    }

    state.manualClose = false;
    window.clearTimeout(state.retryTimer);
    setStatus("連線中…", "busy");

    let ws;
    try {
        ws = new PhoenixTerminalSocket();
    } catch (error) {
        setStatus("連線失敗", "offline");
        append(`無法建立 Terminal 連線：${error.message}\n`, "error");
        scheduleReconnect();
        return;
    }

    state.ws = ws;

    ws.addEventListener("open", () => {
        state.connected = true;
        state.retryCount = 0;
        renderStatus();
    });

    ws.addEventListener("message", event => {
        let message;
        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }

        switch (message?.type) {
            case "ready":
                state.connected = true;
                updateCwd(message.cwd);
                append(
                    `Local terminal · ${message.shell}\n工作目錄：${message.cwd}\n`
                    + "指令由 Vite 本機伺服器執行；使用 cd 可切換目錄。\n\n",
                    "muted"
                );
                renderStatus();
                break;
            case "output":
                append(message.data, message.stream === "stderr" ? "stderr" : "stdout");
                break;
            case "error":
                append(`${message.message}\n`, "error");
                break;
            case "cwd":
                updateCwd(message.cwd);
                break;
            case "clear":
                outputEl.replaceChildren();
                break;
            case "exit":
                if (Number.isFinite(message.code) && message.code !== 0) {
                    append(`[結束碼 ${message.code}]\n`, "muted");
                } else if (message.signal) {
                    append(`[已中止：${message.signal}]\n`, "muted");
                }
                setBusy(false);
                break;
            case "busy":
                setBusy(message.running);
                break;
            case "closing":
                state.manualClose = true;
                break;
            case "pong":
                break;
            default:
                break;
        }
    });

    ws.addEventListener("close", () => {
        const wasConnected = state.connected;
        state.connected = false;
        state.ws = null;
        setBusy(false);
        renderStatus();
        if (state.manualClose) {
            if (wasConnected) append("Terminal 已結束。按「重連」可重新開始。\n", "muted");
        } else {
            if (wasConnected) append("Terminal 連線已中斷。\n", "muted");
            scheduleReconnect();
        }
    });

    ws.addEventListener("error", () => {
        if (!state.connected) setStatus("無法連線", "offline");
    });
}

function disconnect() {
    state.manualClose = true;
    window.clearTimeout(state.retryTimer);
    state.ws?.close();
}

function echoCommand(command) {
    const prompt = state.cwd ? `${state.cwd}>` : "$";
    append(`${prompt} ${command}\n`, "command");
}

function submitCommand() {
    const command = input.value;
    if (!command.trim()) {
        input.value = "";
        return;
    }

    echoCommand(command);
    input.value = "";

    if (state.history.at(-1) !== command) state.history.push(command);
    if (state.history.length > 200) state.history.shift();
    state.historyIndex = state.history.length;

    if (state.busy) {
        send({ type: "input", data: `${command}\n` });
    } else {
        send({ type: "command", command });
    }
}

function clearOutput() {
    outputEl.replaceChildren();
    input.focus();
}

form.addEventListener("submit", event => {
    event.preventDefault();
    submitCommand();
});

input.addEventListener("keydown", event => {
    if (event.key === "Enter") {
        event.preventDefault();
        submitCommand();
        return;
    }

    if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!state.history.length) return;
        state.historyIndex = Math.max(0, state.historyIndex - 1);
        input.value = state.history[state.historyIndex] ?? "";
        input.setSelectionRange(input.value.length, input.value.length);
        return;
    }

    if (event.key === "ArrowDown") {
        event.preventDefault();
        state.historyIndex = Math.min(state.history.length, state.historyIndex + 1);
        input.value = state.history[state.historyIndex] ?? "";
        input.setSelectionRange(input.value.length, input.value.length);
        return;
    }

    if (event.ctrlKey && event.key.toLowerCase() === "c") {
        event.preventDefault();
        if (state.busy) {
            send({ type: "kill" });
            append("^C\n", "muted");
        } else {
            input.value = "";
        }
        return;
    }

    if (event.ctrlKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        clearOutput();
    }
});

clearButton.addEventListener("click", clearOutput);

stopButton.addEventListener("click", () => {
    if (!state.busy) return;
    send({ type: "kill" });
    append("^C\n", "muted");
});

reconnectButton.addEventListener("click", () => {
    disconnect();
    state.manualClose = false;
    state.retryCount = 0;
    connect();
});

tabButton?.addEventListener("click", () => {
    if (!state.started) {
        state.started = true;
        connect();
    }
    window.requestAnimationFrame(() => input.focus());
});

if (terminalPanel?.classList.contains("is-active")) {
    state.started = true;
    connect();
}

updateCwd("");
renderStatus();

window.addEventListener("beforeunload", disconnect);
