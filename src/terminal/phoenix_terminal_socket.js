// Adapt the terminal's JSON messages to the Phoenix channel protocol.
export class PhoenixTerminalSocket extends EventTarget {
    constructor() {
        super();
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        this.socket = new WebSocket(`${protocol}//${location.host}/terminal/websocket?vsn=2.0.0`);
        this.readyState = WebSocket.CONNECTING;
        this.ref = 0;
        this.joinRef = "1";
        this.heartbeat = null;
        this.socket.addEventListener("open", () => {
            this.frame("terminal:local", "phx_join", {}, this.joinRef);
        });
        this.socket.addEventListener("message", event => {
            let frame;
            try { frame = JSON.parse(event.data); } catch { return; }
            const [, ref, topic, eventName, payload] = frame;
            if (topic !== "terminal:local") return;
            if (eventName === "phx_reply" && ref === this.joinRef) {
                if (payload.status !== "ok") { this.close(); return; }
                this.readyState = WebSocket.OPEN;
                this.heartbeat = setInterval(() => {
                    if (this.socket.readyState === WebSocket.OPEN) this.frame("phoenix", "heartbeat", {});
                }, 30000);
                this.dispatchEvent(new Event("open"));
            } else if (eventName === "message") {
                this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
            } else if (eventName === "phx_error" || eventName === "phx_close") {
                this.close();
            }
        });
        this.socket.addEventListener("close", () => {
            clearInterval(this.heartbeat);
            this.readyState = WebSocket.CLOSED;
            this.dispatchEvent(new Event("close"));
        });
        this.socket.addEventListener("error", () => this.dispatchEvent(new Event("error")));
    }

    frame(topic, event, payload, ref = String(++this.ref + 1)) {
        this.socket.send(JSON.stringify([topic === "phoenix" ? null : this.joinRef, ref, topic, event, payload]));
    }

    send(data) {
        this.frame("terminal:local", "message", JSON.parse(data));
    }

    close() {
        clearInterval(this.heartbeat);
        this.readyState = WebSocket.CLOSING;
        this.socket.close();
    }
}
