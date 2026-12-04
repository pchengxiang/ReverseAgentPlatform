const { LspClient } = require("./lsp_client.js");

(async () => {
  const c = new LspClient();
  try {
    const r = await c.connect();
    console.log("✅ Connected – serverInfo:", r.serverInfo);
  } catch (e) {
    console.error("❌ Connection error:", e);
  }
})();