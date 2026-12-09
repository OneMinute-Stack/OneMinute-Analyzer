import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AgentEvent, Installation } from "./types.js";
export const agentDirectory = (root: string) =>
  path.join(root, ".oneminute", "agents");
export async function secureDirectory(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(dir)) !== path.resolve(dir))
    throw Error("Agent storage must not contain symlinks");
}
export async function readRegular(file: string, max = 65536) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size > max ||
      (await fs.lstat(file)).isSymbolicLink()
    )
      throw Error("Invalid agent file");
    const buffer = Buffer.alloc(max + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > max) throw Error("Agent payload too large");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}
export async function durableWrite(file: string, text: string) {
  const temp = `${file}.${process.pid}.tmp`;
  const h = await fs.open(temp, "wx", 0o600);
  try {
    await h.writeFile(text);
    await h.sync();
  } finally {
    await h.close();
  }
  try {
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
  // Directory fsync is not available on every platform; data fsync above is mandatory.
  try {
    const d = await fs.open(path.dirname(file), "r");
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch (e: any) {
    if (!["EINVAL", "EPERM", "EISDIR", "EACCES"].includes(e.code)) throw e;
  }
}
export const sign = (event: AgentEvent, secret: string) =>
  createHmac("sha256", secret).update(JSON.stringify(event)).digest("hex");
export function authentic(
  event: AgentEvent,
  signature: unknown,
  secret: string,
) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature))
    return false;
  return timingSafeEqual(
    Buffer.from(signature, "hex"),
    Buffer.from(sign(event, secret), "hex"),
  );
}
/** Retrying the same event ID is idempotent. Separate invocations receive separate IDs. */
export async function deliver(
  event: AgentEvent,
  install: Installation,
  waitMs = 400,
) {
  const dir = agentDirectory(install.root),
    inbox = path.join(dir, "inbox");
  await secureDirectory(inbox);
  const file = path.join(
    inbox,
    `${event.occurredAt.replace(/\D/g, "")}-${event.id}.json`,
  );
  const body = JSON.stringify({
    event,
    signature: sign(event, install.secret),
  });
  if (Buffer.byteLength(body) > 65536)
    throw Error("Normalized event exceeds bound");
  // Atomic quota reservation prevents concurrent hook processes exceeding the queue bound.
  const lock = path.join(dir, "delivery.lock");
  let handle;
  for (let i = 0; i < 5; i++) {
    try {
      handle = await fs.open(lock, "wx", 0o600);
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - (await fs.stat(lock)).mtimeMs > 5000)
          await fs.unlink(lock);
      } catch {}
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  if (!handle) throw Error("Delivery busy; independent journal remains active");
  try {
    if ((await fs.readdir(inbox)).length >= 2048)
      throw Error("Local event queue full");
    await durableWrite(file, body);
  } finally {
    await handle.close();
    await fs.rm(lock, { force: true });
  }
  const end = Date.now() + Math.min(400, Math.max(0, waitMs));
  const ack = path.join(dir, "acks", `${event.id}.json`);
  while (Date.now() < end) {
    try {
      return JSON.parse(await readRegular(ack, 4096));
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return { id: event.id, status: "queued", synchronized: false };
}
