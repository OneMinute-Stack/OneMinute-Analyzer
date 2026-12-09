import {estimateTokens} from '../../inference/tokens.js';
import { SanitizedProviderError } from './error.js';
import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import type {
  LocalInferenceProvider,
  StructuredRequest,
} from "../../inference/types.js";
import { Store, canonical, digest } from "./store.js";
import type {
  Approval,
  Completion,
  Evidence,
  Finding,
  ModelSelection,
  Plan,
  PrepareInput,
  Prices,
  Provider,
  Reservation,
  Stage,
  Usage,
} from "./types.js";

export function localAdapter(
  id: string,
  provider: LocalInferenceProvider,
  settings: Record<string, unknown> = {},
): Provider {
  return {
    id,
    location: "local",
    implementationVersion: "existing-local-contract-v1",
    settings,
    enforcesTokenLimits: !!provider.getModelLimits,
    generate: (request) => provider.generate(request),
    ...(provider.getModelLimits
      ? { getModelLimits: provider.getModelLimits.bind(provider) }
      : {}),
  };
}
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
function rateCheck(p: Prices) {
  if (
    !["input", "cachedInput", "cacheWrite30m", "cacheWrite12h", "output"].every(
      (k) => integer(p[k as keyof Prices] as number),
    ) ||
    !p.source ||
    !Number.isFinite(Date.parse(p.validUntil))
  )
    throw Error("Invalid price quote");
}
function microCost(tokens: number, rate: number) {
  return Number((BigInt(tokens) * BigInt(rate) + 999999n) / 1000000n);
}
function actualCost(usage: Usage, prices: Prices): number | undefined {
  const fields = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedInputTokens,
    usage.cacheWrite30mTokens,
    usage.cacheWrite12hTokens,
  ];
  if (fields.some((n) => n === undefined)) return undefined;
  if (!fields.every((n) => integer(n!))) throw Error("Invalid usage");
  const [input, output, read, write30, write12] = fields as number[];
  if (
    read + write30 + write12 > input ||
    (usage.reasoningTokens !== undefined &&
      (!integer(usage.reasoningTokens) || usage.reasoningTokens > output))
  )
    throw Error("Invalid usage categories");
  return (
    microCost(input - read - write30 - write12, prices.input) +
    microCost(read, prices.cachedInput) +
    microCost(write30, prices.cacheWrite30m) +
    microCost(write12, prices.cacheWrite12h) +
    microCost(output, prices.output)
  );
}
function schemaCheck(schema: Record<string, unknown>) {
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    for (const [k, v] of Object.entries(x)) {
      if (
        k === "$async" ||
        (k === "$ref" && (typeof v !== "string" || !v.startsWith("#")))
      )
        throw Error("External or async schema rejected");
      walk(v);
    }
  };
  walk(schema);
  return new Ajv({ strict: false }).compile(schema);
}
function descriptor(p: Provider) {
  const inspect = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    for (const [key, value] of Object.entries(x)) {
      if (
        /(api[_-]?key|authorization|password|secret|credential|access[_-]?token|refresh[_-]?token|headers)/i.test(
          key,
        )
      )
        throw Error("Credentials belong in transport closures, not metadata");
      inspect(value);
    }
  };
  inspect(p.settings);
  return {
    id: p.id,
    location: p.location,
    ...(p.billingMode ? { billingMode: p.billingMode } : {}),
    implementationVersion: p.implementationVersion,
    settings: p.settings,
    enforcesTokenLimits: p.enforcesTokenLimits,
  };
}

