import path from "node:path";
import { defaultAdapters } from "./adapters/index.ts";
import { ConfigError, loadConfig, REPO_ROOT } from "./config.ts";
import { Engine } from "./engine.ts";
import { defaultReaders, LiveUsage } from "./live-usage.ts";
import { McpHub } from "./mcp.ts";
import { openBrowser, shouldOpenBrowser } from "./open-browser.ts";
import { createServer } from "./server.ts";
import { SessionStore } from "./sessions.ts";
import { UsageLedger } from "./usage.ts";

const HOST = "127.0.0.1"; // The API can spend quota, so it is never exposed to the network.

async function main(): Promise<void> {
  const config = loadConfig();
  const port = Number(process.env.SWITCHBOARD_PORT || 4319);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("SWITCHBOARD_PORT must be a port number");
  }

  const ledger = new UsageLedger(
    path.resolve(REPO_ROOT, process.env.SWITCHBOARD_DB || "data/usage.sqlite"),
  );
  const mcp = new McpHub(config.mcpServers, REPO_ROOT);
  await mcp.connectAll();
  const liveUsage = new LiveUsage(defaultReaders());
  const engine = new Engine({ config, ledger, adapters: defaultAdapters(), mcp, liveUsage });
  // Read provider usage now, so the first page load does not wait on it.
  void engine.refreshUsage();
  // Sessions, prompts included, are kept here on this machine, apart from the usage database.
  const sessions = new SessionStore(
    engine,
    path.resolve(REPO_ROOT, process.env.SWITCHBOARD_SESSIONS || "data/sessions"),
  );
  const server = createServer(engine, mcp, path.join(REPO_ROOT, "public"), {
    sessions,
    workspaceRoots: config.workspaces.roots,
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(
      error.code === "EADDRINUSE"
        ? `Port ${port} is in use. Set SWITCHBOARD_PORT to another port.`
        : error.message,
    );
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    const status = engine.status();
    const ready = status.backends.filter((backend) => backend.available).length;
    const url = `http://localhost:${port}`;
    console.log(`Model Switchboard: ${url}`);
    console.log(`Backends set up: ${ready}/${status.backends.length}`);
    for (const entry of status.mcp) {
      console.log(
        `MCP ${entry.name}: ${entry.connected ? `${entry.promptCount} prompts` : `offline (${entry.error})`}`,
      );
    }
    if (shouldOpenBrowser(process.argv, process.env, process.platform)) openBrowser(url);
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    sessions.stopAll();
    server.closeAllConnections();
    server.close();
    void mcp.close().finally(() => {
      ledger.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
