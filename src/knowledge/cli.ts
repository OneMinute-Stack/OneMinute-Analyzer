import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { ChangeJournal } from "../changes/store.js";
import { ChangeKnowledge } from "./context.js";
import { KnowledgeStore } from "./store.js";
export async function knowledgeCli(args: string[]) {
  const { positionals, values: v } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string", default: "." },
      db: { type: "string" },
      graph: { type: "string" },
      id: { type: "string" },
      "graph-snapshot": { type: "string" },
      "max-bytes": { type: "string" },
      "max-excerpt": { type: "string" },
      "max-related": { type: "string" },
      save: { type: "string" },
      store: { type: "string" },
      compact: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (v.help) {
    console.log(
      "oneminute knowledge change|task --id ID [--project PATH] [--graph graph.json] [--graph-snapshot ID] [--save derived.sqlite] [--max-bytes 64000] [--compact]; citation|inspect --id ID --store derived.sqlite [--db journal.sqlite]",
    );
    return;
  }
  const number = (value: string | undefined) => {
    if (value === undefined) return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0) throw Error("Invalid integer");
    return n;
  };
  if (positionals[0] === "citation" || positionals[0] === "inspect") {
    if (!v.id || !v.store)
      throw Error("Citation/assessment ID and --store required");
    const store = new KnowledgeStore(path.resolve(v.store), true);
    try {
      if (positionals[0] === "inspect") {
        console.log(JSON.stringify(store.get(v.id), null, 2));
        return;
      }
      const journal = new ChangeJournal(
        path.resolve(v.db ?? path.join(v.project, ".oneminute/changes.sqlite")),
      );
      try {
        const citation = store.citation(v.id);
        console.log(
          JSON.stringify(
            {
              citation,
              text: new ChangeKnowledge(journal).resolveCitation(citation),
            },
            null,
            2,
          ),
        );
      } finally {
        journal.close();
      }
    } finally {
      store.close();
    }
    return;
  }
  const graph = await fs
    .readFile(v.graph ?? path.join(v.project, ".oneminute/graph.json"), "utf8")
    .then(JSON.parse)
    .catch((e) => {
      if (e.code === "ENOENT" && !v.graph) return null;
      throw e;
    });
  const journal = new ChangeJournal(
    path.resolve(v.db ?? path.join(v.project, ".oneminute/changes.sqlite")),
  );
  try {
    const service = new ChangeKnowledge(
      journal,
      graph,
      number(v["graph-snapshot"]),
    );
    const budget = {
      maxBytes: number(v["max-bytes"]),
      maxExcerptCharacters: number(v["max-excerpt"]),
      maxRelated: number(v["max-related"]),
    };
    let result;
    if (positionals[0] === "change" && v.id)
      result = await service.prepareChange(number(v.id)!, budget);
    else if (positionals[0] === "task" && v.id)
      result = await service.prepareTask(v.id, budget);
    else throw Error("Expected knowledge change|task --id ID");
    if (v.save) {
      const store = new KnowledgeStore(path.resolve(v.save));
      try {
        store.save(result, graph);
      } finally {
        store.close();
      }
    }
    console.log(
      v.compact
        ? JSON.stringify(result.context)
        : JSON.stringify(result, null, 2),
    );
  } finally {
    journal.close();
  }
}
