import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Store, digest } from "../src/explanation/providers/store.js";
import { ExperimentalExecutor, localAdapter } from "../src/explanation/providers/executor.js";
import type {
  Approval,
  Completion,
  Plan,
  PrepareInput,
  Prices,
  Provider,
  Reservation,
} from "../src/explanation/providers/types.js";
import type { LocalInferenceProvider } from "../src/inference/types.js";

const quote: Prices = {
  input: 2_000_000,
  cachedInput: 100_000,
  cacheWrite30m: 2_500_000,
  cacheWrite12h: 5_000_000,
  output: 10_000_000,
  source: "mock-price-fixture",
  validUntil: "2099-01-01",
};
const localChoice = {
  providerId: "local",
  model: "test-local",
  revision: "local-digest-v1",
};
const cloudChoice = {
  providerId: "cloud",
  model: "test-cloud",
  revision: "cloud-version-v1",
};
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: { answer: { type: "string" } },
};
const usage = {
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 0,
  cacheWrite30mTokens: 0,
  cacheWrite12hTokens: 0,
  reasoningTokens: 5,
};
async function setup(t: any, overrides: Partial<Provider> = {}, remote = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oma-provider-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let localCalls = 0,
    cloudCalls = 0;
  const local: Provider = {
    id: "local",
    location: "local",
    implementationVersion: "1",
    settings: {},
    enforcesTokenLimits: true,
    generate: async (r) => {
      localCalls++;
      return { model: r.model, data: { answer: "local" }, usage };
    },
  };
  const cloud: Provider = {
    id: "cloud",
    location: "cloud",
    implementationVersion: "1",
    settings: { reasoningEffort: "medium" },
    enforcesTokenLimits: true,
    generate: async (r) => {
      cloudCalls++;
      return { model: r.model, data: { answer: "cloud" }, usage };
    },
    ...overrides,
  };
  const store = new Store(dir),
    executor = new ExperimentalExecutor(
      store,
      [local, cloud],
      localChoice,
      remote ? { consolidation: cloudChoice } : {},
    );
  const evidence = await executor.addEvidence({
    sourceId: "symbol:1",
    file: "source.ts",
    startLine: 1,
    endLine: 1,
    text: "export const value = 1;",
  });
  const input = (
    stage: PrepareInput["stage"] = "consolidation",
  ): PrepareInput => ({
    stage,
    messages: [{ role: "user", content: "Summarize the supplied evidence." }],
    schema,
    evidenceIds: [evidence.id],
    findingIds: [],
    promptVersion: "1",
    schemaVersion: "1",
    maxOutputTokens: 100,
    ...(stage === "consolidation" && remote ? { prices: quote } : {}),
  });
  const approve = async (
    plans: { id: string; data: Plan }[],
    allowance = plans.reduce((n, p) => n + p.data.maximumMicroUSD, 0),
    maxRequests = plans.length,
  ) =>
    executor.approve({
      decision: "approve",
      approvedBy: "test-user-explicit-approval",
      planIds: plans.map((p) => p.id),
      allowanceMicroUSD: allowance,
      maxRequests,
      expiresAt: "2099-01-01",
    });
  return {
    dir,
    store,
    executor,
    evidence,
    local,
    cloud,
    input,
    approve,
    calls: () => ({ localCalls, cloudCalls }),
  };
}

test("both stages default local, independent override selects consolidation only", async (t) => {
  const x = await setup(t, {}, false);
  for (const stage of ["unitAnalysis", "consolidation"] as const) {
    const p = await x.executor.prepare(x.input(stage));
    await x.executor.execute(p.id);
  }
  assert.deepEqual(x.calls(), { localCalls: 2, cloudCalls: 0 });
  const y = await setup(t);
  const p = await y.executor.prepare(y.input("unitAnalysis"));
  await y.executor.execute(p.id);
  const c = await y.executor.prepare(y.input());
  const a = await y.approve([c]);
  await y.executor.execute(c.id, { approvalId: a.id });
  assert.deepEqual(y.calls(), { localCalls: 1, cloudCalls: 1 });
});

