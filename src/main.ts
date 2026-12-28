import os from "node:os";
import path from "node:path";
import {
  defaultListers,
  defaultReaders,
  findCommand,
  LiveUsage,
  LocalServers,
  ModelLists,
  UsageLedger,
} from "model-backends";
import { readActivity, workInProgress } from "./activity.ts";
import { appAdapters } from "./adapters/index.ts";
import { ALERT_URL, Alerts, AlertWatch, takeAlertChannel } from "./alerts.ts";
import { Autopilot } from "./autopilot.ts";
import { importCallEfforts } from "./call-efforts.ts";
import { credentialLine } from "./claude-credentials.ts";
import { cleaningOutput, cleaningPosts, execText, gitInTurn, shellCheck } from "./commands.ts";
import {
  checkoutRoot,
  ConfigError,
  loadConfig,
  loadConfigAsync,
  REPO_ROOT,
  USER_ROOT,
  usageDbPath,
} from "./config.ts";
import { GapReader } from "./costs.ts";
import { holdDataFolder } from "./data-lock.ts";
import { Engine } from "./engine.ts";
import { EnvFile, restoreFirstVariable } from "./env-file.ts";
import { findMcpServers } from "./found-servers.ts";
import { PriceList } from "./pricing.ts";
import { UsedUpPlans } from "./used-up-plans.ts";
import { Benchmarks } from "./benchmarks.ts";
import { Orchestrator } from "./orchestrator.ts";
import { INSTALL_ROOT } from "./installed/root.ts";
import { updatesOn, Updater } from "./installed/update.ts";
import { pathRefresher } from "./installed/user-path.ts";
import { McpHub, mcpLine } from "./mcp.ts";
import { ProviderModelLists } from "./model-lists.ts";
import { shouldOpenBrowser } from "./open-browser.ts";
import { openUnlessTabReturns } from "./reuse-tab.ts";
import { createServer } from "./server.ts";
import { SessionStore } from "./sessions.ts";
import { SettingsStore } from "./settings.ts";
import { SetupService } from "./setup.ts";

const HOST = "127.0.0.1"; // The API can spend quota, so it is never exposed to the network.

/** A copy started at login never sees a PATH change made since, so it asks for the current one. */
const refreshPath = pathRefresher();

/** The longest an installed copy waits for what it stopped to end. The supervisor allows 30 s. */
const END_MS = 10_000;

