import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Stored } from "./types.js";

export function canonical(value: unknown): string {
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  )
    throw Error("Non-JSON record");
  if (typeof value === "number" && !Number.isFinite(value))
    throw Error("Non-finite record");
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
export const digest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");
const kinds = new Set([
  "evidence",
  "finding",
  "plan",
  "approval",
  "reservation",
  "completion",
]);

// Immutable content-addressed records. One writer per directory; no automatic stale-lock removal.
export class Store {
  constructor(readonly directory: string) {}
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.directory, { recursive: true });
    const lock = path.join(this.directory, ".writer-lock");
    const handle = await fs.open(lock, "wx");
    try {
      return await fn();
    } finally {
      await handle.close();
      await fs.unlink(lock);
    }
  }
  async put<T>(kind: string, data: T): Promise<Stored<T>> {
    if (!kinds.has(kind)) throw Error("Unknown record kind");
    const payload = { recordVersion: 1 as const, kind, data };
    const record = { id: kind + "-" + digest(payload), ...payload };
    const dir = path.join(this.directory, kind);
    await fs.mkdir(dir, { recursive: true });
    const destination = path.join(dir, record.id + ".json");
    try {
      await fs.writeFile(destination, canonical(record), {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
      await this.get<T>(record.id);
    }
    return record;
  }
  async get<T>(id: string): Promise<Stored<T>> {
    const match =
      /^(evidence|finding|plan|approval|reservation|completion)-[a-f0-9]{64}$/.exec(
        id,
      );
    if (!match) throw Error("Invalid record ID");
    const record = JSON.parse(
      await fs.readFile(
        path.join(this.directory, match[1], id + ".json"),
        "utf8",
      ),
    );
    const { id: actual, ...payload } = record;
    if (
      actual !== id ||
      id !== payload.kind + "-" + digest(payload) ||
      payload.recordVersion !== 1
    )
      throw Error("Record integrity failure");
    return record;
  }
  async list<T>(kind: string): Promise<Stored<T>[]> {
    if (!kinds.has(kind)) throw Error("Unknown record kind");
    let names: string[];
    try {
      names = await fs.readdir(path.join(this.directory, kind));
    } catch (error: any) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return Promise.all(
      names
        .filter((n) => n.endsWith(".json"))
        .sort()
        .map((n) => this.get<T>(n.slice(0, -5))),
    );
  }
}