test("existing LocalInferenceProvider works without API changes and receives controls", async (t) => {
  const x = await setup(t);
  let received: any;
  const oldProvider: LocalInferenceProvider = {
    listModels: async () => [],
    generate: async <T>(request: any) => {
      received = request;
      return {
        model: request.model,
        data: { answer: "existing contract" } as T,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const adapter = localAdapter("local", oldProvider);
  const run = new ExperimentalExecutor(x.store, [adapter], localChoice);
  const p = await run.prepare(x.input("unitAnalysis"));
  const result = await run.execute(p.id, { timeoutMs: 1000 });
  assert.equal(result.status, "completed");
  assert.equal(received.model, "test-local");
  assert.equal(received.maxOutputTokens, 100);
  assert.ok(received.signal instanceof AbortSignal);
});

test("credentials and cloud configuration alone never authorize requests; prepare is offline", async (t) => {
  const x = await setup(t);
  const old = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-not-a-real-key";
  try {
    const p = await x.executor.prepare(x.input());
    assert.deepEqual(x.calls(), { localCalls: 0, cloudCalls: 0 });
    await assert.rejects(x.executor.execute(p.id), /explicit plan approval/);
    assert.equal((await x.store.list("reservation")).length, 0);
  } finally {
    if (old === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = old;
  }
});

test("approval binds exact plan and expires; prices must remain current", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input());
  const a = await x.approve([p]);
  const changed = await x.executor.prepare({
    ...x.input(),
    messages: [{ role: "user", content: "Changed evidence prompt" }],
  });
  await assert.rejects(
    x.executor.execute(changed.id, { approvalId: a.id }),
    /mismatched/,
  );
  await assert.rejects(
    x.executor.prepare({
      ...x.input(),
      prices: { ...quote, validUntil: "2000-01-01" },
    }),
    /Expired/,
  );
  const expired = await x.store.put<Approval>("approval", {
    ...a.data,
    expiresAt: "2000-01-01",
  });
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: expired.id }),
    /expired/,
  );
  assert.equal(x.calls().cloudCalls, 0);
});

test("insufficient allowance blocks before reservation and request", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input());
  const a = await x.approve([p], p.data.maximumMicroUSD - 1);
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: a.id }),
    /limit reached/,
  );
  assert.equal((await x.store.list("reservation")).length, 0);
  assert.equal(x.calls().cloudCalls, 0);
});

test("request cap and cumulative allowance survive restart; failures retain reservation", async (t) => {
  let count = 0;
  const x = await setup(t, {
    generate: async () => {
      count++;
      throw Error("Authorization: secret-value");
    },
  });
  const p = await x.executor.prepare(x.input()),
    q = await x.executor.prepare({ ...x.input(), promptVersion: "2" });
  const a = await x.approve([p, q], p.data.maximumMicroUSD, 2);
  const first = await x.executor.execute(p.id, { approvalId: a.id });
  assert.equal(first.error, "provider-failure");
  assert.equal(first.chargedMicroUSD, p.data.maximumMicroUSD);
  assert.equal(first.costKnown, false);
  const restarted = new ExperimentalExecutor(
    new Store(x.dir),
    [x.local, x.cloud],
    localChoice,
    { consolidation: cloudChoice },
  );
  await assert.rejects(
    restarted.execute(p.id, { approvalId: a.id }),
    /no automatic retry/,
  );
  await assert.rejects(
    restarted.execute(q.id, { approvalId: a.id }),
    /limit reached/,
  );
  assert.equal(count, 1);
  const files = await x.store.list("completion");
  assert.ok(!JSON.stringify(files).includes("secret-value"));
});

test("successful request still consumes request-count allowance", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input()),
    q = await x.executor.prepare({ ...x.input(), promptVersion: "2" });
  const a = await x.approve([p, q], 1_000_000, 1);
  await x.executor.execute(p.id, { approvalId: a.id });
  await assert.rejects(
    x.executor.execute(q.id, { approvalId: a.id }),
    /limit reached/,
  );
  assert.equal(x.calls().cloudCalls, 1);
});

test("missing cloud usage retains full reservation while preserving valid findings", async (t) => {
  const x = await setup(t, {
    generate: async (r) => ({
      model: r.model,
      data: { answer: "unknown usage" },
      usage: {},
    }),
  });
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  const result = await x.executor.execute(p.id, { approvalId: a.id });
  assert.equal(result.status, "completed");
  assert.equal(result.costKnown, false);
  assert.equal(result.chargedMicroUSD, p.data.maximumMicroUSD);
});

test("orphan reservation after interruption blocks duplicate dispatch and remains charged", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  await x.store.put<Reservation>("reservation", {
    planId: p.id,
    approvalId: a.id,
    reservedMicroUSD: p.data.maximumMicroUSD,
    startedAt: "2026-11-26",
  });
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: a.id }),
    /unresolved/,
  );
  assert.equal(x.calls().cloudCalls, 0);
});

test("concurrent dispatch fails closed under single-writer lock", async (t) => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const x = await setup(t, {
    generate: async (r) => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
      return { model: r.model, data: { answer: "one" }, usage };
    },
  });
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  const first = x.executor.execute(p.id, { approvalId: a.id });
  await started;
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: a.id }),
    /EEXIST/,
  );
  release();
  await first;
  assert.equal((await x.store.list("reservation")).length, 1);
});

