import { randomUUID } from "node:crypto";
import type { ChangeJournal } from "../changes/store.js";
import type { AgentEvent, AgentTask, BoundaryQuality } from "./types.js";
export class AgentStore {
  constructor(
    readonly journal: ChangeJournal,
    initialize = true,
  ) {
    if (initialize)
      journal.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_request_titles(sessionId TEXT NOT NULL,turnId TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(sessionId,turnId));
      CREATE TABLE IF NOT EXISTS agent_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,installationId TEXT NOT NULL,sessionId TEXT,turnId TEXT,kind TEXT NOT NULL,cursor INTEGER NOT NULL,receivedAt TEXT NOT NULL,quality TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_event_session ON agent_events(installationId,sessionId,sequence);
      CREATE INDEX IF NOT EXISTS agent_tool_id ON agent_events(installationId,sessionId,json_extract(payload,'$.toolId'),kind,sequence);
      CREATE TABLE IF NOT EXISTS agent_tasks (id TEXT PRIMARY KEY,installationId TEXT NOT NULL,sessionId TEXT,turnId TEXT,startEventId TEXT NOT NULL REFERENCES agent_events(id),endEventId TEXT REFERENCES agent_events(id),startCursor INTEGER NOT NULL,endCursor INTEGER,state TEXT NOT NULL,boundaryQuality TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_task_session ON agent_tasks(installationId,sessionId,state);
      CREATE TABLE IF NOT EXISTS agent_associations (id INTEGER PRIMARY KEY AUTOINCREMENT,taskId TEXT NOT NULL REFERENCES agent_tasks(id),changeId INTEGER NOT NULL REFERENCES changes(id),attribution TEXT NOT NULL,evidence TEXT NOT NULL,basis TEXT NOT NULL,UNIQUE(taskId,changeId,attribution,evidence));
    `);
  }
  event(id: string): any {
    return this.journal.db
      .prepare("SELECT * FROM agent_events WHERE id=?")
      .get(id);
  }
  tasks(limit = 100): AgentTask[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000)
      throw Error("Invalid limit");
    return (
      this.journal.db
        .prepare("SELECT * FROM agent_tasks ORDER BY rowid DESC LIMIT ?")
        .all(limit) as any[]
    ).map((t) => ({ schemaVersion: 1, ...t, goalOutcome: "unverified" }));
  }
  inspect(id: string) {
    const task = this.journal.db
      .prepare("SELECT * FROM agent_tasks WHERE id=?")
      .get(id) as Omit<AgentTask, "schemaVersion" | "goalOutcome"> | undefined;
    if (!task) throw Error("Task not found");
    const associations = this.journal.db
      .prepare(
        "SELECT a.*,c.previousRevisionId,c.currentRevisionId FROM agent_associations a JOIN changes c ON c.id=a.changeId WHERE taskId=? ORDER BY a.id",
      )
      .all(id) as any[];
    return {
      task: { schemaVersion: 1, ...task, goalOutcome: "unverified" },
      associationHistory: associations,
      associations: associations
        .filter(
          (a, index) =>
            !associations
              .slice(index + 1)
              .some((b) => b.changeId === a.changeId),
        )
        .map((a) => ({
          schemaVersion: 1,
          ...a,
          evidenceEventIds: JSON.parse(a.evidence),
          diff: this.journal.diff(a.changeId),
        })),
    };
  }
  ingest(event: AgentEvent, cursor: number, quality: BoundaryQuality) {
    const db = this.journal.db;
    if (this.event(event.id)) return false;
    const cutoff=this.journal.metadata('chatRetentionCutoff');
    if(event.kind==='task-start'&&cutoff&&Date.parse(event.occurredAt)<Date.parse(cutoff))return false;
    db.transaction(() => {
      const turnId=event.turnId;
      db.prepare(
        "INSERT INTO agent_events(id,installationId,sessionId,turnId,kind,cursor,receivedAt,quality,payload) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        event.id,
        event.installationId,
        event.sessionId,
        event.turnId,
        event.kind,
        cursor,
        new Date().toISOString(),
        quality,
        JSON.stringify(event),
      );
      const active = db
        .prepare(
          "SELECT t.* FROM agent_tasks t JOIN agent_events e ON e.id=t.startEventId WHERE json_extract(e.payload,'$.provider')=? AND t.sessionId IS ? AND t.state='active'",
        )
        .all(event.provider, event.sessionId) as AgentTask[];
      if (event.kind === "task-start" && event.sessionId) {
        // Native turn identity is shared by hooks and local session observation.
        const same=event.provider==='codex'&&turnId ? db.prepare("SELECT t.id FROM agent_tasks t JOIN agent_events e ON e.id=t.startEventId WHERE t.sessionId=? AND t.turnId=? AND json_extract(e.payload,'$.provider')='codex' LIMIT 1").get(event.sessionId,turnId) as {id:string}|undefined : undefined;
        if(same)return;
        // Missing a previous Stop is not completion. Keep the loss explicit.
        for (const t of active) {
          if (!event.turnId || !t.turnId || t.turnId === event.turnId) {
            db.prepare(
              "UPDATE agent_tasks SET state='incomplete',endCursor=?,boundaryQuality='missing' WHERE id=?",
            ).run(cursor, t.id);
          }
        }
        const taskId=randomUUID();
        db.prepare(
          "INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?,NULL,'active',?)",
        ).run(
          taskId,
          event.installationId,
          event.sessionId,
          turnId,
          event.id,
          null,
          (quality === "synchronized" || event.source === "codex-session-log")
            ? cursor
            : Number(
                (
                  db
                    .prepare(
                      "SELECT COALESCE(MAX(cursor),0) AS cursor FROM agent_events WHERE sequence < (SELECT sequence FROM agent_events WHERE id=?)",
                    )
                    .get(event.id) as any
                ).cursor,
              ),
          quality,
        );
      } else if (
        [
          "task-completed",
          "task-failed",
          "task-interrupted",
          "session-end",
        ].includes(event.kind)
      ) {
        const matches = active.filter((t) =>
          turnId ? t.turnId === turnId : true,
        );
        for (const t of matches) {
          const state =
            event.kind === "session-end" ? "incomplete" : event.kind.slice(5);
          const q =
            matches.length > 1
              ? "conflicting"
              : event.kind === "session-end"
                ? "missing"
                : ['synchronized','observed'].includes(t.boundaryQuality)
                  ? (['synchronized','observed'].includes(quality) ? (t.boundaryQuality==='observed'||quality==='observed'?'observed':quality) : quality)
                  : t.boundaryQuality;
          db.prepare(
            "UPDATE agent_tasks SET state=?,endEventId=?,endCursor=?,boundaryQuality=? WHERE id=?",
          ).run(state, event.id, cursor, q, t.id);
        }
      }
      this.associate(cursor, event);
    })();
    return true;
  }
  /** Append-only evidence. Temporal candidates never become journal authorship. */
  associate(cursor: number, event?: AgentEvent) {
    const db = this.journal.db;
    let floor = Number(this.journal.metadata("agentAssociationCursor") ?? 0);
    if (event?.kind === "task-start") {
      const task = db
        .prepare("SELECT startCursor FROM agent_tasks WHERE startEventId=?")
        .get(event.id) as { startCursor: number } | undefined;
      if (task) floor = Math.min(floor, task.startCursor);
    }
    const tasks = db
      .prepare("SELECT * FROM agent_tasks WHERE state='active' OR endCursor>=?")
      .all(floor) as AgentTask[];
    const insert = db.prepare(
      "INSERT OR IGNORE INTO agent_associations(taskId,changeId,attribution,evidence,basis) VALUES(?,?,?,?,?)",
    );
    for (const task of tasks) {
      const changes = db
        .prepare("SELECT * FROM changes WHERE id>? AND id<=?")
        .all(
          Math.max(task.startCursor, floor),
          task.endCursor ?? cursor,
        ) as any[];
      for (const c of changes) {
        const overlapping = tasks.filter(
          (t) => c.id > t.startCursor && c.id <= (t.endCursor ?? cursor),
        );
        insert.run(
          task.id,
          c.id,
          overlapping.length > 1 ? "ambiguous" : "unknown",
          event?.kind === "task-start" && overlapping.length > 1
            ? JSON.stringify([event.id])
            : "[]",
          overlapping.length > 1
            ? "overlapping-task-windows"
            : "observed-during-task; authorship-unknown",
        );
      }
    }
    // Exact Write evidence is supported; shell commands and patches remain unconfirmed.
    const posts =
      event?.kind === "tool-completed" ? [this.event(event.id)] : [];
    for (const post of posts) {
      const e = JSON.parse(post.payload) as AgentEvent;
      if (
        !e.toolId ||
        e.tool !== "Write" ||
        e.outcome !== "succeeded" ||
        post.quality !== "synchronized"
      )
        continue;
      const pres = (
        db
          .prepare(
            "SELECT * FROM agent_events WHERE installationId=? AND sessionId IS ? AND kind='tool-start' AND json_extract(payload,'$.toolId')=? AND sequence<? ORDER BY sequence DESC",
          )
          .all(e.installationId, e.sessionId, e.toolId, post.sequence) as any[]
      ).filter((p) => JSON.parse(p.payload).toolId === e.toolId);
      if (pres.length !== 1 || pres[0].quality !== "synchronized") continue;
      const pre = pres[0];
      for (const f of e.files) {
        if (!f.expectedAfterHash) continue;
        const changes = db
          .prepare(
            "SELECT c.*,r.hash FROM changes c LEFT JOIN revisions r ON r.id=c.currentRevisionId WHERE c.path=? AND c.id>? AND c.id<=?",
          )
          .all(f.path, pre.cursor, post.cursor) as any[];
        const matches = changes.filter((c) => c.hash === f.expectedAfterHash);
        if (matches.length !== 1) continue;
        const c = matches[0];
        const before = db
          .prepare("SELECT payload FROM agent_events WHERE id=?")
          .get(pre.id) as any;
        const preFile = (JSON.parse(before.payload) as AgentEvent).files.find(
          (x) => x.path === f.path,
        );
        if (!preFile || preFile.expectedAfterHash !== f.expectedAfterHash)
          continue;
        const eligible = tasks.filter(
          (t) =>
            t.installationId === e.installationId &&
            t.sessionId === e.sessionId &&
            (!e.turnId || t.turnId === e.turnId) &&
            c.id > t.startCursor &&
            c.id <= (t.endCursor ?? cursor),
        );
        for (const t of eligible) {
          const competitors = tasks.filter(
            (x) =>
              x.id !== t.id &&
              c.id > x.startCursor &&
              c.id <= (x.endCursor ?? cursor),
          );
          const attribution =
            changes.length !== 1 ||
            competitors.length ||
            eligible.length !== 1 ||
            t.boundaryQuality !== "synchronized"
              ? "conflicting"
              : "confirmed-operation";
          insert.run(
            t.id,
            c.id,
            attribution,
            JSON.stringify([pre.id, post.id]),
            attribution === "confirmed-operation"
              ? "authenticated-hook; unique-tool-id; synchronized-write; exact-content-hash; not-exclusive-human-authorship"
              : "intervening-revisions-or-concurrent-tasks",
          );
        }
      }
    }
    this.journal.setMetadata("agentAssociationCursor", String(cursor));
  }
  evidence(id: string) {
    const row = this.event(id);
    return row ? { ...row, payload: JSON.parse(row.payload) } : null;
  }
}
