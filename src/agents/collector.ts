import { promises as fs } from "node:fs";
import path from "node:path";
import type { ChangeTracker } from "../changes/engine.js";
import { CodexSessions } from "./codex-sessions.js";
import { AgentStore } from "./store.js";
import {
  agentDirectory,
  authentic,
  durableWrite,
  readRegular,
  secureDirectory,
} from "./delivery.js";
import type { AgentEvent, Installation, BoundaryQuality } from "./types.js";
export class AgentCollector {
  readonly store: AgentStore;
  private timer?: NodeJS.Timeout;
  private lastCleanup = 0;
  private lastRetentionState?: string;
  private running?: Promise<void>;
  private lock?: Awaited<ReturnType<typeof fs.open>>;
  private readonly dir: string;
  private sessions?: CodexSessions;
  constructor(readonly tracker: ChangeTracker, private sessionOptions: {directory?:string;retainTitles?:boolean} = {}, private readonly manageHistory=true) {
    this.store = new AgentStore(tracker.journal);
    this.dir = agentDirectory(tracker.root);
    tracker.journal.db.exec(
      "CREATE TABLE IF NOT EXISTS agent_delivery_metrics(eventId TEXT PRIMARY KEY REFERENCES agent_events(id),captureMs REAL,associationMs REAL,deliveryMs REAL)",
    );
  }
  async start(options: {oneShotEventId?: string} = {}) {
    await secureDirectory(path.join(this.dir, "inbox"));
    await secureDirectory(path.join(this.dir, "acks"));
    const lockfile = path.join(this.dir, "collector.lock");
    try {
      this.lock = await fs.open(lockfile, "wx", 0o600);
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try {
        const pid = Number(await readRegular(lockfile, 32));
        if (!Number.isInteger(pid) || pid < 1)
          throw Error("Invalid collector lock");
        process.kill(pid, 0);
      } catch (err: any) {
        if (err.code === "ESRCH") stale = true;
        else
          throw Error(
            "Another collector may be running; inspect collector.lock",
          );
      }
      if (!stale) throw Error("Collector already running");
      await fs.unlink(lockfile);
      this.lock = await fs.open(lockfile, "wx", 0o600);
    }
    await this.lock.writeFile(String(process.pid));
    await this.lock.sync();
    // A restart does not invalidate persisted boundary snapshots. Intermediate
    // edits may be missed, but a subsequent end snapshot still establishes net state.
    if(options.oneShotEventId){await this.consume(options.oneShotEventId);return;}
    const {migrateAgentUsage}=await import('../project-usage.js');
    await migrateAgentUsage(this.tracker.journal,path.join(this.tracker.root,'.oneminute/change-explanations'));
    const {installations}=await import('./setup.js');
    const installed=await installations(this.tracker.root);
    this.sessions=new CodexSessions(this.tracker.journal,this.tracker.root,(event,quality)=>this.captureSessionEvent(event,quality),{...this.sessionOptions,retainTitles:this.sessionOptions.retainTitles??(installed.find(i=>i.provider==='codex')?.retainPromptTitle ?? true)});
    await this.drain();
    this.timer = setInterval(() => {
      void this.drain().catch(() => {});
    }, 50);
  }
  drain() {
    return (
      this.running ??
      (this.running = this.consume().finally(() => {
        this.running = undefined;
      }))
    );
  }
  private async consume(onlyEventId?:string) {
    const inbox = path.join(this.dir, "inbox");
    for (const name of (await fs.readdir(inbox))
      .filter((n) => /^\d+-[a-f0-9-]+\.json$/.test(n))
      .filter((n) => !onlyEventId || n.endsWith(`-${onlyEventId}.json`))
      .sort()
      .slice(0, 128)) {
      const file = path.join(inbox, name);
      let event: AgentEvent;
      try {
        const envelope = JSON.parse(await readRegular(file));
        event = envelope.event;
        if (
          event.schemaVersion !== 1 ||
          !/^[a-f0-9-]{36}$/.test(event.id) ||
          !/^[a-f0-9-]{36}$/.test(event.installationId)
        )
          throw Error("Invalid envelope");
        const installation = JSON.parse(
          await readRegular(
            path.join(this.dir, `${event.installationId}.json`),
          ),
        ) as Installation;
        if (
          installation.root !== this.tracker.root ||
          !authentic(event, envelope.signature, installation.secret)
        )
          throw Error("Unauthenticated event");
      } catch {
        await fs.rm(file, { force: true });
        continue;
      } // Never log rejected payloads.
      const existing = this.store.event(event.id);
      let quality: BoundaryQuality = existing?.quality ?? "late";
      const start = performance.now();
      if (!existing) {
        const boundary =
          event.kind.startsWith("task-") || event.kind === "session-end";
        const capture = boundary
          ? await this.tracker.scan("manual")
          : event.files.length
            ? await this.tracker.capturePaths(event.files.map((f) => f.path))
            : undefined;
        quality = capture?.warnings.length
          ? "missing"
          : Date.now() <= event.deadline
            ? "synchronized"
            : "late";
        const captureMs = performance.now() - start;
        await this.tracker.serialized(() =>
          this.tracker.journal.db.transaction(() => {
            const associationStart = performance.now();
            const cursor = Number(
              (
                this.tracker.journal.db
                  .prepare("SELECT COALESCE(MAX(id),0) AS id FROM changes")
                  .get() as any
              ).id,
            );
            if(!this.store.ingest(event, cursor, quality))return;
            if (boundary && capture) {
              const observation = this.tracker.journal.db
                .prepare("SELECT changeCursor FROM observations WHERE id=?")
                .get(capture.observationId) as { changeCursor: number };
              this.tracker.journal.db
                .prepare("INSERT OR IGNORE INTO event_snapshots VALUES(?,?,?)")
                .run(
                  event.id,
                  capture.observationId,
                  observation.changeCursor === cursor &&
                    (
                      this.tracker.journal.db
                        .prepare("SELECT MAX(id) AS id FROM observations")
                        .get() as { id: number }
                    ).id === capture.observationId
                    ? quality
                    : "conflicting",
                );
            }
            this.tracker.journal.db
              .prepare(
                "INSERT OR IGNORE INTO agent_delivery_metrics VALUES(?,?,?,?)",
              )
              .run(
                event.id,
                captureMs,
                performance.now() - associationStart,
                Date.now() - Date.parse(event.occurredAt),
              );
          })(),
        );
      }
      await durableWrite(
        path.join(this.dir, "acks", `${event.id}.json`),
        JSON.stringify({
          id: event.id,
          status: "committed",
          synchronized: quality === "synchronized",
          quality,
          syncMs: performance.now() - start,
        }),
      );
      await fs.rm(file, { force: true });
      if(event.kind.startsWith('task-')){
        const task=this.tracker.journal.db.prepare('SELECT id FROM agent_tasks WHERE startEventId=? OR endEventId=?').get(event.id,event.id) as {id:string}|undefined;
        if(task){try{const {captureAgentUsage}=await import('./usage.js');await captureAgentUsage(this.tracker.journal,this.tracker.root,task.id);}catch{/* Usage cannot block change capture. */}}
      }
    }
    await this.sessions?.poll();
    // Associate watcher-only changes, including developer edits, without scanning files again.
    await this.tracker.serialized(() => {
      const cursor = Number(
        (
          this.tracker.journal.db
            .prepare("SELECT COALESCE(MAX(id),0) AS id FROM changes")
            .get() as any
        ).id,
      );
      const prior = Number(
        this.tracker.journal.metadata("agentAssociationCursor") ?? -1,
      );
      if (cursor !== prior)
        this.tracker.journal.db.transaction(() => {
          this.store.associate(cursor);
          this.tracker.journal.setMetadata(
            "agentAssociationCursor",
            String(cursor),
          );
        })();
    });
    // ACKs are transport receipts; retained SQLite events provide deduplication.
    if (Date.now() - this.lastCleanup < 60_000) return;
    this.lastCleanup = Date.now();
    for (const name of await fs.readdir(path.join(this.dir, "acks"))) {
      const file = path.join(this.dir, "acks", name);
      if (Date.now() - (await fs.lstat(file)).mtimeMs > 60_000)
        await fs.rm(file, { force: true });

    }
    // Reuse the same serialized retention path for headless collectors. Run after
    // acknowledgements, at most once a minute; never add work to one-shot hooks.
    if (this.sessions && this.manageHistory) {
      try {
        const db=this.tracker.journal.db;
        const state=JSON.stringify([new Date().toISOString().slice(0,10),
          db.prepare('SELECT MAX(id) id FROM observations').get(),
          db.prepare('SELECT MAX(sequence) sequence FROM agent_events').get()]);
        if(state===this.lastRetentionState)return;
        const {pruneChats}=await import('./retention.js');
        await this.tracker.serialized(()=>pruneChats(this.tracker.journal.filename,path.join(this.tracker.root,'.oneminute/change-explanations')));
        this.lastRetentionState=state;
      } catch (error) {
        this.tracker.journal.setMetadata('historyRetentionError',String(error).slice(0,500));
      }
    }
  }
  private async captureSessionEvent(event:AgentEvent,quality:BoundaryQuality){
    if(this.store.event(event.id))return;
    const capture=await this.tracker.scan('manual');
    if(capture.warnings.length)quality='missing';
    await this.tracker.serialized(()=>this.tracker.journal.db.transaction(()=>{
      const cursor=Number((this.tracker.journal.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM changes').get() as {id:number}).id);
      if(!this.store.ingest(event,cursor,quality))return;
      const observation=this.tracker.journal.db.prepare('SELECT changeCursor FROM observations WHERE id=?').get(capture.observationId) as {changeCursor:number};
      this.tracker.journal.db.prepare('INSERT OR IGNORE INTO event_snapshots VALUES(?,?,?)').run(event.id,capture.observationId,observation.changeCursor===cursor?quality:'conflicting');
    })());
  }
  async close() {
    clearInterval(this.timer);
    await this.running;
    if (this.lock) {
      await this.lock.close();
      await fs.rm(path.join(this.dir, "collector.lock"), { force: true });
      this.lock = undefined;
    }
  }
}
