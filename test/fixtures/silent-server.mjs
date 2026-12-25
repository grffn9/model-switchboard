// An MCP server that never answers and doesn't end by itself. It adds its process id, on a line of
// its own, to the file it is given each time it starts. Given a second file, it answers like
// prompt-server.mjs once that file exists.
import { appendFileSync, existsSync } from "node:fs";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";

const [, , log, go] = process.argv;
appendFileSync(log, `${process.pid}\n`);
const waiting = setInterval(() => {
  if (!go || !existsSync(go)) return;
  clearInterval(waiting);
  void import("./prompt-server.mjs");
}, 20);
