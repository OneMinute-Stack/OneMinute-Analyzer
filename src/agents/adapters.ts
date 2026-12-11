import path from "node:path";
import { realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentEvent,
  Capabilities,
  EventKind,
  Installation,
  Provider,
} from "./types.js";
export function capabilities(
  provider: Provider,
  version: string,
): Capabilities {
  const legacy = provider === "claude" && version === "1.0.51";
  const codex = provider === "codex" && version === "0.164.0";
  const currentCodex = provider === "codex" && ["0.172.0", "0.171.0-alpha.13"].includes(version);
  const testedCodex = provider === 'codex' && version === '0.172.0';
  const modern = provider === "claude" && version === "2.1.332";
  return {
    profile: legacy
      ? "claude-legacy"
      : codex
        ? "codex-0.164"
        : currentCodex
          ? "codex-native"
          : modern
          ? "claude-modern"
          : "unsupported",
    taskBoundaries: codex || currentCodex || modern,
    providerTurnIds: codex || currentCodex,
    toolIds: codex || currentCodex || modern,
    verification: legacy || codex || testedCodex || modern ? "runtime" : currentCodex ? "documented" : "unsupported",
    runtimeVerifiedEvents: legacy
      ? ["PreToolUse", "PostToolUse", "Stop"]
      : codex || testedCodex || modern
        ? [
            "SessionStart",
            "UserPromptSubmit",
            "PreToolUse",
            "PostToolUse",
            "Stop",
            ...(modern || testedCodex ? ["SessionEnd"] : []),
          ]
        : [],
    diagnostics: testedCodex ? ["Native lifecycle runtime-tested with a scripted local transport: task boundaries and usage accounting. Hook trust is still required."] : currentCodex ? ["Documented native hook schema; verify discovery and real boundary receipts for this installed version."] : legacy
      ? [
          "Legacy tool observation only; no reliable prompt boundaries or tool IDs.",
        ]
      : codex
        ? [
            "Native hooks runtime-tested on macOS with local inference; code-change acceptance is not established. Review /hooks trust.",
          ]
        : modern
          ? [
              "Pinned version runtime-tested with two real local coding tasks on macOS. Failure/interrupt outcomes remain fixture-tested.",
            ]
          : [
              "Version not validated. Independent filesystem tracking remains available; use an explicitly supported version.",
            ],
  };
}
export function hookNames(c: Capabilities) {
  if (c.profile === "unsupported") return [];
  if (c.profile === "claude-legacy")
    return ["PreToolUse", "PostToolUse", "Stop"];
  return [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    ...(c.profile === "codex-0.164" || c.profile === "codex-native"
      ? ["Interrupt"]
      : ["PostToolUseFailure", "StopFailure"]),
  ];
}
const kinds: Record<string, EventKind> = {
  SessionStart: "session-start",
  SessionEnd: "session-end",
  UserPromptSubmit: "task-start",
  PreToolUse: "tool-start",
  PostToolUse: "tool-completed",
  PostToolUseFailure: "tool-failed",
  Stop: "task-completed",
  StopFailure: "task-failed",
  Interrupt: "task-interrupted",
};
const identifier = (v: unknown): string | null =>
  typeof v === "string" && /^[\w.:-]{1,200}$/.test(v) ? v : null;
export const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
/** Short local display name; never use it as task identity or attribution evidence. */
export function promptTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const prefix = value.slice(0,1024).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').trim().split(/\s+/u).slice(0,6).join(' ').slice(0,80).trim();
  return prefix ? prefix + '…' : undefined;
}
/** Whitelist before disk writes. Full prompts, commands, output and transcripts are never retained. */
export function normalize(
  input: unknown,
  install: Installation,
  now = Date.now(),
): AgentEvent {
  const raw =
    input && typeof input === "object" ? (input as Record<string, any>) : {};
  const nativeEvent = identifier(raw.hook_event_name) ?? "unknown";
  let kind = kinds[nativeEvent] ?? "unknown";
  if (!install.capabilities.taskBoundaries && kind.startsWith("task-"))
    kind = "unknown";
  const tool = identifier(raw.tool_name);
  const files: AgentEvent["files"] = [];
  const add = (file: unknown, hash: string | null = null) => {
    if (typeof file !== "string" || file.length > 4096 || file.includes("\0"))
      return;
    let resolved = path.resolve(
      typeof raw.cwd === "string" ? raw.cwd : install.root,
      file,
    );
    // Normalize existing ancestor aliases, including macOS /tmp, without requiring a new file to exist.
    let ancestor = path.dirname(resolved);
    const suffix = [path.basename(resolved)];
    for (let depth = 0; depth < 128; depth++) {
      try {
        resolved = path.join(realpathSync(ancestor), ...suffix);
        break;
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return;
        suffix.unshift(path.basename(ancestor));
        ancestor = parent;
      }
    }
    const relative = path
      .relative(install.root, resolved)
      .split(path.sep)
      .join("/");
    if (
      !relative ||
      relative.startsWith("../") ||
      path.isAbsolute(relative) ||
      files.some((f) => f.path === relative) ||
      files.length >= 128
    )
      return;
    files.push({ path: relative, expectedAfterHash: hash });
  };
  if (["tool-start", "tool-completed", "tool-failed"].includes(kind)) {
    const args = raw.tool_input;
    if (tool === "Write" || tool === "Edit" || tool === "MultiEdit")
      add(
        args?.file_path,
        tool === "Write" && typeof args?.content === "string"
          ? sha256(args.content)
          : null,
      );
    // Only parse patch headers, never retain patch content or arbitrary command text.
    if (tool === "apply_patch" && typeof args?.command === "string") {
      for (const line of args.command.split("\n")) {
        const m =
          /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(
            line,
          );
        if (m) add(m[1]);
      }
    }
  }
  return {
    schemaVersion: 1,
    id: randomUUID(),
    provider: install.provider,
    installationId: install.id,
    providerVersion: install.version,
    sessionId: identifier(raw.session_id),
    turnId: identifier(raw.turn_id),
    toolId: identifier(raw.tool_use_id),
    kind,
    nativeEvent,
    outcome:
      kind === "tool-failed" || kind === "task-failed"
        ? "failed"
        : kind === "task-interrupted"
          ? "interrupted"
          : kind === "tool-completed" && install.provider === "claude"
            ? "succeeded"
            : "unknown",
    occurredAt: new Date(now).toISOString(),
    deadline: now + 400,
    tool,
    files,
    prompt: { retained: false, present: typeof raw.prompt === "string",
      ...(install.retainPromptTitle && kind === 'task-start' ? {title: promptTitle(raw.prompt)} : {}) },
    capabilities: install.capabilities,
  };
}
