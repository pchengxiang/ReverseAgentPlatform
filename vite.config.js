import { defineConfig } from "vite";

export default defineConfig({
    server: {
        proxy: {
            "/api": { target: "http://localhost:7000", changeOrigin: true },
            "/terminal": { target: "ws://localhost:7000", ws: true }
        }
    },
    preview: {
        proxy: {
            "/api": { target: "http://localhost:7000", changeOrigin: true },
            "/terminal": { target: "ws://localhost:7000", ws: true }
        }
    },
    build: {
        outDir: "reverse_agent_backend/priv/static",
        emptyOutDir: false
    }
});
