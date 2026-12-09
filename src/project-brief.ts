import { captureFile } from "./changes/capture.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { inventoryProject } from "./inventory.js";
import type { Analysis } from "./types.js";
import type { EvidenceResult } from "./evidence-types.js";

export type BriefEvidenceKind =
  "documentation-claim" | "configuration-declaration" | "implementation";
export interface BriefEvidence {
  id: string;
  file: string;
  packageId: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  fileHash: string;
  kind: BriefEvidenceKind;
  /** Heuristic signals, not assertions about runtime behavior or product features. */
  signals: string[];
  boilerplate: boolean;
  excerpt: string;
  symbolIds: string[];
}
export interface BriefBoundary {
  id: string;
  basis:
    "manifest" | "structural-analysis" | "directory-convention" | "repository";
  manifests: string[];
  files: number;
}
export interface ProjectBrief {
  version: 1;
  name: string;
  boundaries: BriefBoundary[];
  directories: { path: string; files: number }[];
  extensions: Record<string, number>;
  documentation: string[];
  entryPoints: string[];
  coverage: {
    inventoriedFiles: number;
    inspectedTextFiles: number;
    evidenceItems: number;
    omittedDirectories: number;
    omittedDocumentationReferences: number;
    omittedEntryReferences: number;
    inventoryLimited: boolean;
    textScanLimited: boolean;
  };
  warnings: string[];
}
export interface ProjectBriefResult {
  brief: ProjectBrief;
  evidence: BriefEvidence[];
  /** Retrieves captured evidence only; never reads an arbitrary path. */
  getExcerpt(id: string): string;
}
export interface ProjectBriefOptions {
  analysis?: Analysis;
  evidence?: EvidenceResult;
  maxFiles?: number;
  maxTextFiles?: number;
  maxFileBytes?: number;
  maxTotalTextBytes?: number;
}
export interface BriefPlanBudget {
  maxRequests: number;
  maxInputTokens: number;
  maxPacketInputTokens: number;
  /** Allowance only: no provider or template is loaded by this planner. */
  overheadTokens: number;
}
export interface ProjectBriefPlan {
  packets: {
    id: string;
    payload: string;
    evidenceIds: string[];
    estimatedInputTokens: number;
  }[];
  budget: BriefPlanBudget;
  estimatedInputTokens: number;
  representedPackages: string[];
  omittedPackages: string[];
  omittedEvidenceIds: string[];
  estimateMethod: "utf8-byte-upper-estimate";
  warnings: string[];
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const manifest =
  /^(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json|mix\.exs|pubspec\.yaml|.*\.(?:csproj|fsproj)|CMakeLists\.txt)$/i;
const configuration =
  /^(?:pnpm-workspace\.yaml|go\.work|requirements[^/]*\.txt|Dockerfile(?:\..*)?|(?:docker-)?compose\.ya?ml|Makefile|Procfile)$/i;
const document =
  /(?:^|\/)(?:readme[^/]*|[^/]*\.(?:md|mdx|rst|adoc))$|(?:^|\/)docs?\/.*\.txt$/i;
const boilerplate =
  /This is a \[?Next\.js|bootstrapped with.*(?:create-next-app|Create React App)|This project was bootstrapped|Get started by editing|To learn more about Next\.js|Vite \+ (?:React|Vue)|official plugins are available|This template provides a minimal setup|nestjs\/(?:nest|docs\.nestjs)|nestjs\.com|A progressive Node\.js framework|circleci-image|circleci-url|npm-image|npm-url|Learn More|Deploy on Vercel|Check out our \[Next\.js deployment|First, run the development server|With Mau, you can deploy|Read the documentation before writing code|This version has breaking changes|Open \[?http:\/\/localhost|You can start editing the page|This project uses.*next\/font|Next\.js Documentation|Learn Next\.js|NestJS:|Mau is|Nest is an MIT|Nest is an open source|Nest framework|Next\.js GitHub repository|easiest way to deploy your Next\.js app/i;
// Omit sensitive lines rather than altering quoted source or claiming redacted text is exact evidence.
const sensitive =
  /(?:password|passwd|secret|api[_-]?key|access[_-]?token|token|private[_-]?key|authorization)\s*["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|:\/\/[^\s/]+:[^\s/]+@|\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]+)\b/i;
const posix = (value: string) => value.split(path.sep).join("/");
function positive(value: number, name: string, zero = false) {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1))
    throw new Error(`Invalid ${name}`);
  return value;
}
function interleave<T>(items: T[], group: (item: T) => string): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = group(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  const result: T[] = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const values of groups.values())
      if (i < values.length) {
        result.push(values[i]);
        added = true;
      }
    if (!added) return result;
  }
}
function entrySignals(file: string, line: string): string[] {
  const result: string[] = [];
  // These adapters locate candidates across languages. They do not parse or resolve calls.
  if (
    /(?:\.(?:get|post|put|patch|delete|route)|\b(?:HandleFunc|MapGet|MapPost)|\bpath)\s*\(\s*['"`]\//i.test(
      line,
    ) ||
    /@(?:\w+\.)?(?:route|get|post|put|delete|patch|GetMapping|PostMapping)\s*\(/i.test(
      line,
    ) ||
    /\b(?:get|post)\s+['"]\//.test(line)
  )
    result.push("route-registration");
  if (
    /(?:\.(?:command|add_command|add_parser|registerCommand))\s*\(\s*["\'`]|(?:new Command|Command::new)\s*\(|@(?:\w+\.)?command|\bUse:\s*["']/.test(
      line,
    )
  )
    result.push("command-registration");
  if (
    /\b(?:setInterval|schedule)\s*\(|@(?:Cron|Scheduled|Interval)\s*\(/.test(
      line,
    )
  )
    result.push("scheduled-task");
  if (
    /\b(?:bootstrap|startWorkers|start\w*Consumer|start\w*Worker)\s*\(|\b(?:func main|def main|fn main)|\.listen\s*\(/.test(
      line,
    )
  )
    result.push("process-entry-candidate");
  if (
    /\.(?:on|subscribe|consume|addEventListener)\s*\(|@(?:EventPattern|MessagePattern)|\b(?:queue\.process|new Worker|perform_async|shared_task)\b/.test(
      line,
    )
  )
    result.push(
      /\bprocess\.on\s*\(/.test(line)
        ? "process-guard"
        : "event-or-worker-registration",
    );
  if (
    /(?:^|\/)(?:routes?|commands?|handlers?|workers?|jobs?|bin)(?:\/|\.)/i.test(
      file,
    ) ||
    /(?:^|\/)(?:route|page)\.[^.]+$/.test(file)
  )
    result.push("behavioral-path-candidate");
  if (
    /(?:^|\/)(?:main|server|manage|cli)\.[^.]+$/.test(file) ||
    /\b(?:func main|def main|static void Main)|__name__\s*==\s*['"]__main__/.test(
      line,
    )
  )
    result.push("process-entry-candidate");
  return result;
}

/** Read-only, bounded project orientation. No AST, model, project code execution or network required. */
export async function buildProjectBrief(
  directory: string,
  options: ProjectBriefOptions = {},
): Promise<ProjectBriefResult> {
  const root = await fs.realpath(directory);
  const maxFiles = positive(options.maxFiles ?? 20000, "maxFiles");
  const maxTextFiles = positive(options.maxTextFiles ?? 2000, "maxTextFiles");
  const maxFileBytes = positive(options.maxFileBytes ?? 262144, "maxFileBytes");
  const maxTotalBytes = positive(
    options.maxTotalTextBytes ?? 16000000,
    "maxTotalTextBytes",
  );
  const inventory = await inventoryProject(root, {
    profile: "brief",
    maxFiles,
    maxIgnoreBytes: maxFileBytes,
  });
  const warnings: string[] = [...inventory.warnings],
    files = inventory.files;
  const inventoryLimited = inventory.limited;
  const boundaries = new Map<string, BriefBoundary>();
  boundaries.set(".", {
    id: ".",
    basis: "repository",
    manifests: [],
    files: 0,
  });
  for (const file of files) {
    const dir = path.posix.dirname(file);
    if (manifest.test(path.posix.basename(file))) {
      const b = boundaries.get(dir) ?? {
        id: dir,
        basis: "manifest" as const,
        manifests: [],
        files: 0,
      };
      b.basis = "manifest";
      b.manifests.push(file);
      boundaries.set(dir, b);
    }
    const match = file.match(
      /^((?:apps|applications|packages|services|tools)\/[^/]+)\//,
    );
    if (match && !boundaries.has(match[1]))
      boundaries.set(match[1], {
        id: match[1],
        basis: "directory-convention",
        manifests: [],
        files: 0,
      });
  }
  for (const [id, b] of boundaries)
    if (
      b.basis === "directory-convention" &&
      [...boundaries.values()].some(
        (parent) =>
          parent.basis === "manifest" &&
          (parent.id === "." || id.startsWith(parent.id + "/")),
      )
    )
      boundaries.delete(id);
  for (const pkg of options.analysis?.packages ?? [])
    if (boundaries.has(pkg.id))
      boundaries.get(pkg.id)!.basis = "structural-analysis";
  const owner = (file: string) =>
    [...boundaries.keys()]
      .filter((b) => b === "." || file.startsWith(b + "/"))
      .sort((a, b) => b.length - a.length)[0];
  const extensions: Record<string, number> = {},
    directories = new Map<string, number>();
  for (const file of files) {
    boundaries.get(owner(file))!.files++;
    const ext = path.posix.extname(file).toLowerCase() || "(extensionless)";
    extensions[ext] = (extensions[ext] ?? 0) + 1;
    const dir = file.split("/").slice(0, -1).slice(0, 2).join("/") || ".";
    directories.set(dir, (directories.get(dir) ?? 0) + 1);
  }
  const rank = (file: string) =>
    /(?:^|\/)(?:tests?|fixtures|examples?|__tests__)(?:\/)|\.(?:test|spec)\./.test(
      file,
    )
      ? 4
      : document.test(file)
        ? 0
        : manifest.test(path.posix.basename(file)) ||
            configuration.test(path.posix.basename(file))
          ? 1
          : entrySignals(file, "").length
            ? 2
            : 3;
  const ordered = interleave(
    [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)),
    owner,
  );
  const evidence: BriefEvidence[] = [];
  let inspected = 0,
    bytes = 0,
    textScanLimited = false,
    skippedLarge = 0,
    sensitiveRanges = 0;
  for (const file of ordered) {
    if (inspected >= maxTextFiles) {
      textScanLimited = true;
      break;
    }
    const full = path.join(root, file),
      stat = await fs.stat(full);
    if (stat.size<=maxFileBytes && bytes + stat.size > maxTotalBytes) {
      textScanLimited = true;
      continue;
    }
    let buffer:Buffer;
    try { buffer=(await captureFile(root,file,maxFileBytes)).bytes; }
    catch(error:any){
      if(error.code==='FILE_EXCLUDED')continue;
      if(stat.size>maxFileBytes)skippedLarge++;
      else warnings.push(`Could not capture ${file}`);
      continue;
    }
    if(bytes+buffer.length>maxTotalBytes){textScanLimited=true;continue;}
    bytes += buffer.length;
    const text = buffer.toString("utf8");
    inspected++;
    const templateRange = (excerpt: string) => boilerplate.test(excerpt);
    const lines = text.split("\n"),
      fileHash = hash(text);
    const isDoc = document.test(file),
      isConfig =
        manifest.test(path.posix.basename(file)) ||
        configuration.test(path.posix.basename(file));
    function add(start: number, end: number, signals: string[]) {
      const excerpt = lines.slice(start, end + 1).join("\n");
      if (!excerpt.trim() || excerpt.length > 1800) return;
      if (sensitive.test(excerpt)) {
        sensitiveRanges++;
        return;
      }
      if (
        /(?:^|\/)(?:tests?|fixtures|examples?|__tests__|docs)\/|\.(?:test|spec)\.|(?:^|\/)(?:repro[^/]*|test|spec)\./.test(
          file,
        ) &&
        !isDoc
      )
        signals = [...signals, "test-or-example"];
      if (
        /^(?:AGENTS|CLAUDE|CONTRIBUTING)\.md$/i.test(path.posix.basename(file))
      )
        signals = [...signals, "contributor-guidance"];
      if (isDoc && /(?:plan|proposal|study|roadmap)/i.test(file))
        signals = [...signals, "design-or-planning-document"];
      if (isDoc) {
        const heading =
          lines
            .slice(0, start + 1)
            .reverse()
            .find((line) => /^#{1,6}\s/.test(line)) ?? "";
        if (
          (/install|prerequisites|requirements|deployment|getting started|development setup|run locally/i.test(
            heading,
          ) &&
            /^\s*(?:#{1,6} |[-*] |\d+[.)] |```|install\b|run\b|start\b|open\b|clone\b|copy\b|configure\b|set |you (?:need|can|must)|first\b|to (?:install|run|start|deploy)|requires\b|prerequisites\b)/i.test(
              excerpt,
            )) ||
          /^\s*(?:```(?:sh|bash|shell)|(?:npm|pnpm|yarn|pip|brew) (?:install|run|add)|Install these tools)/i.test(
            excerpt,
          )
        )
          signals = [...signals, "setup-instructions"];
        else if (
          !templateRange(excerpt) &&
          !signals.includes("contributor-guidance")
        )
          signals = [...signals, "project-documentation"];
      }
      const kind: BriefEvidenceKind = isDoc
        ? "documentation-claim"
        : isConfig
          ? "configuration-declaration"
          : "implementation";
      const id = `brief:${hash(`${file}:${start + 1}:${end + 1}`).slice(0, 24)}`;
      if (evidence.some((e) => e.id === id)) return;
      const symbols = (options.evidence?.index.symbols ?? []).filter(
        (s) =>
          s.file === file &&
          s.fileHash === fileHash &&
          s.startLine <= end + 1 &&
          s.endLine >= start + 1,
      );
      evidence.push({
        id,
        file,
        packageId: owner(file),
        startLine: start + 1,
        endLine: end + 1,
        contentHash: hash(excerpt),
        fileHash,
        kind,
        signals,
        boilerplate: isDoc && templateRange(excerpt),
        excerpt,
        symbolIds: symbols.map((s) => s.id),
      });
    }
    if (isDoc) {
      const paragraphs: { start: number; end: number; template: boolean }[] =
        [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        let end = i;
        while (
          end + 1 < lines.length &&
          lines[end + 1].trim() &&
          lines.slice(i, end + 2).join("\n").length <= 1500
        )
          end++;
        paragraphs.push({
          start: i,
          end,
          template: templateRange(lines.slice(i, end + 1).join("\n")),
        });
        i = end;
      }
      for (const p of paragraphs
        .sort(
          (a, b) =>
            Number(a.template) - Number(b.template) ||
            Number(/^\s*(?:#|<|\[|```|---)/.test(lines[a.start])) -
              Number(/^\s*(?:#|<|\[|```|---)/.test(lines[b.start])) ||
            a.start - b.start,
        )
        .slice(0, 6))
        add(p.start, p.end, ["documentation"]);
      // Retain one template range so the reason for deprioritizing a README is inspectable.
      const template = paragraphs.find((p) => p.template);
      if (template) add(template.start, template.end, ["documentation"]);
    } else if (isConfig) {
      // Quote declarations; never infer that a configured command has executed.
      let count = 0;
      for (let i = 0; i < lines.length && count < 6; i++)
        if (
          /name|description|scripts|workspaces|members|entry|main|bin|command|CMD|ENTRYPOINT|module |\[project|\[package|\[tool|\[workspace|\[\[bin|^\w[\w-]*:/.test(
            lines[i],
          )
        ) {
          add(i, Math.min(i + 2, lines.length - 1), [
            "manifest-or-build-declaration",
          ]);
          count++;
        }
      if (!count)
        add(0, Math.min(7, lines.length - 1), [
          "manifest-or-build-declaration",
        ]);
    } else {
      let count = 0;
      for (let i = 0; i < lines.length && count < 24; i++) {
        if (/^\s*(?:\/\/|\/\*|#|\*|<!--)/.test(lines[i])) continue;
        const declaration = lines[i].trimEnd().endsWith("(")
          ? lines[i] + "\n" + (lines[i + 1] ?? "")
          : lines[i];
        const signals = entrySignals("", declaration);
        if (!signals.length) continue;
        const startup =
          /\b(?:function|def|func|fn)\s+(?:bootstrap|main|startWorkers)\b/.test(
            lines[i],
          );
        add(
          Math.max(0, i - 1),
          Math.min(i + (startup ? 30 : 6), lines.length - 1),
          signals,
        );
        count++;
      }
      if (!count && entrySignals(file, "").length) {
        const symbol = options.evidence?.index.symbols.find(
          (s) => s.file === file && s.fileHash === fileHash && s.hasBody,
        );
        const start = symbol
          ? symbol.startLine - 1
          : Math.max(
              0,
              lines.findIndex((l) =>
                /\b(?:def|func|function|class|public|fn)\b/.test(l),
              ),
            );
        add(
          start,
          Math.min(start + 10, lines.length - 1),
          entrySignals(file, ""),
        );
      }
    }
  }
  if (inventoryLimited)
    warnings.push(
      "File inventory reached its limit; boundaries and counts are partial.",
    );
  if (textScanLimited)
    warnings.push(
      "Text inspection reached a limit; uninspected files may contain entry points or documentation.",
    );
  if (skippedLarge)
    warnings.push(`${skippedLarge} oversized files were not read.`);
  if (sensitiveRanges)
    warnings.push(
      `${sensitiveRanges} potentially sensitive evidence ranges were omitted.`,
    );
  warnings.push(
    "Entry points are heuristic candidates, not resolved runtime relationships. Documentation describes intent, not verified implementation.",
  );
  const docs = evidence.filter((e) => e.kind === "documentation-claim");
  const entries = evidence.filter((e) => e.kind === "implementation");
  if (!docs.some((e) => !e.boilerplate))
    warnings.push(
      "No project-specific documentation excerpt was found; project purpose is unknown.",
    );
  const brief: ProjectBrief = {
    version: 1,
    name: path.basename(root),
    boundaries: [...boundaries.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    ),
    directories: [...directories]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, 80)
      .map(([path, files]) => ({ path, files })),
    extensions,
    documentation: docs.slice(0, 80).map((e) => e.id),
    entryPoints: interleave(entries, (e) => e.packageId)
      .slice(0, 120)
      .map((e) => e.id),
    coverage: {
      inventoriedFiles: files.length,
      inspectedTextFiles: inspected,
      evidenceItems: evidence.length,
      omittedDirectories: Math.max(0, directories.size - 80),
      omittedDocumentationReferences: Math.max(0, docs.length - 80),
      omittedEntryReferences: Math.max(0, entries.length - 120),
      inventoryLimited,
      textScanLimited,
    },
    warnings,
  };
  const snapshots = new Map(evidence.map((e) => [e.id, e.excerpt]));
  return {
    brief,
    evidence,
    getExcerpt(id) {
      const value = snapshots.get(id);
      if (value === undefined) throw new Error("Unknown brief evidence ID");
      return value;
    },
  };
}

/** Deterministic planning only. Payload is the exact estimated evidence envelope; no inference occurs. */
export function planProjectBrief(
  result: ProjectBriefResult,
  options: Partial<BriefPlanBudget> = {},
): ProjectBriefPlan {
  const budget: BriefPlanBudget = {
    maxRequests: 10,
    maxInputTokens: 30000,
    maxPacketInputTokens: 6000,
    overheadTokens: 512,
    ...options,
  };
  for (const [name, value] of Object.entries(budget))
    positive(value, name, true);
  const overview = {
    name: result.brief.name,
    boundaries: result.brief.boundaries.map((b) => ({
      id: b.id,
      basis: b.basis,
      files: b.files,
    })),
    extensions: result.brief.extensions,
  };
  const packets: ProjectBriefPlan["packets"] = [];
  const cost = (payload: string) =>
    Buffer.byteLength(payload, "utf8") + budget.overheadTokens;
  const serialize = (items: BriefEvidence[], includeOverview: boolean) =>
    JSON.stringify({
      ...(includeOverview ? { project: overview } : {}),
      evidence: items,
    });
  // Package fairness first, then documentation/behavior/configuration diversity within each package.
  const quality = (e: BriefEvidence) =>
    e.kind === "documentation-claim"
      ? /^\s*(?:#|<|\[|```|---)/.test(e.excerpt)
        ? 8
        : 0
      : e.kind === "implementation"
        ? (e.signals.includes("route-registration") &&
            !/@(?:Get|Post|Put|Delete|Patch)\(\s*\)/.test(e.excerpt)) ||
          e.signals.includes("command-registration")
          ? 1
          : 2
        : /description|scripts|command|CMD|ENTRYPOINT|\bmain\b|\bbin\b/.test(
              e.excerpt,
            )
          ? 3
          : 4;
  const eligible = result.evidence
    .filter(
      (e) =>
        !e.boilerplate &&
        !e.signals.includes("test-or-example") &&
        !e.signals.includes("contributor-guidance") &&
        !e.signals.includes("setup-instructions"),
    )
    .sort(
      (a, b) =>
        quality(a) - quality(b) ||
        a.file.localeCompare(b.file) ||
        a.startLine - b.startLine,
    );
  const candidates = interleave(
    interleave(eligible, (e) => `${e.packageId}:${e.kind}`),
    (e) => e.packageId,
  );
  let items: BriefEvidence[] = [],
    total = 0;
  const selected = new Set<string>();
  function flush() {
    if (!items.length) return;
    const payload = serialize(items, packets.length === 0),
      estimatedInputTokens = cost(payload);
    packets.push({
      id: `brief-packet:${hash(payload).slice(0, 24)}`,
      payload,
      evidenceIds: items.map((e) => e.id),
      estimatedInputTokens,
    });
    total += estimatedInputTokens;
    items = [];
  }
  for (const candidate of candidates) {
    let payload = serialize([...items, candidate], packets.length === 0);
    if (cost(payload) > budget.maxPacketInputTokens) {
      flush();
      payload = serialize([candidate], packets.length === 0);
    }
    if (packets.length >= budget.maxRequests) break;
    if (
      cost(payload) > budget.maxPacketInputTokens ||
      total + cost(payload) > budget.maxInputTokens
    )
      continue;
    items.push(candidate);
    selected.add(candidate.id);
  }
  flush();
  const representedPackages = [
    ...new Set(
      result.evidence.filter((e) => selected.has(e.id)).map((e) => e.packageId),
    ),
  ];
  return {
    packets,
    budget,
    estimatedInputTokens: total,
    representedPackages,
    omittedPackages: result.brief.boundaries
      .filter((b) => !representedPackages.includes(b.id))
      .map((b) => b.id),
    omittedEvidenceIds: result.evidence
      .filter((e) => !selected.has(e.id))
      .map((e) => e.id),
    estimateMethod: "utf8-byte-upper-estimate",
    warnings: [
      "Estimates conservatively count serialized UTF-8 bytes, not model-measured tokens. No inference or synthesis is reserved or performed.",
      "Boilerplate is retained in the brief but excluded from evidence packets. Omitted evidence is not reviewed.",
    ],
  };
}
