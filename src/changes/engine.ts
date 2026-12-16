import {removeLegacyKnowledge} from '../../scripts/cleanup-legacy-knowledge.mjs';
import {FILE_POLICY_VERSION} from '../file-policy.js';
import { NativeProjectIndex } from "../project-engine/store.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { inventoryProject, relativePath } from "../inventory.js";
import { ChangeJournal, type State } from "./store.js";
import { recordSnapshot } from "./snapshots.js";
import { captureFile } from "./capture.js";
import { ChokidarAdapter } from "./watcher.js";
import type {
  Change,
  ChangeType,
  EventAdapter,
  ObservationReason,
  ScanResult,
  TrackingOptions,
} from "./types.js";

const POLICY = "tracking-v1";
function inScopes(file: string, scopes: Set<string>) {
  let current = file;
  while (current) {
    if (scopes.has(current)) return true;
    const slash = current.lastIndexOf("/");
    current = slash < 0 ? "" : current.slice(0, slash);
  }
  return scopes.has("");
}
interface Captured {
  path: string;
  hash: string;
  identity: string;
  observedAt: string;
}
export class ChangeTracker {
  readonly journal: ChangeJournal;
  private tail: Promise<unknown> = Promise.resolve();
  private dirty = new Set<string>();
  private fullPending = false;
  private timer?: NodeJS.Timeout;
  private interval?: NodeJS.Timeout;
  private recoveryTimer?: NodeJS.Timeout;
  private recoveryAttempt = 0;
  private recoverySources = false;
  private adapter?: EventAdapter;
  private watching = false;
  private draining = false;
  private closed = false;
  private closing?: Promise<void>;
  private readonly maxBytes: number;
  private graph?: NativeProjectIndex;
  private graphTimer?: NodeJS.Timeout;
  private graphMaxTimer?: NodeJS.Timeout;
  private graphRetry = false;
  private graphIgnoreInputs = new Map<string, string | null>();
  private graphFlush?: Promise<Awaited<ReturnType<NativeProjectIndex["refresh"]>>>;
  private graphPending = false;
  private markGraph(state: string, error?: string) {
    this.journal.setMetadata("nativeGraphMaintenance", JSON.stringify({state, error, pid: process.pid, updatedAt:new Date().toISOString()}));
  }
  async graphStatus() { return this.graph?.status(); }
  private scheduleGraph() {
    if (!this.graph || this.closed) return;
    this.graphPending = true;
    if (!this.watching) return;
    if (!this.graphFlush) this.markGraph("pending");
    clearTimeout(this.graphTimer);
    const run = () => {
      void this.flushGraph().catch(error => this.warn(`Graph update failed: ${String(error)}; reconciliation will retry`));
    };
    // Revision capture retains its own short batching interval. Only graph work
    // waits for quiet; the independent deadline prevents starvation during edits.
    this.graphTimer = setTimeout(run, 3_000);
    this.graphMaxTimer ??= setTimeout(run, 15_000);
  }
  /** Shares the tracker's serialization with source capture; no additional watcher. */
  flushGraph() {
    if (!this.graph) return Promise.reject(Error("Graph maintenance has not started"));
    clearTimeout(this.graphTimer); this.graphTimer = undefined;
    clearTimeout(this.graphMaxTimer); this.graphMaxTimer = undefined;
    if (this.graphFlush) return this.graphFlush;
    this.graphFlush = this.serialized(async () => {
      this.graphPending = false;
      this.graphRetry = false;
      this.markGraph("updating");
      try {
        const result = await this.graph!.refresh();
        this.markGraph("current");
        if (!this.recoverySources) this.resetRecovery();
        return result;
      } catch (error) {
        this.graphRetry = true;
        this.markGraph("error", String(error));
        this.queueRecovery(false);
        throw error;
      }
    }).finally(() => {
      this.graphFlush = undefined;
      if (this.graphPending && this.watching) this.scheduleGraph();
    });
    return this.graphFlush;
  }
  private resetRecovery() {
    this.recoveryAttempt = 0;
    this.recoverySources = false;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }
  /** Failure-triggered, bounded backoff; never a recurring idle scan. */
  private queueRecovery(sources = true) {
    if (!this.watching || this.closed) return;
    this.recoverySources ||= sources;
    if (this.recoveryTimer) return;
    const delay = [1_000, 5_000, 30_000][this.recoveryAttempt++];
    if (delay === undefined) {
      this.warn("Automatic recovery attempts exhausted; monitoring continues, but run changes scan or restart OMA to reconcile missed changes.");
      return;
    }
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (this.recoverySources) {
        this.recoverySources = false;
        this.hint();
      } else if (this.graphRetry) {
        void this.flushGraph().catch(error => this.warn(`Graph recovery failed: ${String(error)}`));
      }
    }, delay);
  }
  private constructor(
    readonly root: string,
    readonly databasePath: string,
    private options: TrackingOptions,
  ) {
    this.journal = new ChangeJournal(databasePath, false);
    this.maxBytes = options.maxFileBytes ?? 2_000_000;
  }
  static async open(directory: string, options: TrackingOptions = {}) {
    for (const [name, value] of Object.entries({
      maxFileBytes: options.maxFileBytes ?? 2_000_000,
      settleMs: options.settleMs ?? 60,
      reconcileMs: options.reconcileMs ?? 0,
    }))
      if (
        !Number.isSafeInteger(value) ||
        value < (name === "reconcileMs" ? 0 : 1) ||
        value > (name === "maxFileBytes" ? 256_000_000 : 2_147_483_647)
      )
        throw Error(`Invalid ${name}`);
    const root = await fs.realpath(directory);
    await removeLegacyKnowledge(root);
    if (!(await fs.stat(root)).isDirectory())
      throw Error("Project path must be a directory");
    const filename = path.resolve(
      options.databasePath ?? path.join(root, ".oneminute", "changes.sqlite"),
    );
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    if ((await fs.realpath(path.dirname(filename))) !== path.dirname(filename))
      throw Error("Database directory must not contain symlinks");
    try {
      if (!(await fs.lstat(filename)).isFile())
        throw Error("Database must be a regular file");
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    const tracker = new ChangeTracker(root, filename, options);
    try {
      tracker.journal.db.exec("BEGIN IMMEDIATE");
      const storedRoot = tracker.journal.metadata("root");
      if (storedRoot && storedRoot !== root)
        throw Error("Database belongs to a different project");
      const policy = `${POLICY}:${tracker.maxBytes}`;
      if (
        tracker.journal.metadata("policy") &&
        tracker.journal.metadata("policy") !== policy
      )
        throw Error(
          "Tracking policy differs from stored baseline; use a separate database",
        );
      if (
        tracker.journal.metadata("schema") &&
        tracker.journal.metadata("schema") !== "1"
      )
        throw Error("Unsupported change journal schema");
      tracker.journal.setMetadata("filePolicy", FILE_POLICY_VERSION);
      tracker.journal.setMetadata("root", root);
      tracker.journal.setMetadata("policy", policy);
      tracker.journal.setMetadata("schema", "1");
      tracker.journal.db.exec("COMMIT");
      await fs.chmod(filename, 0o600);
      return tracker;
    } catch (error) {
      if (tracker.journal.db.inTransaction) tracker.journal.db.exec("ROLLBACK");
      tracker.journal.close();
      throw error;
    }
  }
  /** Full content reconciliation by default; hints only narrow reads, never decide changes. */
  scan(
    reason: ObservationReason = "manual",
    hints?: string[],
    targeted = false,
  ): Promise<ScanResult> {
    if (this.closed) return Promise.reject(Error("Tracker is closed"));
    const task = this.tail.then(() =>
      this.scanInternal(reason, hints, targeted),
    );
    this.tail = task.catch(() => {});
    return task;
  }
  /** Traverse only requested paths and their ancestors, using shared ignore rules. */
  capturePaths(paths: string[]) {
    const safe = [...new Set(paths)].filter(
      (p) =>
        p &&
        !path.isAbsolute(p) &&
        !p.split(/[\\/]/).some((s) => s === ".." || s === "."),
    );
    if (!safe.length || safe.length > 128)
      return Promise.reject(Error("Invalid capture paths"));
    return this.scan("filesystem", safe, true);
  }
  async serialized<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) throw Error("Tracker is closed");
    const task = this.tail.then(operation);
    this.tail = task.catch(() => {});
    return task;
  }
  async committedCursor() {
    await this.tail;
    return Number(
      (
        this.journal.db
          .prepare("SELECT COALESCE(MAX(id),0) AS id FROM changes")
          .get() as { id: number }
      ).id,
    );
  }
  private async scanInternal(
    reason: ObservationReason,
    hints?: string[],
    targeted = false,
  ): Promise<ScanResult> {
    const start = performance.now(),
      db = this.journal.db;
    const warnings: string[] = [],
      changes: Change[] = [];
    let observationId = 0;
    let graphInputsChanged = false;
    const ignoreInputs = new Map(this.graphIgnoreInputs);
    let retryCapture = false;
    const failed: string[] = [],
      refreshed: string[] = [];
    let captured = 0,
      baselineCreated = false,
      files = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      baselineCreated = !this.journal.metadata("baselineAt");
      if (!db.prepare("SELECT 1 FROM observations LIMIT 1").get()) {
        hints = undefined;
        targeted = false;
      }
      const relativeDb = relativePath(
        path.relative(this.root, this.databasePath),
      );
      if (targeted && baselineCreated)
        throw Error("Initialize baseline before targeted capture");
      const inventory = await inventoryProject(this.root, {
        profile: "tracking",
        onIgnoreFile: this.graph ? (file, content) => {
          if (ignoreInputs.get(file) !== content && (ignoreInputs.has(file) || content !== null))
            graphInputsChanged = true;
          ignoreInputs.set(file, content);
        } : undefined,
        paths: targeted ? hints : undefined,
        exclude: [
          relativeDb,
          relativeDb + "-wal",
          relativeDb + "-shm",
          relativeDb + "-journal",
        ],
      });
      warnings.push(...inventory.warnings);
      retryCapture ||= inventory.unavailable.length > 0;
      if (baselineCreated && inventory.unavailable.length)
        throw Error(
          "Cannot initialize baseline with unreadable directories or ignore rules",
        );
      files = inventory.files.length;
      const state = new Map(
        (db.prepare("SELECT * FROM files").all() as State[]).map((row) => [
          row.path,
          row,
        ]),
      );
      const listed = new Set(inventory.files);
      const updates: Captured[] = [],
        deleted: State[] = [];
      const excludedScopes = new Set(inventory.excluded),
        unavailableScopes = new Set(inventory.unavailable);
      const hintedScopes = hints ? new Set(hints) : undefined;
      const scoped = (file: string) => !inScopes(file, excludedScopes);
      const unavailable = (file: string) => inScopes(file, unavailableScopes);
      const upsert = db.prepare(
        "INSERT OR REPLACE INTO files (path, revision, hash, identity, scoped, initialized) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const newRevision = db.prepare(
        "INSERT INTO revisions (path, hash, previousRevisionId, observedAt) VALUES (?, ?, ?, ?)",
      );
      const addChange = db.prepare(
        "INSERT INTO changes (path, previousPath, type, previousRevisionId, currentRevisionId, observedAt, reason, attribution, renameBasis) VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', ?)",
      );
      const record = (
        type: ChangeType,
        old: State | undefined,
        next: Captured | undefined,
      ) => {
        const previousRevisionId = old?.revision ?? null;
        const observedAt = next?.observedAt ?? new Date().toISOString();
        const currentRevisionId = next
          ? Number(
              newRevision.run(
                next.path,
                next.hash,
                previousRevisionId,
                observedAt,
              ).lastInsertRowid,
            )
          : null;
        const file = next?.path ?? old!.path;
        if (old && old.path !== file)
          upsert.run(old.path, null, null, null, 1, 1);
        upsert.run(
          file,
          currentRevisionId,
          next?.hash ?? null,
          next?.identity ?? null,
          1,
          1,
        );
        const id = Number(
          addChange.run(
            file,
            old?.path ?? null,
            type,
            previousRevisionId,
            currentRevisionId,
            observedAt,
            reason,
            type === "renamed" ? "same-identity-and-content" : null,
          ).lastInsertRowid,
        );
        changes.push(this.journal.change(id));
      };
      for (const file of inventory.files) {
        const old = state.get(file);
        const shouldRead =
          baselineCreated ||
          !hints ||
          !old?.revision ||
          !old.scoped ||
          inScopes(file, hintedScopes!);
        if (!shouldRead) continue;
        let capture: Awaited<ReturnType<typeof captureFile>>;
        try {
          capture = await captureFile(this.root, file, this.maxBytes);
        } catch (error: any) {
          if(error.code==='FILE_EXCLUDED') {
            inventory.excluded.push(file); excludedScopes.add(file); listed.delete(file);
            continue;
          }
          failed.push(file);
          // Permanent size/policy exclusions do not justify repeated reads.
          if (!String(error.message).includes("capture limit") && !String(error.message).includes("Symlink"))
            retryCapture = true;
          warnings.push(
            `Not captured: ${file} (${error.code ?? error.message})`,
          );
          if (baselineCreated) upsert.run(file, null, null, null, 1, 0);
          continue;
        }
        {
          captured++;
          refreshed.push(file);
          const next = {
            path: file,
            hash: this.journal.storeContent(capture.bytes),
            identity: capture.identity,
            observedAt: capture.observedAt,
          };
          if (old?.hash !== next.hash || !old.scoped) graphInputsChanged = true;
          if (baselineCreated || (old && (!old.initialized || !old.scoped))) {
            const id = Number(
              newRevision.run(
                file,
                next.hash,
                old?.revision ?? null,
                next.observedAt,
              ).lastInsertRowid,
            );
            upsert.run(file, id, next.hash, next.identity, 1, 1);
          } else if (old?.hash === next.hash) {
            upsert.run(file, old.revision, old.hash, next.identity, 1, 1);
          } else updates.push(next);
        }
      }
      for (const old of state.values()) {
        if (targeted && !inScopes(old.path, hintedScopes!)) continue;
        if (listed.has(old.path) || unavailable(old.path)) continue;
        if (old.scoped && (!scoped(old.path) || old.revision !== null)) graphInputsChanged = true;
        if (!scoped(old.path)) {
          if (old.scoped)
            warnings.push(
              `Tracking scope excluded: ${old.path}; retained history`,
            );
          db.prepare("UPDATE files SET scoped=0 WHERE path=?").run(old.path);
        } else if (old.scoped && old.revision !== null) deleted.push(old);
      }
      // Conservative inferred moves: unique inode/birth identity AND byte-identical contents.
      const key = (row: { hash: string | null; identity: string | null }) =>
        `${row.identity}|${row.hash}`;
      const creates = updates.filter((next) => !state.get(next.path)?.revision);
      const paired = new Set<string>();
      const createsByKey = new Map<string, Captured[]>(),
        deletionCounts = new Map<string, number>();
      for (const next of creates) {
        const k = key(next);
        createsByKey.set(k, [...(createsByKey.get(k) ?? []), next]);
      }
      for (const old of deleted) {
        const k = key(old);
        deletionCounts.set(k, (deletionCounts.get(k) ?? 0) + 1);
      }
      for (const old of deleted) {
        const matches = createsByKey.get(key(old)) ?? [];
        if (
          old.identity &&
          !old.identity.split(":").slice(1).includes("0") &&
          matches.length === 1 &&
          deletionCounts.get(key(old)) === 1
        ) {
          record("renamed", old, matches[0]);
          paired.add(old.path);
          paired.add(matches[0].path);
        }
      }
      for (const next of updates.sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      )) {
        if (paired.has(next.path)) continue;
        const old = state.get(next.path);
        record(old?.revision ? "modified" : "created", old, next);
      }
      for (const old of deleted)
        if (!paired.has(old.path)) record("deleted", old, undefined);
      if (baselineCreated)
        this.journal.setMetadata("baselineAt", new Date().toISOString());
      this.journal.setMetadata(
        "lastScan",
        JSON.stringify({
          reason,
          observedAt: new Date().toISOString(),
          warnings,
          files,
          captured,
        }),
      );
      observationId = recordSnapshot(this.journal, {
        full: !hints,
        warnings,
        excluded: inventory.excluded,
        unavailable: inventory.unavailable,
        failed,
        refreshed,
        changes: changes.map((c) => c.id),
      });
      db.exec("COMMIT");
    } catch (error) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw error;
    }
    this.graphIgnoreInputs = ignoreInputs;
    if (retryCapture) this.queueRecovery();
    else if (!hints && !failed.length && !this.graphRetry) this.resetRecovery();
    if (graphInputsChanged || (this.graphRetry && !hints)) this.scheduleGraph();
    for (const warning of warnings) this.warn(warning);
    if (changes.length) {
      try {
        this.options.onChanges?.(changes);
      } catch (error) {
        this.warn(`Change subscriber failed: ${String(error)}`);
      }
    }
    return {
      observationId,
      baselineCreated,
      changes,
      warnings,
      files,
      captured,
      durationMs: performance.now() - start,
    };
  }
  private warn(message: string) {
    try {
      this.options.onWarning?.(message);
    } catch {
      /* User callbacks cannot affect durability. */
    }
  }
  /** Public event injection point for adapters/tests. Undefined requests reconciliation. */
  hint(file?: string) {
    if (this.closed) return;
    if (file !== undefined) {
      const full = path.resolve(this.root, file);
      if (
        [
          this.databasePath,
          this.databasePath + "-wal",
          this.databasePath + "-shm",
          this.databasePath + "-journal",
        ].includes(full)
      )
        return;
    }
    if (
      file === undefined ||
      path.posix.basename(file) === ".gitignore" ||
      this.dirty.size >= 10_000
    ) {
      this.fullPending = true;
      this.dirty.clear();
    } else if (!this.fullPending) this.dirty.add(file);
    this.schedule();
  }
  private schedule() {
    if (!this.watching || this.draining || this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.options.settleMs ?? 60);
  }
  private async drain() {
    if (this.draining || this.closed) return;
    this.draining = true;
    const full = this.fullPending,
      hints = [...this.dirty];
    this.fullPending = false;
    this.dirty.clear();
    try {
      await this.scan(
        full ? "recovery" : "filesystem",
        full ? undefined : hints,
        !full,
      );
    } catch (error) {
      this.warn(
        `Scan failed: ${String(error)}; bounded recovery will retry`,
      );
      this.queueRecovery();
    } finally {
      this.draining = false;
      if (this.fullPending || this.dirty.size) this.schedule();
    }
  }
  async start(): Promise<ScanResult> {
    if (this.closed || this.adapter)
      throw Error("Tracker is closed or already watching");
    this.graph = new NativeProjectIndex(this.journal, this.root);
    this.adapter = this.options.adapter ?? new ChokidarAdapter(message => this.options.onWarning ? this.warn(message) : console.warn(message));
    try {
      await this.adapter.start(
        this.root,
        (file) => this.hint(file),
        (error) => {
          this.warn(`Watcher error: ${error.message}`);
          this.hint();
        },
      );
      const result = await this.scan("startup");
      // Watches precede the baseline; drain events during capture before returning ready.
      if (this.fullPending || this.dirty.size) {
        const full = this.fullPending, hints = [...this.dirty];
        this.fullPending = false;
        this.dirty.clear();
        await this.scan("recovery", full ? undefined : hints, !full);
      }
      await this.flushGraph();
      this.watching = true;
      if (this.fullPending || this.dirty.size) this.schedule();
      if (this.options.reconcileMs) {
        this.warn(`Optional full-project reconciliation enabled every ${this.options.reconcileMs}ms; this reads source contents even when idle.`);
        this.interval = setInterval(() => this.hint(), this.options.reconcileMs);
      }
      return result;
    } catch (error) {
      await this.adapter.close();
      this.adapter = undefined;
      this.graph?.close(); this.graph = undefined;
      throw error;
    }
  }
  close(): Promise<void> {
    return this.closing ??= this.closeInternal();
  }
  private async closeInternal() {
    if (this.closed) return;
    this.watching = false;
    clearTimeout(this.timer);
    clearInterval(this.interval);
    clearTimeout(this.recoveryTimer);
    clearTimeout(this.graphTimer);
    clearTimeout(this.graphMaxTimer);
    try {
      await this.adapter?.close();
      await this.tail;
      // Persist pending notifications before a normal shutdown.
      if (this.fullPending || this.dirty.size) await this.scan("recovery");
      if (this.graph && (this.graphPending || this.graphRetry)) await this.flushGraph();
    } finally {
      clearTimeout(this.graphTimer);
      clearTimeout(this.graphMaxTimer);
      if (this.graph) this.markGraph("stopped");
      this.graph?.close();
      this.closed = true;
      this.journal.close();
    }
  }
}
