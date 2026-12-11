import { parseArgs } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { detect, connect, disconnect, installations } from "./setup.js";
import { ChangeJournal } from "../changes/store.js";
import { AgentStore } from "./store.js";
import type { Provider } from "./types.js";
export async function agentsCli(namespace: string, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string", default: "." },
      version: { type: "string" },
      executable: { type: "string" },
      id: { type: "string" },
      limit: { type: "string", default: "100" },
      db: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const usage =
    "oneminute agents doctor codex|detect|connect codex|claude|disconnect codex|claude|status [--project directory] [--executable path] [--version verified-version]\noneminute tasks list|diff|inspect|evidence --id ID [--project directory] [--db path]\noneminute agents usage-migrate --project ROOT\nRun oneminute changes watch PROJECT for local collection. Codex requires /hooks trust review. Full prompts are not retained. Optional local prefixes: agents prompt-titles on|off --project PROJECT.";
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command, provider] = positionals;
  const root = await fs.realpath(path.resolve(values.project));
  const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  if (namespace === "agents") {
    if (command === 'prompt-titles') {
      if (!['on','off'].includes(provider)) throw Error('Use agents prompt-titles on|off --project PROJECT');
      const {durableWrite,agentDirectory} = await import('./delivery.js');
      const installed = await installations(root);
      if (!installed.length) throw Error('Connect an agent before configuring prompt titles.');
      for (const install of installed) {
        install.retainPromptTitle = provider === 'on';
        await durableWrite(path.join(agentDirectory(root),`${install.id}.json`),JSON.stringify(install));
      }
      print({retainPromptTitle:provider==='on',scope:'future native prompt events',fullPromptRetained:false});
      return;
    }
    if (command === "doctor" && provider === "codex") {
      const install = (await installations(root)).find(i => i.provider === "codex");
      if (!install) throw Error("Connect Codex first with agents connect codex.");
      const { codexDiagnostics } = await import('./codex-diagnostics.js');
      const result = await codexDiagnostics(install, values.executable);
      print(result);
      if (!result.ready) process.exitCode = 1;
      return;
    }
    if (command === "detect") {
      for (const p of ["codex", "claude"] as Provider[])
        print(await detect(p, values.executable));
      return;
    }
    if (command === "status") {
      let history: unknown = {
        diagnostic: "Collector has not created a journal yet",
      };
      try {
        const j = new ChangeJournal(
          values.db ?? path.join(root, ".oneminute", "changes.sqlite"),
        );
        try {
          if (
            j.db
              .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_events'")
              .get()
          )
            history = {
              latestEvents: j.db
                .prepare(
                  "SELECT installationId,MAX(receivedAt) AS lastReceivedAt,COUNT(*) AS eventCount FROM agent_events GROUP BY installationId",
                )
                .all(),
              tasks: j.db
                .prepare(
                  "SELECT state,boundaryQuality,COUNT(*) AS count FROM agent_tasks GROUP BY state,boundaryQuality",
                )
                .all(),
            };
        } finally {
          j.close();
        }
      } catch {
        /* Status remains useful before first watch. */
      }
      print({
        history,
        installations: (await installations(root)).map(({ secret, ...i }) => i),
        collector:
          "Run changes watch; task boundary quality and event receipts show actual delivery, not merely configured hooks.",
      });
      return;
    }
    if(command==='usage-migrate'){
      const {migrateAgentUsage}=await import('../project-usage.js');
      const file=path.join(root,'.oneminute/changes.sqlite');
      if(await fs.realpath(file)!==file)throw Error('Journal path must not contain symlinks');
      const journal=new ChangeJournal(file,false);
      if(journal.metadata('root')!==root){journal.close();throw Error('Journal belongs to another project');}
      try{print(await migrateAgentUsage(journal,path.join(root,'.oneminute/change-explanations')));}finally{journal.close();}return;
    }
    if (!["codex", "claude"].includes(provider)) throw Error(usage);
    if (command === "connect") {
      const result = await detect(provider as Provider, values.executable);
      const { secret, ...i } = await connect(
        root,
        provider as Provider,
        values.version ?? result.version,
      );
      print({
        ...i,
        next:
          provider === "codex"
            ? "First trust this project in Codex, then review these exact hooks using /hooks. Do not use --ignore-user-config. Run agents doctor codex --project PROJECT to verify discovery, then changes watch before submitting a prompt."
            : "Review project hooks in Claude /hooks; restart session. Run changes watch.",
      });
      return;
    }
    if (command === "disconnect") {
      print(await disconnect(root, provider as Provider));
      return;
    }
    throw Error(usage);
  }
  const journal = new ChangeJournal(
    values.db ?? path.join(root, ".oneminute", "changes.sqlite"),
  );
  try {
    if (
      !journal.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'")
        .get()
    ) {
      print({ tasks: [], diagnostic: "No collector history yet" });
      return;
    }
    const store = new AgentStore(journal, false);
    if (command === "list" || command === "diff") {
      const {RequestHistory} = await import('./requests.js');
      const requests = new RequestHistory(journal);
      if (command === "list") print(requests.list(Number(values.limit)));
      else if (values.id) print(requests.inspect(values.id));
      else throw Error("tasks diff requires --id TASK_UUID");
    }
    else if (command === "inspect" && values.id)
      print(store.inspect(values.id));
    else if (command === "evidence" && values.id)
      print(store.evidence(values.id));
    else throw Error(usage);
  } finally {
    journal.close();
  }
}
