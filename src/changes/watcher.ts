import { classifyFile } from "../file-policy.js";
import chokidar, { type FSWatcher } from "chokidar";
import path from "node:path";
import { relativePath } from "../inventory.js";
import type { EventAdapter } from "./types.js";

const unavailable = (error: Error) => /\b(?:EMFILE|ENFILE|ENOSPC|ENOSYS|ENOTSUP)\b/.test(`${(error as NodeJS.ErrnoException).code} ${error.message}`);
export class ChokidarAdapter implements EventAdapter {
  private watcher?: FSWatcher;
  private recovery?: Promise<void>;
  private stopping = false;
  constructor(private readonly report: (message: string) => void = console.warn) {}
  status() {
    return this.watcher ? {
      mode: this.watcher.options.usePolling ? "polling" as const : "native" as const,
      intervalMs: this.watcher.options.usePolling ? this.watcher.options.interval : undefined,
    } : undefined;
  }
  async start(root: string, onHint: (relativePath?: string) => void, onError: (error: Error) => void) {
    if (this.watcher) throw Error("Watcher already started");
    this.stopping = false;
    const install = async (polling: boolean, reason?: string) => {
      // Chokidar applies environment overrides after options and freezes them.
      // Normalize only during synchronous construction, then restore the environment.
      const oldInterval = process.env.CHOKIDAR_INTERVAL;
      const oldPolling = process.env.CHOKIDAR_USEPOLLING;
      const requested = Number.parseInt(oldInterval ?? "5000", 10);
      process.env.CHOKIDAR_INTERVAL = String(Number.isFinite(requested) ? Math.max(5000, requested) : 5000);
      if (polling) process.env.CHOKIDAR_USEPOLLING = "true";
      let watcher: FSWatcher;
      try {
        watcher = chokidar.watch(root, {
          ignoreInitial: true,
          followSymlinks: false,
          atomic: true,
          usePolling: polling,
          interval: 5000,
          binaryInterval: 5000,
          // Stat checks apply only to pending writes, never to idle source contents.
          awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
          ignored: (filename, stat) => {
            const file=relativePath(path.relative(root,filename));
            if(!file || path.basename(file)==='.gitignore') return false;
            return !classifyFile(file,stat?.isDirectory()).capture;
          },
        });
      } finally {
        if (oldInterval === undefined) delete process.env.CHOKIDAR_INTERVAL;
        else process.env.CHOKIDAR_INTERVAL = oldInterval;
        if (oldPolling === undefined) delete process.env.CHOKIDAR_USEPOLLING;
        else process.env.CHOKIDAR_USEPOLLING = oldPolling;
      }
      this.watcher = watcher;
      if (watcher.options.usePolling)
        this.report(`Filesystem polling fallback active (${reason ?? "platform or CHOKIDAR_USEPOLLING"}); metadata polling every ${watcher.options.interval}ms. Idle filesystem activity is expected.`);
      watcher.on("all", (event, filename) => {
        // File add notifications wait for stable writes; do not bypass that with addDir.
        if (event === "addDir") return;
        if (!this.stopping && this.watcher === watcher) onHint(relativePath(path.relative(root, filename)));
      });
      let ready = false;
      watcher.on("error", raw => {
        const error = raw instanceof Error ? raw : Error(String(raw));
        if (this.stopping || this.watcher !== watcher) return;
        if (ready) {
          onError(error);
          if (!watcher.options.usePolling && unavailable(error) && !this.recovery) {
            this.recovery = (async () => {
              await watcher.close();
              if (this.stopping) return;
              await install(true, error.message);
              if (!this.stopping) onHint(); // Recover the gap while the observer was unavailable.
            })().catch(onError).finally(() => { this.recovery = undefined; });
          }
        }
      });
      await new Promise<void>((resolve, reject) => {
        watcher.once("ready", () => { ready = true; watcher.removeListener("error", reject); resolve(); });
        watcher.once("error", reject);
      });
    };
    try { await install(false); }
    catch (raw) {
      const error = raw instanceof Error ? raw : Error(String(raw));
      const active = this.watcher as FSWatcher | undefined;
      const wasPolling = active?.options.usePolling;
      await active?.close();
      if (this.stopping || wasPolling || !unavailable(error)) throw error;
      await install(true, error.message);
    }
  }
  async close() {
    this.stopping = true;
    await this.watcher?.close();
    await this.recovery;
    this.watcher = undefined;
  }
}
