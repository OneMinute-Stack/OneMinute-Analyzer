// Native hook: durable delivery, with bounded local capture if no collector responds.
import { normalize } from "./adapters.js";
import { deliver, readRegular } from "./delivery.js";
import type { Installation } from "./types.js";
async function main() {
  if (process.env.OMA_INTERNAL_CHAT === "1") return;
  const file = process.argv[2];
  if (!file) return;
  const install = JSON.parse(await readRegular(file)) as Installation;
  if (install.schemaVersion !== 1) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 2_000_000) return;
    chunks.push(bytes);
  }
  const raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const event = normalize(raw, install);
  const boundary =
    event.kind.startsWith("task-") || event.kind === "session-end";
  if (boundary) event.deadline = Date.now() + 1000;
  const receipt = await deliver(event, install, boundary ? 50 : 400);
  if (receipt.status === "queued" && boundary) {
    // Keep the original deadline: slow captures remain explicitly qualified as late.
    try {
      const { ChangeTracker } = await import("../changes/engine.js");
      const { AgentCollector } = await import("./collector.js");
      const tracker = await ChangeTracker.open(install.root);
      const collector = new AgentCollector(tracker);
      try {
        await collector.start({ oneShotEventId: event.id });
      } finally {
        await collector.close();
        await tracker.close();
      }
    } catch (error: any) {
      // Delivery already succeeded. A running collector owns this work.
      if (
        !["SQLITE_BUSY", "SQLITE_LOCKED"].includes(error.code) &&
        !/^Collector already running$/.test(error.message)
      )
        throw error;
    } finally {
      // If another collector won the lock, don't return while the signed event
      // still promises a synchronized boundary window.
      // A completed local capture already has an ACK; do not spend the rest of
      // the one-second deadline sleeping on every prompt and completion.
      while (Date.now() < event.deadline) {
        try {
          const ack = JSON.parse(
            await readRegular(
              `${install.root}/.oneminute/agents/acks/${event.id}.json`,
              4096,
            ),
          );
          if (ack.status === "committed") break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
}
// Even malformed input, unavailable disk or collector outage must not block coding.
const timeout = setTimeout(() => process.exit(0), 1200);
timeout.unref();
main()
  .catch(() => {
    process.stderr.write(
      "OMA: local event delivery unavailable; filesystem tracking is independent.\n",
    );
  })
  .finally(() => {
    clearTimeout(timeout);
    process.stdin.destroy();
  });
