// 本機 Terminal 後端：掛在 Vite 的 HTTP server 上，提供 /terminal WebSocket。
// 預設只接受 loopback 連線；這是一個開發工具，不應暴露到公網。

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";

const MAX_BUFFERED_INPUT = 64 * 1024;

function isLoopback(address = "") {
    const value = String(address);
    return value === "127.0.0.1"
        || value === "::1"
        || value === "::ffff:127.0.0.1"
        || value.startsWith("127.");
}

function send(ws, payload) {
    if (ws.readyState === 1) {
        ws.send(JSON.stringify(payload));
    }
}

function quoteArg(value) {
    const text = String(value ?? "").trim();
    if (!text) return "";
    if (
        (text.startsWith('"') && text.endsWith('"'))
        || (text.startsWith("'") && text.endsWith("'"))
    ) {
        return text.slice(1, -1);
    }
    return text;
}

function resolveCdTarget(currentCwd, argument) {
    const target = quoteArg(argument);
    if (!target || target === "~") return os.homedir();
    return path.resolve(currentCwd, target);
}

function createSession(ws, root) {
    let cwd = path.resolve(root);
    let child = null;
    let commandQueue = Promise.resolve();
    const shellName = process.platform === "win32"
        ? (process.env.ComSpec || "cmd.exe")
        : (process.env.SHELL || "/bin/sh");

    const sendCwd = () => send(ws, { type: "cwd", cwd });
    const sendBusy = running => send(ws, { type: "busy", running });

    const killChild = () => {
        if (!child) return;
        const target = child;
        child = null;

        if (process.platform === "win32" && target.pid) {
            // cmd.exe 會再開子行程，需要終止整個 process tree。
            const killer = spawn("taskkill", ["/pid", String(target.pid), "/t", "/f"], {
                windowsHide: true,
                stdio: "ignore"
            });
            killer.on("error", () => {});
        } else {
            try {
                target.kill("SIGINT");
            } catch {
                try { target.kill(); } catch { /* ignore */ }
            }
        }
    };

    const runBuiltin = async command => {
        if (command === "clear" || command === "cls") {
            send(ws, { type: "clear" });
            return true;
        }

        if (command === "pwd") {
            send(ws, { type: "output", stream: "stdout", data: `${cwd}${os.EOL}` });
            return true;
        }

        if (command === "cd" || command.startsWith("cd ")) {
            const target = resolveCdTarget(cwd, command.slice(2));
            try {
                const stats = await fs.stat(target);
                if (!stats.isDirectory()) {
                    send(ws, { type: "error", message: `不是資料夾：${target}` });
                    return true;
                }
                cwd = target;
                sendCwd();
            } catch (error) {
                send(ws, { type: "error", message: `無法切換目錄：${error.message}` });
            }
            return true;
        }

        if (command === "exit" || command === "logout") {
            send(ws, { type: "output", stream: "stdout", data: "再見。\n" });
            send(ws, { type: "closing" });
            ws.close();
            return true;
        }

        return false;
    };

    const runCommand = async command => {
        const trimmed = String(command ?? "").trim();
        if (!trimmed) return;

        if (child) {
            send(ws, {
                type: "error",
                message: "已有指令正在執行。可先輸入內容回應互動提示，或按「停止」終止。"
            });
            return;
        }

        if (await runBuiltin(trimmed)) return;

        let processRef;
        try {
            processRef = spawn(trimmed, {
                cwd,
                env: {
                    ...process.env,
                    TERM: "xterm-256color",
                    FORCE_COLOR: "1",
                    CLICOLOR_FORCE: "1"
                },
                shell: shellName,
                windowsHide: true,
                stdio: ["pipe", "pipe", "pipe"]
            });
        } catch (error) {
            send(ws, { type: "error", message: `無法啟動指令：${error.message}` });
            return;
        }

        child = processRef;
        sendBusy(true);

        processRef.stdout?.setEncoding("utf8");
        processRef.stderr?.setEncoding("utf8");
        processRef.stdout?.on("data", data => {
            send(ws, { type: "output", stream: "stdout", data });
        });
        processRef.stderr?.on("data", data => {
            send(ws, { type: "output", stream: "stderr", data });
        });
        processRef.stdin?.on("error", () => {});
        processRef.on("error", error => {
            send(ws, { type: "error", message: error.message });
        });
        processRef.on("close", (code, signal) => {
            if (child === processRef) child = null;
            send(ws, { type: "exit", code, signal });
            sendBusy(false);
        });
    };

    ws.on("message", raw => {
        if (raw.length > MAX_BUFFERED_INPUT) {
            send(ws, { type: "error", message: "輸入內容過大，已忽略。" });
            return;
        }

        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return;
        }

        if (message?.type === "command") {
            const command = message.command;
            // 保證 cd 等非同步內建指令完成後，才處理下一個指令。
            commandQueue = commandQueue
                .then(() => runCommand(command))
                .catch(error => {
                    send(ws, { type: "error", message: error?.message ?? String(error) });
                });
        } else if (message?.type === "input") {
            if (child?.stdin?.writable) {
                child.stdin.write(String(message.data ?? ""));
            }
        } else if (message?.type === "kill") {
            killChild();
        } else if (message?.type === "ping") {
            send(ws, { type: "pong" });
        }
    });

    const cleanup = () => {
        killChild();
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    send(ws, {
        type: "ready",
        cwd,
        platform: process.platform,
        shell: shellName
    });
}

/**
 * 將 Terminal WebSocket 掛到現有 HTTP server。
 * @returns {{ dispose: () => void }}
 */
export function attachTerminalServer(httpServer, options = {}) {
    if (!httpServer) return { dispose() {} };

    const root = path.resolve(options.root || process.cwd());
    const allowRemote = Boolean(options.allowRemote);
    const wss = new WebSocketServer({ noServer: true });

    const handleUpgrade = (req, socket, head) => {
        let pathname = "";
        try {
            pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        } catch {
            return;
        }

        if (pathname !== "/terminal") return;

        if (!allowRemote && !isLoopback(req.socket?.remoteAddress)) {
            socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }

        wss.handleUpgrade(req, socket, head, client => {
            wss.emit("connection", client, req);
        });
    };

    httpServer.on("upgrade", handleUpgrade);

    wss.on("connection", ws => {
        createSession(ws, root);
    });

    return {
        dispose() {
            httpServer.off("upgrade", handleUpgrade);
            wss.close();
        }
    };
}
