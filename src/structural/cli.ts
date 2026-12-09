import { parseArgs } from "node:util";
import path from "node:path";
import { ChangeJournal } from "../changes/store.js";
import { StructuralIntelligence } from "./service.js";
export async function structuralCli(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string", default: "." },
      db: { type: "string" },
      id: { type: "string" },
      before: { type: "string" },
      after: { type: "string" },
      "before-snapshot": { type: "string" },
      "after-snapshot": { type: "string" },
      perspective: { type: "string", default: "both" },
      "max-files": { type: "string" },
      "max-bytes": { type: "string" },
      "max-impact-nodes": { type: "string" },
      "max-depth": { type: "string" },
      help: { type: "boolean" },
    },
  });
  const usage =
    "oneminute structural change --id CHANGE_ID | revisions --before REVISION_ID|null --after REVISION_ID|null | task --id TASK_ID | snapshot --id SNAPSHOT_ID [--project directory] [--db path] [--perspective transitions|net|both]";
  if (values.help) {
    console.log(usage);
    return;
  }
  const integer = (value: string | undefined, optional = false) => {
    if (value === undefined && optional) return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1)
      throw Error("Expected a positive integer");
    return n;
  };
  if (!["both", "net", "transitions"].includes(values.perspective))
    throw Error("Invalid perspective");
  const journal = new ChangeJournal(
    path.resolve(
      values.db ?? path.join(values.project, ".oneminute/changes.sqlite"),
    ),
  );
  try {
    const service = new StructuralIntelligence(journal);
    const options = {
      maxFiles: integer(values["max-files"], true),
      maxBytes: integer(values["max-bytes"], true),
      maxImpactNodes: integer(values["max-impact-nodes"], true),
      maxImpactDepth: integer(values["max-depth"], true),
    };
    let result: unknown;
    switch (positionals[0]) {
      case "snapshot":
        result = service.inspectSnapshot(integer(values.id)!);
        break;
      case "change":
        result = await service.compareChange(integer(values.id)!, options);
        break;
      case "revisions":
        result = await service.compareRevisions(
          {
            beforeRevisionId:
              values.before === "null" ? null : integer(values.before)!,
            afterRevisionId:
              values.after === "null" ? null : integer(values.after)!,
            beforeSnapshotId: integer(values["before-snapshot"], true),
            afterSnapshotId: integer(values["after-snapshot"], true),
          },
          options,
        );
        break;
      case "task":
        if (!values.id) throw Error("Task ID required");
        result = await service.analyzeTask(values.id, {
          ...options,
          perspective: values.perspective as "both" | "net" | "transitions",
        });
        break;
      default:
        throw Error(usage);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    journal.close();
  }
}