export class ExperimentalExecutor {
  selection(stage: Stage): ModelSelection {
    return structuredClone(this.stages[stage]);
  }
  configuration(stage: Stage) {
    const selection = this.selection(stage);
    return {
      selection,
      provider: structuredClone(
        descriptor(this.providers.get(selection.providerId)!),
      ),
    };
  }
  private readonly stages: Record<Stage, ModelSelection>;
  private readonly providers: Map<string, Provider>;
  constructor(
    readonly store: Store,
    providers: Provider[],
    defaultLocal: ModelSelection | undefined,
    overrides: Partial<Record<Stage, ModelSelection>> = {},
  ) {
    if (new Set(providers.map((p) => p.id)).size !== providers.length)
      throw Error("Duplicate provider");
    this.providers = new Map(providers.map((p) => [p.id, p]));
    if (defaultLocal && this.providers.get(defaultLocal.providerId)?.location !== "local")
      throw Error("Default must be local");
    const stages = structuredClone({
      unitAnalysis: defaultLocal,
      consolidation: defaultLocal,
      ...overrides,
    });
    for (const selection of Object.values(stages))
      if (
        !selection || !this.providers.has(selection.providerId) ||
        !selection.model ||
        !selection.revision
      )
        throw Error("Explicit model identity required");
    this.stages = stages as Record<Stage, ModelSelection>;
  }
  addEvidence(evidence: Evidence) {
    if (
      !evidence.sourceId ||
      !evidence.file ||
      !integer(evidence.startLine) ||
      evidence.startLine < 1 ||
      !integer(evidence.endLine) ||
      evidence.endLine < evidence.startLine
    )
      throw Error("Invalid source range");
    return this.store.exclusive(() =>
      this.store.put("evidence", {
        ...evidence,
        contentHash: createHash("sha256").update(evidence.text).digest("hex"),
      }),
    );
  }
  async prepare(input: PrepareInput) {
    if (
      !["unitAnalysis", "consolidation"].includes(input.stage) ||
      !integer(input.maxOutputTokens) ||
      input.maxOutputTokens < 1
    )
      throw Error("Invalid stage/output limit");
    schemaCheck(input.schema);
    for (const id of input.evidenceIds)
      if ((await this.store.get(id)).kind !== "evidence")
        throw Error("Expected evidence");
    for (const id of input.findingIds)
      if ((await this.store.get(id)).kind !== "finding")
        throw Error("Expected finding");
    const selection = this.stages[input.stage],
      provider = this.providers.get(selection.providerId)!;
    const tokenEstimate = provider.id === 'chatgpt-plan' || provider.id === 'openai-responses' || provider.billingMode === 'native-subscription'
      ? estimateTokens(input, selection.model) : undefined;
    // Local models retain their own conservative contract, not an OpenAI vocabulary guess.
    const maxInputTokens = tokenEstimate?.safetyBound ?? Buffer.byteLength(JSON.stringify({messages:input.messages,schema:input.schema}))+4096;
    let maximumMicroUSD = 0;
    if (provider.location === "cloud" && !(["chatgpt-plan","native-subscription"].includes(provider.billingMode??""))) {
      if (!provider.enforcesTokenLimits || !input.prices)
        throw Error("Cloud requires bounded transport and explicit prices");
      rateCheck(input.prices);
      if (Date.parse(input.prices.validUntil) <= Date.now())
        throw Error("Expired price quote");
      maximumMicroUSD =
        microCost(
          maxInputTokens,
          Math.max(
            input.prices.input,
            input.prices.cachedInput,
            input.prices.cacheWrite30m,
            input.prices.cacheWrite12h,
          ),
        ) + microCost(input.maxOutputTokens, input.prices.output);
      if (!integer(maximumMicroUSD)) throw Error("Cost overflow");
    }
    const plan: Plan = structuredClone({
      ...input,
      evidenceIds: [...new Set(input.evidenceIds)].sort(),
      findingIds: [...new Set(input.findingIds)].sort(),
      selection,
      provider: descriptor(provider),
      maxInputTokens,
      maximumMicroUSD,
      ...(tokenEstimate ? {tokenEstimate} : {}),
    });
    return this.store.exclusive(() => this.store.put("plan", plan));
  }
  async approve(approval: Approval) {
    if (
      approval.decision !== "approve" ||
      !approval.approvedBy.trim() ||
      !integer(approval.allowanceMicroUSD) ||
      !integer(approval.maxRequests) ||
      approval.maxRequests < 1 ||
      Date.parse(approval.expiresAt) <= Date.now() ||
      !Number.isFinite(Date.parse(approval.expiresAt))
    )
      throw Error("Explicit bounded approval required");
    for (const id of approval.planIds)
      if ((await this.store.get<Plan>(id)).data.provider.location !== "cloud")
        throw Error("Approval must name cloud plans");
    if (
      !approval.planIds.length ||
      new Set(approval.planIds).size !== approval.planIds.length
    )
      throw Error("Invalid approved plans");
    return this.store.exclusive(() =>
      this.store.put("approval", structuredClone(approval)),
    );
  }
  async execute(
    planId: string,
    control: {
      approvalId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ) {
    return this.store.exclusive(async () => {
      const record = await this.store.get<Plan>(planId);
      if (record.kind !== "plan") throw Error("Expected plan");
      const plan = record.data,
        provider = this.providers.get(plan.selection.providerId);
      if (
        !provider ||
        digest(descriptor(provider)) !== digest(plan.provider) ||
        digest(this.stages[plan.stage]) !== digest(plan.selection)
      )
        throw Error("Provider/model configuration changed; prepare a new plan");
      const completions = await this.store.list<Completion>("completion"),
        reservations = await this.store.list<Reservation>("reservation");
      const previous = reservations.find((r) => r.data.planId === planId);
      if (previous) {
        const completed = completions.find(
          (c) => c.data.reservationId === previous.id,
        );
        if (
          completed?.data.status === "completed" &&
          !completed.data.accountingViolation
        )
          return { ...completed.data, cacheHit: true };
        throw Error("Prior attempt failed or unresolved; no automatic retry");
      }
      if (control.signal?.aborted) throw Error("Cancelled before dispatch");
      const timeoutMs = control.timeoutMs ?? 60000;
      if (!integer(timeoutMs) || timeoutMs < 1) throw Error("Invalid timeout");
      let approvalId: string | undefined;
      if (provider.location === "cloud") {
        if (!control.approvalId)
          throw Error("Cloud execution requires explicit plan approval");
        const approved = await this.store.get<Approval>(control.approvalId);
        if (approved.kind !== "approval") throw Error("Expected approval");
        const grant = approved.data;
        if (
          !grant.planIds.includes(planId) ||
          Date.parse(grant.expiresAt) <= Date.now() ||
          (["chatgpt-plan","native-subscription"].includes(provider.billingMode??"")
            ? grant.chatgptPlanConsent !== true
            : !plan.prices || Date.parse(plan.prices.validUntil) <= Date.now())
        )
          throw Error("Approval or pricing expired/mismatched");
        const charged = reservations.filter(
          (r) => r.data.approvalId === approved.id,
        );
        const settled = charged.map((r) =>
          completions.find((c) => c.data.reservationId === r.id),
        );
        if (settled.some((c) => c?.data.accountingViolation))
          throw Error("Approval frozen after provider accounting violation");
        const spent = charged.reduce(
          (sum, r, i) =>
            sum + (settled[i]?.data.chargedMicroUSD ?? r.data.reservedMicroUSD),
          0,
        );
        if (
          charged.length >= grant.maxRequests ||
          spent + plan.maximumMicroUSD > grant.allowanceMicroUSD
        )
          throw Error("Approved request/spending limit reached");
        approvalId = approved.id;
      }
      const reservation = await this.store.put<Reservation>("reservation", {
        planId,
        ...(approvalId ? { approvalId } : {}),
        reservedMicroUSD: plan.maximumMicroUSD,
        startedAt: new Date().toISOString(),
      });
      const combined = AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(control.signal ? [control.signal] : []),
      ]);
      let completion: Completion = {
        reservationId: reservation.id,
        planId,
        status: "failed",
        chargedMicroUSD: plan.maximumMicroUSD,
        costKnown: provider.location === "local",
        accountingViolation: false,
      };
      try {
        const request: StructuredRequest = {
          model: plan.selection.model,
          messages: plan.messages,
          schema: plan.schema,
          maxInputTokens: plan.maxInputTokens,
          maxOutputTokens: plan.maxOutputTokens,
          signal: combined,
          timeoutMs,
        };
        let listener: () => void = () => {};
        const abort = new Promise<never>((_, reject) => {
          listener = () => reject(Error("Aborted"));
          combined.addEventListener("abort", listener, { once: true });
          if (combined.aborted) listener();
        });
        let result;
        try {
          result = await Promise.race([provider.generate(request), abort]);
        } finally {
          combined.removeEventListener("abort", listener);
        }
        // Transport exceptions are never persisted verbatim (may contain credentials/headers).
        if (
          result.model !== plan.selection.model ||
          // Native clients add their own protocol context. The approved OMA
          // payload is bounded before dispatch; reported billing usage is not
          // a hard bound on that payload and must remain visible as reported.
          (provider.billingMode !== "native-subscription" && result.usage.inputTokens !== undefined &&
            result.usage.inputTokens > plan.maxInputTokens) ||
          (!(["chatgpt-plan","native-subscription"].includes(provider.billingMode??"")) && result.usage.outputTokens !== undefined &&
            result.usage.outputTokens > plan.maxOutputTokens)
        ) {
          completion.error = "limit-violation";
          completion.accountingViolation = true;
        } else if (!schemaCheck(plan.schema)(result.data))
          completion.error = "invalid-response";
        else {
          const usage: Usage = {};
          for (const key of [
            "inputTokens",
            "outputTokens",
            "cachedInputTokens",
            "cacheWriteTokens",
            "uncachedInputTokens",
            "cacheWrite30mTokens",
            "cacheWrite12hTokens",
            "reasoningTokens",
          ] as const) {
            const value = result.usage[key];
            if (value !== undefined) {
              if (!integer(value)) throw Error("Invalid usage");
              usage[key] = value;
            }
          }
          const normalized = { model: result.model, data: result.data, usage };
          canonical(normalized);
          completion.status = "completed";
          completion.result = normalized;
        }
        if (plan.prices && provider.location === "cloud") {
          try {
            const cost = actualCost(result.usage, plan.prices);
            if (cost !== undefined) {
              completion.chargedMicroUSD = cost;
              completion.costKnown = true;
              if (cost > plan.maximumMicroUSD)
                completion.accountingViolation = true;
            }
          } catch {
            completion.accountingViolation = true;
          }
        }
      } catch (error) {
        if (error instanceof SanitizedProviderError) completion.providerError = error.details;
        completion.error = combined.aborted
          ? control.signal?.aborted
            ? "cancelled"
            : "timeout"
          : "provider-failure";
      }
      if (completion.accountingViolation) {
        completion.status = "failed";
        completion.error = "limit-violation";
      }
      await this.store.put("completion", completion);
      return { ...completion, cacheHit: false };
    });
  }
  async addFinding(reservationId: string, finding: Finding) {
    return this.store.exclusive(async () => {
      const reservation = await this.store.get<Reservation>(reservationId);
      if (reservation.kind !== "reservation")
        throw Error("Expected attempt reservation");
      const plan = (await this.store.get<Plan>(reservation.data.planId)).data;
      const result = (await this.store.list<Completion>("completion")).find(
        (c) => c.data.reservationId === reservationId,
      );
      if (
        !result ||
        result.data.status !== "completed" ||
        result.data.accountingViolation
      )
        throw Error("Finding needs a valid completed attempt");
      if (
        !finding.text.trim() ||
        !finding.evidenceIds.length ||
        finding.evidenceIds.some((id) => !plan.evidenceIds.includes(id)) ||
        finding.supports.some((id) => !plan.findingIds.includes(id))
      )
        throw Error("Invalid finding provenance");
      for (const c of finding.challenges)
        if (!plan.findingIds.includes(c.findingId) || !c.reason.trim())
          throw Error("Challenge requires prior finding and reason");
      if (finding.kind === "challenge" && !finding.challenges.length)
        throw Error("Missing challenged finding");
      return this.store.put("finding", {
        ...finding,
        status: "provisional",
        producer: {
          reservationId,
          planId: reservation.data.planId,
          selection: plan.selection,
          provider: plan.provider,
        },
        validation:
          "Reference identity checked; semantic truth not automatically verified.",
      });
    });
  }
}