test("cancellation and timeout do not trigger another provider or retry", async (t) => {
  const x = await setup(t, { generate: async () => new Promise(() => {}) });
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: a.id, signal: cancelled.signal }),
    /Cancelled/,
  );
  assert.equal((await x.store.list("reservation")).length, 0);
  const result = await x.executor.execute(p.id, {
    approvalId: a.id,
    timeoutMs: 10,
  });
  assert.equal(result.error, "timeout");
  assert.equal(result.costKnown, false);
  await assert.rejects(
    x.executor.execute(p.id, { approvalId: a.id }),
    /no automatic retry/,
  );
});

test("exact cache reuse survives restart; evidence, schema, model and settings affect identity", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  await x.executor.execute(p.id, { approvalId: a.id });
  const resumed = new ExperimentalExecutor(
    new Store(x.dir),
    [x.local, x.cloud],
    localChoice,
    { consolidation: cloudChoice },
  );
  assert.equal((await resumed.execute(p.id)).cacheHit, true);
  assert.equal(x.calls().cloudCalls, 1);
  const e2 = await x.executor.addEvidence({
    sourceId: "symbol:1",
    file: "source.ts",
    startLine: 1,
    endLine: 1,
    text: "export const value = 2;",
  });
  const changed = await x.executor.prepare({
    ...x.input(),
    evidenceIds: [e2.id],
  });
  assert.notEqual(changed.id, p.id);
  const newSchema = await x.executor.prepare({
    ...x.input(),
    schemaVersion: "2",
  });
  assert.notEqual(newSchema.id, p.id);
  const model = new ExperimentalExecutor(
    x.store,
    [x.local, x.cloud],
    localChoice,
    { consolidation: { ...cloudChoice, revision: "v2" } },
  );
  await assert.rejects(model.execute(p.id), /configuration changed/);
  assert.notEqual((await model.prepare(x.input())).id, p.id);
  x.cloud.settings = { reasoningEffort: "high" };
  await assert.rejects(x.executor.execute(p.id), /configuration changed/);
  assert.notEqual((await x.executor.prepare(x.input())).id, p.id);
});

test("invalid schema/data and provider limit violation are visible, never auto-escalated", async (t) => {
  const x = await setup(t);
  await assert.rejects(
    x.executor.prepare({
      ...x.input(),
      schema: { $ref: "https://example.invalid/schema" },
    }),
    /External/,
  );
  x.local.generate = async (r) => ({
    model: r.model,
    data: { wrong: true },
    usage,
  });
  const p = await x.executor.prepare(x.input("unitAnalysis"));
  assert.equal((await x.executor.execute(p.id)).error, "invalid-response");
  assert.equal(x.calls().cloudCalls, 0);
  const y = await setup(t, {
    generate: async (r) => ({
      model: r.model,
      data: { answer: "over" },
      usage: { ...usage, outputTokens: r.maxOutputTokens! + 1 },
    }),
  });
  const q = await y.executor.prepare(y.input()),
    next = await y.executor.prepare({ ...y.input(), promptVersion: "next" }),
    a = await y.approve([q, next], 1_000_000);
  const result = await y.executor.execute(q.id, { approvalId: a.id });
  assert.equal(result.error, "limit-violation");
  assert.equal(result.accountingViolation, true);
  await assert.rejects(
    y.executor.execute(next.id, { approvalId: a.id }),
    /frozen/,
  );
});

test("credentials rejected in metadata; transport response headers are not stored", async (t) => {
  const x = await setup(t, { settings: { apiKey: "test-secret" } });
  await assert.rejects(x.executor.prepare(x.input()), /Credentials/);
  x.cloud.settings = {};
  x.cloud.generate = async (r) =>
    ({
      model: r.model,
      data: { answer: "safe" },
      usage,
      headers: { authorization: "test-secret" },
    }) as any;
  const p = await x.executor.prepare(x.input()),
    a = await x.approve([p]);
  await x.executor.execute(p.id, { approvalId: a.id });
  assert.ok(
    !JSON.stringify(await x.store.list("completion")).includes("test-secret"),
  );
});