async function main(): Promise<void> {
  restoreFirstVariable();
  // Next, so no MCP server, CLI or check started from here can see where alerts go.
  const alerts = new Alerts({
    channel: takeAlertChannel(process.env),
    file: path.join(USER_ROOT, "data", "alerts.json"),
  });
  if (INSTALL_ROOT) await refreshPath();
  const config = loadConfig();
  const port = Number(process.env.SWITCHBOARD_PORT || 4319);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("SWITCHBOARD_PORT must be a port number");
  }

  // Before anything there is read: loading it treats another dashboard's live work as cut short.
  const release = await holdDataFolder(path.join(USER_ROOT, "data"), port);
  process.once("exit", release);

  const usageDb = usageDbPath();
  const ledger = new UsageLedger(usageDb);
  importCallEfforts(usageDb);
  const gapReader = new GapReader(usageDb);
  // What setup saved: whether it is done, your instructions and the MCP servers you added.
  const settings = new SettingsStore(
    path.resolve(USER_ROOT, process.env.SWITCHBOARD_SETTINGS || "data/settings.json"),
  );
  const saved = settings.get();
  // Relative MCP script paths resolve from the main checkout, also when run from a worktree.
  const mcp = new McpHub([...config.mcpServers, ...saved.mcpServers], checkoutRoot());
  // Not waited for: one that never answers would keep you from the page where you can remove it.
  void mcp.connectAll((entry) => console.log(mcpLine(entry)));
  const liveUsage = new LiveUsage(defaultReaders());
  const prices = new PriceList();
  // Reads ARTIFICIAL_ANALYSIS_API_KEY on each refresh, so a key added later needs no restart.
  const benchmarks = new Benchmarks();
  // Each provider's own model list, read hourly, so new models appear without editing the config.
  // Ollama and LM Studio are asked every 15 seconds, so models you pull there show up at once.
  const modelLists = new ProviderModelLists(new ModelLists(defaultListers()));
  // Ollama, LM Studio and the like: usable only while they run.
  const localServers = new LocalServers();
  const engine = new Engine({
    config,
    ledger,
    gapReader,
    adapters: appAdapters(),
    mcp,
    liveUsage,
    usedUpPlans: new UsedUpPlans(path.join(USER_ROOT, "data", "used-up-plans.json")),
    prices,
    benchmarks,
    modelLists,
    localServers,
  });
  engine.setInstructions(saved.instructions);
  // Keys saved in setup go to the .env file npm start loads, and apply without a restart.
  const setup = new SetupService(config, {
    engine,
    mcp,
    settings,
    envFile: new EnvFile(
      path.join(USER_ROOT, ".env"),
      process.env,
      path.join(REPO_ROOT, ".env.example"),
    ),
    loadConfig: () => loadConfigAsync(),
    env: process.env,
    hasCommand: (command) => findCommand(command) !== null,
    platform: process.platform,
    localServers,
    refreshPath: INSTALL_ROOT ? refreshPath : undefined,
    findServers: (roots) =>
      findMcpServers({ home: os.homedir(), env: process.env, platform: process.platform, roots }),
  });
  // Read provider usage and model lists now, so the first page load does not wait on them.
  void engine.refreshUsage();
  // Sessions, prompts included, are kept here on this machine, apart from the usage database.
  const sessions = new SessionStore(
    engine,
    path.resolve(USER_ROOT, process.env.SWITCHBOARD_SESSIONS || "data/sessions"),
  );
  // Shared, since builds and apps work on the same repos at the same time.
  const clean = (text: string) => mcp.withoutSecrets(text);
  const exec = gitInTurn(cleaningPosts(clean, execText));
  const runCheck = cleaningOutput(clean, shellCheck(process.env));
  // Kept per checkout under data/, like sessions, so worktrees of this repo don't share builds.
  const autopilot = new Autopilot({
    config: config.autopilot,
    sessions,
    engine,
    ledger,
    exec,
    clean,
    runCheck,
    file: path.join(USER_ROOT, "data", "autopilot.json"),
    worktrees: path.join(USER_ROOT, "data", "worktrees"),
    ownFolder: checkoutRoot(),
    alerts,
  });
  // Builds whole apps from a charter, each in a repo of its own beside this one or one you have.
  const apps = new Orchestrator({
    config: config.apps,
    engine,
    ledger,
    sessions,
    autopilot,
    exec,
    clean,
    runCheck,
    file: path.join(USER_ROOT, "data", "apps.json"),
    worktrees: path.join(USER_ROOT, "data", "worktrees"),
    ownFolder: checkoutRoot(),
    askMs: config.autopilot.askMinutes * 60_000,
    atOnce: config.autopilot.maxRunning,
    alerts,
  });
  // Sessions held for a build that nothing will finish now are let go before anything starts.
  sessions.sealOrphans((id) => autopilot.holds(id) || apps.holds(id));
  // Only with somewhere to send alerts: it reads provider usage on a timer to spot expired sign-ins.
  const watch = alerts.enabled ? new AlertWatch({ alerts, engine }) : null;
  const runs = new Set<Promise<void>>();
  // Only an installed copy: a checkout is updated with git, as src/deploy.ts does.
  const updater =
    INSTALL_ROOT && updatesOn(process.env)
      ? new Updater({
          root: INSTALL_ROOT,
          idle: () =>
            workInProgress(readActivity({ autopilot, sessions, runs, apps })).length === 0,
          restart: () => shutdown(),
        })
      : null;
  const server = createServer(engine, mcp, path.join(REPO_ROOT, "public"), {
    sessions,
    workspaceRoots: config.workspaces.roots,
    setup,
    autopilot,
    runs,
    apps,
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
    const credential = credentialLine(status.backends);
    if (credential) console.log(credential);
    if (!saved.setupComplete) console.log("First run: the dashboard opens on account setup.");
    for (const entry of status.mcp) {
      // The others have logged their result.
      if (entry.connecting) console.log(mcpLine(entry));
    }
    if (config.autopilot.enabled) {
      const repos = config.autopilot.repos.length;
      console.log(`Autopilot: watching ${repos} repo${repos === 1 ? "" : "s"}`);
    }
    console.log(
      alerts.enabled ? "Alerts: on" : `Alerts: off. Set ${ALERT_URL} in .env to get them.`,
    );
    watch?.start();
    updater?.start();
    // The supervisor opens the browser itself, and takes this as the sign that the version works.
    if (INSTALL_ROOT) process.send?.({ ready: url });
    if (shouldOpenBrowser(process.argv, process.env, process.platform)) {
      openUnlessTabReturns(server, url);
    }
  });
  // Apps go on once autopilot has handed back the builds a restart cut short.
  void autopilot
    .start()
    .catch((error: unknown) => {
      console.error("Autopilot could not start:", error instanceof Error ? error.message : error);
    })
    .finally(() => apps.start());

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    updater?.stop();
    watch?.stop();
    apps.stop();
    autopilot.stop();
    sessions.stopAll();
    server.closeAllConnections();
    server.close();
    // On Windows another program, taskkill, ends an agent and what it started. Exiting before it has
    // would leave the agent changing files after an uninstall, with nothing to stop it.
    const ended = INSTALL_ROOT
      ? Promise.race([
          Promise.allSettled([sessions.idle(), autopilot.idle(), apps.idle(), ...runs]),
          new Promise((resolve) => setTimeout(resolve, END_MS)),
        ])
      : null;
    void Promise.allSettled([mcp.close(), ended]).then(() => {
      gapReader.close();
      ledger.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (INSTALL_ROOT) {
    // How the supervisor stops it: Windows has no signal a program can act on.
    process.on("message", (message) => {
      if (message === "stop") shutdown();
    });
    process.on("disconnect", shutdown);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
