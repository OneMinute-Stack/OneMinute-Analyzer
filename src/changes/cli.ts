import { parseArgs } from "node:util";
import path from "node:path";
import { ChangeTracker } from "./engine.js";
import { AgentCollector } from "../agents/collector.js";
import { ChangeJournal } from "./store.js";

export const changeUsage = `Usage:
  oneminute changes init [project] [--db path]
  oneminute changes watch [project] [--db path] [--interval milliseconds] [--settle 60] [--require-agent codex]
  oneminute changes scan [project] [--db path]
  oneminute changes list [project] [--db path] [--file relative/path] [--after 0] [--limit 100]
  oneminute changes history [project] --file relative/path [--db path]
  oneminute changes revision [project] --id revision-id [--raw] [--db path]
  oneminute changes diff [project] --id change-id [--db path]
  oneminute changes status [project] [--db path]
Output is local JSON/JSONL. Attribution is unknown. Only observed states are retained.`;
export async function changesCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      "require-agent": { type: "string" },
      file: { type: "string" },
      id: { type: "string" },
      after: { type: "string", default: "0" },
      limit: { type: "string", default: "100" },
      interval: { type: "string" },
      settle: { type: "string" },
      raw: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(changeUsage);
    return;
  }
  const [command, directory = "."] = positionals;
  if (
    positionals.length > 2 ||
    ![
      "init",
      "scan",
      "watch",
      "list",
      "history",
      "revision",
      "diff",
      "status",
    ].includes(command)
  )
    throw Error(changeUsage);
  const root = path.resolve(directory),
    filename = path.resolve(
      values.db ?? path.join(root, ".oneminute", "changes.sqlite"),
    );
  if (values['require-agent']) {
    if (command !== 'watch' || values['require-agent'] !== 'codex')
      throw Error('--require-agent currently supports codex on changes watch only.');
    const {installations} = await import('../agents/setup.js');
    const {codexDiagnostics} = await import('../agents/codex-diagnostics.js');
    const install = (await installations(root)).find(i=>i.provider==='codex');
    if (!install) throw Error('Connect Codex before starting request capture.');
    const readiness = await codexDiagnostics(install);
    if (!readiness.ready) throw Error('Native Codex request capture is not ready: '+readiness.diagnostics.join(' '));
  }
  const print = (value: unknown) => console.log(JSON.stringify(value));
  if (["init", "scan", "watch"].includes(command)) {
    const tracker = await ChangeTracker.open(root, {
      databasePath: filename,
      reconcileMs:
        values.interval === undefined ? undefined : Number(values.interval),
      settleMs: values.settle === undefined ? undefined : Number(values.settle),
      onWarning: (message) =>
        console.error(JSON.stringify({ warning: message })),
      onChanges:
        command === "watch"
          ? (changes) =>
              changes.forEach((change) => print({ event: "change", ...change }))
          : undefined,
    });
    if (command !== "watch") {
      try {
        print(await tracker.scan(command === "init" ? "startup" : "manual"));
      } finally {
        await tracker.close();
      }
      return;
    }
    const collector = new AgentCollector(tracker);
    try {
      const initial = await tracker.start();
      await collector.start();
      print({
        event: "ready",
        ...initial,
        databasePath: filename,
      });
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    } finally {
      await collector.close();
      await tracker.close();
    }
    return;
  }
  const journal = new ChangeJournal(filename);
  try {
    const id = Number(values.id),
      after = Number(values.after),
      limit = Number(values.limit);
    if (
      ["revision", "diff"].includes(command) &&
      (!Number.isSafeInteger(id) || id < 1)
    )
      throw Error("--id must be a positive integer");
    if (command === "list") print(journal.changes(after, limit, values.file));
    if (command === "history") {
      if (!values.file) throw Error("history requires --file");
      print(journal.revisions(values.file, after, limit));
    }
    if (command === "revision") {
      if (values.raw) process.stdout.write(journal.content(id));
      else
        print({
          ...journal.revision(id),
          encoding: "base64",
          content: journal.content(id).toString("base64"),
        });
    }
    if (command === "diff") print(journal.diff(id));
    if (command === "status") print(journal.stats());
  } finally {
    journal.close();
  }
}