test("findings are append-only; another model challenges interpretation without editing evidence", async (t) => {
  const x = await setup(t);
  const p = await x.executor.prepare(x.input("unitAnalysis")),
    first = await x.executor.execute(p.id);
  const finding = await x.executor.addFinding(first.reservationId, {
    scopeId: "unit",
    kind: "responsibility",
    text: "Earlier interpretation",
    evidenceIds: [x.evidence.id],
    supports: [],
    challenges: [],
    unknowns: ["Uncertain"],
  });
  const originalBytes = await fs.readFile(
    path.join(x.dir, "finding", finding.id + ".json"),
  );
  const q = await x.executor.prepare({
      ...x.input(),
      findingIds: [finding.id],
    }),
    a = await x.approve([q]),
    second = await x.executor.execute(q.id, { approvalId: a.id });
  const challenge = await x.executor.addFinding(second.reservationId, {
    scopeId: "unit",
    kind: "challenge",
    text: "Alternative interpretation",
    evidenceIds: [x.evidence.id],
    supports: [],
    challenges: [
      {
        findingId: finding.id,
        reason: "The captured source differs from the earlier description",
      },
    ],
    unknowns: [],
  });
  assert.equal((await x.store.list("finding")).length, 2);
  assert.deepEqual(
    await fs.readFile(path.join(x.dir, "finding", finding.id + ".json")),
    originalBytes,
  );
  assert.equal(
    (await x.store.get<any>(x.evidence.id)).data.text,
    "export const value = 1;",
  );
  assert.equal(challenge.data.producer.selection.model, "test-cloud");
  assert.equal(finding.data.producer.selection.model, "test-local");
  await assert.rejects(
    x.executor.addFinding(second.reservationId, {
      ...challenge.data,
      evidenceIds: ["evidence-" + "0".repeat(64)],
    }),
    /provenance/,
  );
});

test("record tampering fails closed", async (t) => {
  const x = await setup(t);
  const file = path.join(x.dir, "evidence", x.evidence.id + ".json");
  const data = JSON.parse(await fs.readFile(file, "utf8"));
  data.data.text = "tampered";
  await fs.writeFile(file, JSON.stringify(data));
  await assert.rejects(x.store.get(x.evidence.id), /integrity/);
});

test("recorded GPT response replays with original messages/schema and exact cost; no network", async (t) => {
  const raw = JSON.parse(
    await fs.readFile("tests/fixtures/openai-comparison/RESPONSE.json", "utf8"),
  );
  const request = JSON.parse(
    await fs.readFile("tests/fixtures/openai-comparison/REQUEST.json", "utf8"),
  );
  let calls = 0;
  const x = await setup(t, {
    generate: async (r) => {
      calls++;
      assert.deepEqual(r.messages, request.messages);
      assert.deepEqual(r.schema, request.response_format.json_schema.schema);
      return {
        model: r.model,
        data: JSON.parse(raw.choices[0].message.content),
        usage: {
          inputTokens: raw.usage.prompt_tokens,
          outputTokens: raw.usage.completion_tokens,
          cachedInputTokens: raw.usage.prompt_tokens_details.cached_tokens,
          cacheWrite30mTokens:
            raw.usage.prompt_tokens_details.cache_write_tokens,
          cacheWrite12hTokens: 0,
          reasoningTokens: raw.usage.completion_tokens_details.reasoning_tokens,
        },
      };
    },
  });
  const p = await x.executor.prepare({
    ...x.input(),
    messages: request.messages,
    schema: request.response_format.json_schema.schema,
    maxOutputTokens: 4096,
  });
  const approval = await x.approve([p], 300000);
  const result = await x.executor.execute(p.id, { approvalId: approval.id });
  assert.equal(result.status, "completed");
  assert.equal(result.chargedMicroUSD, 28706);
  assert.equal(result.costKnown, true);
  assert.equal((result.result!.data as any).outcomes.length, 5);
  assert.equal((await x.executor.execute(p.id)).cacheHit, true);
  assert.equal(calls, 1);
});

test("reference benchmark hashes are unchanged", async () => {
  const reference = JSON.parse(
    await fs.readFile(
      "tests/fixtures/openai-comparison/REFERENCE_BENCHMARK.json",
      "utf8",
    ),
  );
  const { createHash } = await import("node:crypto");
  for (const file of reference.files)
    assert.equal(
      createHash("sha256")
        .update(await fs.readFile(path.join("tests/fixtures/openai-comparison", path.basename(file.path))))
        .digest("hex"),
      file.sha256,
      file.path,
    );
});

test("explicit cloud-only stages need no local provider and still require approval", async (t) => {
  const x = await setup(t);
  assert.throws(() => new ExperimentalExecutor(x.store, [x.cloud], undefined), /Explicit model identity/);
  const executor = new ExperimentalExecutor(x.store, [x.cloud], undefined, {
    unitAnalysis: cloudChoice,
    consolidation: cloudChoice,
  });
  const plan = await executor.prepare(x.input());
  await assert.rejects(executor.execute(plan.id), /explicit plan approval/);
  assert.deepEqual(x.calls(), { localCalls: 0, cloudCalls: 0 });
});
