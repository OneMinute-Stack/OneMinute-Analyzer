#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { analyzeProject } from "./analyzer.js";
import { startServer } from "./server.js";
import { initializeProjectAgents } from "./project-engine/setup.js";
import { startupReport } from './startup-output.js';
import { packageFile } from './runtime-paths.js';
import { readFile } from 'node:fs/promises';
const usage =
  "Usage: oneminute init [directory] [--port 4173] [--no-open] [--no-auto-explain] [--verbose]";
async function main() {
  if (process.argv[2] === "mcp") {
    const { mcpCli } = await import("./mcp/server.js");
    return mcpCli(process.argv.slice(3));
  }
  if (process.argv[2] === "chatgpt") {
    const { chatgptCli } = await import("./chatgpt/cli.js");
    return chatgptCli(process.argv.slice(3));
  }
  if (process.argv[2] === "knowledge") {
    const { knowledgeCli } = await import("./knowledge/cli.js");
    return knowledgeCli(process.argv.slice(3));
  }
  if (process.argv[2] === "structural") {
    const { structuralCli } = await import("./structural/cli.js");
    return structuralCli(process.argv.slice(3));
  }
  if (["agents", "tasks"].includes(process.argv[2])) {
    const { agentsCli } = await import("./agents/cli.js");
    return agentsCli(process.argv[2], process.argv.slice(3));
  }
  if (process.argv[2] === "changes") {
    const { changesCli } = await import("./changes/cli.js");
    return changesCli(process.argv.slice(3));
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "4173" },
      "no-open": { type: "boolean" },
      "no-auto-explain": { type: "boolean" },
      verbose: { type: "boolean" },
      "changes-db": { type: "string" },
      "change-records": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      `${usage}\nAlso: oneminute changes --help\nScans local JS/TS files and opens a local dashboard.`,
    );
    return;
  }
  if(positionals[0] === "init")positionals.unshift("analyze");
  if (
    positionals[0] !== "analyze" ||
    positionals[1] !== "init" ||
    positionals.length > 3
  )
    throw new Error(usage);
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Port must be an integer between 0 and 65535.");
  const {version} = JSON.parse(await readFile(packageFile('package.json'), 'utf8'));
  console.log(`\n  OneMinute Analyzer ${version} · scanning local project…`);
  const root = resolve(positionals[2] ?? ".");
  const analysis = await analyzeProject(root);
  const {terminalAccounts}=await import('./terminal-accounts.js');
  await terminalAccounts(root, values.verbose);
  const {replaceProjectInstance}=await import('./replace-instance.js');
  await replaceProjectInstance(root);
  const { tracker, close, report } = await initializeProjectAgents(root, {
    // The dashboard owns retention; do not run a second copy in its collector.
    retentionManagedExternally: true,
    databasePath: values["changes-db"] ? resolve(values["changes-db"]) : undefined,
    onWarning: message => console.error(`  ${message}`),
  });
  for (const message of startupReport(report, values.verbose)) console.log(`  ${message}`);
  try {
  let result;
  try {
    result = await startServer(analysis, port, {
      serializeMaintenance: work => tracker.serialized(work),
      automaticExplanations: !values["no-auto-explain"],
      projectRoot: root,
      changesDatabase: values["changes-db"] ? resolve(values["changes-db"]) : undefined,
      changeRecords: values["change-records"] ? resolve(values["change-records"]) : undefined,
    });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "EADDRINUSE" &&
      values.port === "4173"
    )
      result = await startServer(analysis, 0, {
        serializeMaintenance: work => tracker.serialized(work),
        automaticExplanations: !values["no-auto-explain"],
        projectRoot: root,
      changesDatabase: values["changes-db"] ? resolve(values["changes-db"]) : undefined,
      changeRecords: values["change-records"] ? resolve(values["change-records"]) : undefined,
      });
    else throw error;
  }
  console.log(
    `  ${analysis.name} · ${analysis.framework}\n  ${analysis.files.length} files · ${analysis.modules.length} modules · ${analysis.stats.resolved} local imports\n\n  ${result.url}\n\n  Local only. Press Ctrl+C to stop.\n`,
  );
  if (!values["no-open"]) {
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "rundll32"
          : "xdg-open";
    const args =
      process.platform === "win32"
        ? ["url.dll,FileProtocolHandler", result.url]
        : [result.url];
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () =>
      console.log("  Open the URL above in your browser."),
    );
    child.unref();
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void close().then(() => result.server.close(() => process.exit(0)))
        .catch(error => { console.error(error); process.exit(1); });
    });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
main().catch((error) => {
  console.error(`\n  OneMinute: ${error.message}`);
  process.exitCode = 1;
});
