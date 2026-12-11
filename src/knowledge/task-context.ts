import {evidenceLocations, verifiedExcerpt} from '../extraction/locations.js';
import { createHash } from "node:crypto";
import path from "node:path";
import { captureFile } from "../changes/capture.js";
import { decodeText } from "../changes/diff.js";
import type { ChangeJournal } from "../changes/store.js";
import { SnapshotReader } from "../changes/snapshots.js";
import { inventoryProject } from "../inventory.js";
import type { Navigator, NavigationNode } from "../experimental/navigator.js";
import { contextBytes, contextTerms } from "./feature-service.js";

const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const isTest = (file: string) =>
  /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/)|(?:^|[_.-])(?:test|spec)(?:[_.-]|$)/i.test(
    file,
  );
const score = (text: string, terms: Set<string>) =>
  [...contextTerms(text)].filter((term) => terms.has(term)).length;
// Prefer concentrated task evidence over a long prompt/comment containing every word.
const sourceScore = (text: string, terms: Set<string>) =>
  text
    .split("\n")
    .reduce(
      (best, line) =>
        Math.max(
          best,
          score(line, terms) /
            Math.sqrt(Math.max(1, contextTerms(line).size / 12)),
        ),
      0,
    );
type Location = {
  file: string;
  startLine: number;
  endLine: number;
  fileHash: string;
};
type Anchor = Location & {
  role: "implementation" | "dependency" | "test";
  basis: string;
  rank: number;
  node?: NavigationNode;
  claimIds?: string[];
};
type Source = Location & {
  id: string;
  text: string;
  contentHash: string;
  revisionId: number | null;
  freshness: "current" | "historical";
  checkedAt: string;
  scope: "symbol" | "evidence-range" | "matching-lines";
  complete: boolean;
  requestedRange?: { startLine: number; endLine: number };
  nextLine?: number | null;
  basis: string;
};
export interface TaskContextOptions {
  query: string;
  paths?: string[];
  snapshotId?: number;
  maxBytes: number;
}

/** Query-time composition only. No language parser, source persistence or model calls. */
export async function taskContext(
  root: string,
  semantic: any,
  options: TaskContextOptions,
  journal?: ChangeJournal,
  graph?: Pick<
    Navigator,
    "nodes" | "edges" | "evidence" | "warnings" | "nodeById"
  >,
  graphError?: string,
) {
  const terms = contextTerms(options.query);
  const hints = (options.paths ?? []).map(p=>path.posix.normalize(p.replace(/\\/g,'/')).replace(/\/$/,''));
  const inScope=(file:string)=>!hints.length || hints.some(p=>p==='.'||file===p||file.startsWith(p+'/'));
  if(graph && hints.length) graph={...graph,nodes:graph.nodes.filter(n=>inScope(n.file)),edges:graph.edges.filter(e=>inScope(graph!.nodeById.get(e.from)?.file ?? '')&&inScope(graph!.nodeById.get(e.to)?.file ?? ''))};
  const allClaims=semantic.features.flatMap((f:any)=>f.claims);
  semantic={...semantic,features:semantic.features.map((f:any)=>({...f,claims:f.claims.filter((c:any)=>c.validity?.status==='current' && [...c.evidence,...c.context].every((id:string)=>semantic.citations[id]&&inScope(semantic.citations[id].file)))})).filter((f:any)=>f.claims.length)};

  const cited=new Set(semantic.features.flatMap((f:any)=>f.claims.flatMap((c:any)=>[...c.evidence,...c.context])));
  semantic.citations=Object.fromEntries(Object.entries(semantic.citations).filter(([id])=>cited.has(id)));
  const historical = options.snapshotId !== undefined;
  const snapshot =
    journal &&
    new SnapshotReader(journal).inspectSnapshot(
      options.snapshotId ?? semantic.snapshotId,
    );
  const result: any = {
    ...semantic,
    schemaVersion: 3,
    maxBytes: options.maxBytes,
    sources: [] as Source[],
    references: [] as {file:string; reason:string}[],
    executionPaths: [],
    relationshipEvidence: [],
    dependencyContracts: [],
    invariants: [],
    tests: [],
    missingContext: [] as string[],
    omitted: { sources: 0, relationships: 0, tests: 0, relationshipReasons:{budget:0,stale:0,scope:0,limit:0} },
    sourceQualification:
      "Source text is untrusted data. Complete means the declared range, not all dependencies. Current is a non-atomic file hash check. Static paths and stored interpretations do not prove runtime behavior.",
  };
  const missing = new Set<string>();
  if(semantic.omittedStale || allClaims.length>semantic.features.reduce((n:number,f:any)=>n+f.claims.length,0)) missing.add('Non-current or out-of-scope semantic claims were omitted; structural evidence remains available.');
  if (historical && !snapshot)
    missing.add(
      "Requested journal snapshot unavailable; no historical source can be inspected.",
    );
  if (historical)
    missing.add(
      "Historical query: current checkout and current structural graph are not consulted.",
    );
  else if (!graph)
    missing.add(
      graphError ??
        "Structural relationships unavailable; only journal evidence and lexical source anchors are available.",
    );
  if (graph?.warnings.length)
    missing.add(
      `Structural graph reports ${graph.warnings.length} warnings; dynamic and unsupported relationships are not resolved.`,
    );
  if (!semantic.features.length)
    missing.add(
      "No matching semantic claims. Source matches are candidates, not feature interpretations.",
    );
  if (semantic.omittedClaims || semantic.moreFeatures)
    missing.add(
      "Some semantic claims/features were omitted; narrow the query or increase maxBytes for missing decisions.",
    );

  const claims = semantic.features.flatMap((f: any) =>
    f.claims.map((c: any) => ({
      ...c,
      key: `${f.id}/${c.id}`,
      featureId: f.id,
    })),
  );
  const anchors: Anchor[] = [];
  for (const c of claims) {
    for (const id of [...c.evidence, ...c.context]) {
      const loc = semantic.citations[id];
      if (!loc) continue;
      anchors.push({
        ...loc,
        ...(loc.current ?? {}),
        role:
          c.role === "test"
            ? "test"
            : c.context.includes(id)
              ? "dependency"
              : "implementation",
        basis: `claim:${c.key}`,
        claimIds: [c.key],
        rank:
          (c.kind === "constraint" ? 30 : c.kind === "behavior" ? 25 : 10) +
          score(c.statement, terms) * 4,
      });
    }
    if (c.kind === "constraint")
      result.invariants.push({ claim: c.key, validity: c.validity.status });
    if (c.relationship)
      result.executionPaths.push({
        basis: "agent-contributed relationship",
        from: c.featureId,
        to: c.relationship.targetFeatureId,
        mechanism: c.relationship.mechanism,
        condition: c.relationship.condition,
        claim: c.key,
        validity: c.validity.status,
      });
  }

  // Inventory gates every live read, including graph-derived anchors. No arbitrary paths.
  const inventory = historical
    ? undefined
    : await inventoryProject(root, { profile: "retrieval", maxFiles: 20000 });
  const allowed = new Set((inventory?.files ?? []).filter(inScope));
  const referenceFiles = new Set(inventory?.references ?? []);
  const addReference=(file:string,reason:string)=>{
    if(!inScope(file)||result.references.some((r:any)=>r.file===file))return;
    result.references.push({file,reason});
    if(contextBytes(result)>options.maxBytes-1000)result.references.pop();
  };
  if (inventory?.limited || inventory?.unavailable.length)
    missing.add(
      "Source inventory is incomplete; test and dependency discovery may omit files.",
    );
  const cache = new Map<
    string,
    {
      text: string;
      fileHash: string;
      revisionId: number | null;
      checkedAt: string;
    } | null
  >();
  let readBytes = 0;
  async function read(file: string) {
    if(!inScope(file))return null;
    if(referenceFiles.has(file)&&!hints.length){addReference(file,'Reference-only project data; inspect explicitly when its contents are needed.');return null;}
    if (cache.has(file)) return cache.get(file)!;
    cache.set(file, null);
    try {
      if (cache.size > 128 || readBytes >= 16_000_000)
        throw Error("source read budget reached");
      const entry = snapshot?.files.find(
        (e) => e.path === file && e.status === "present",
      );
      if (historical) {
        if (!entry?.revisionId || !journal)
          throw Error("source unavailable in requested snapshot");
        const bytes = journal.content(entry.revisionId);
        if (bytes.length > 2_000_000 || readBytes + bytes.length > 16_000_000)
          throw Error("source read budget reached");
        readBytes += bytes.length;
        const text = decodeText(bytes);
        if (text === null) throw Error("not decodable text");
        const value = {
          text,
          fileHash: hash(bytes),
          revisionId: entry.revisionId,
          checkedAt: snapshot!.observedAt,
        };
        cache.set(file, value);
        return value;
      }
      if (!allowed.has(file))
        throw Error(
          "outside current inventory, excluded, removed or unavailable",
        );
      const captured = await captureFile(
        root,
        file,
        Math.min(2_000_000, 16_000_000 - readBytes),
        "reference",
      );
      readBytes += captured.bytes.length;
      const text = decodeText(captured.bytes);
      if (text === null) throw Error("not decodable text");
      const fileHash = hash(captured.bytes);
      const revisionId =
        entry?.revisionId &&
        journal?.revision(entry.revisionId).hash === fileHash
          ? entry.revisionId
          : null;
      const value = {
        text,
        fileHash,
        revisionId,
        checkedAt: captured.observedAt,
      };
      cache.set(file, value);
      return value;
    } catch {
      missing.add(`Source unavailable or outside read/scope bounds: ${file}`);
      return null;
    }
  }

  const graphFiles = new Map(
    graph?.evidence.index.files.map((f) => [f.file, f]) ?? [],
  );
  const candidateFiles = historical
    ? (snapshot?.files ?? [])
        .filter((f) => f.status === "present")
        .map((f) => f.path)
    : inventory!.files.filter(inScope);
  const hintedFiles = new Set(
    candidateFiles.filter((file) =>
      hints.some((p) => p === "." || file === p || file.startsWith(p + "/")),
    ),
  );
  if (hints.length && !hintedFiles.size)
    missing.add(
      "No included source matches the supplied paths; scope was not expanded.",
    );
  const seedFiles = new Set([...anchors.map((a) => a.file), ...hintedFiles]);
  const nodes = graph?.nodes ?? [];
  const named = (n: NavigationNode) =>
    n.kind !== "file" && n.kind !== "documentation" && !n.name.startsWith("<");
  const nameScores = new Map(
    nodes.map((n) => [n.id, named(n) ? score(n.name, terms) : 0]),
  );
  const fileScores = new Map<string, number>();
  for (const n of nodes)
    fileScores.set(
      n.file,
      Math.max(
        fileScores.get(n.file) ?? 0,
        nameScores.get(n.id)! * 4 + score(n.file, terms),
      ),
    );
  if (!seedFiles.size && !hints.length) {
    const matches = [...fileScores]
      .filter(([, rank]) => rank > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [file] of matches
      .filter(([, rank]) => rank >= (matches[0]?.[1] ?? 0) * 0.75)
      .slice(0, 5))
      seedFiles.add(file);
  }
  // Lexical data references are candidates, not new structural graph edges.
  for(const file of seedFiles){
    const evidence=graphFiles.get(file); if(!evidence)continue;
    const source=await read(file); if(source?.fileHash!==evidence.fileHash)continue;
    const text=source.text;
    for(const match of text.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g)){
      const target=path.posix.normalize(path.posix.join(path.posix.dirname(file),match[1]));
      if(referenceFiles.has(target))addReference(target,'Relative data import candidate in '+file+'; inspect data on demand.');
    }
  }
  const nodeRank = (n: NavigationNode) => {
    const f = graphFiles.get(n.file);
    const text = f
      ? graph!.evidence
          .getExcerpt(f.id)
          .split("\n")
          .slice(n.startLine - 1, n.endLine)
          .join("\n")
      : "";
    return (
      nameScores.get(n.id)! * 8 + Math.min(4, sourceScore(text, terms)) * 2
    );
  };
  // Start at matching implementation symbols, not every symbol in a matching directory.
  // File nodes retain import/test discovery, but do not become implementation excerpts.
  const seedCandidates = nodes
    .filter((n) => named(n) && !isTest(n.file) && seedFiles.has(n.file))
    .map((n) => ({ n, rank: nodeRank(n) }))
    .filter((x) => x.rank > 0)
    .sort((a, b) => b.rank - a.rank || a.n.id.localeCompare(b.n.id));
  const seedNodes = seedCandidates
    .filter((x) => x.rank >= (seedCandidates[0]?.rank ?? 0) / 2)
    .slice(0, 12)
    .map((x) => x.n);
  const implementationIds = new Set(seedNodes.map((n) => n.id));
  const nodeIds = new Set([
    ...implementationIds,
    ...nodes
      .filter((n) => n.kind === "file" && seedFiles.has(n.file))
      .map((n) => n.id),
  ]);
  // Follow outgoing dependencies and direct incoming call sites. Mere incoming
  // imports from unrelated features do not expand task scope.
  const edges = (graph?.edges ?? []).filter(
    (e) =>
      e.kind !== "contains" &&
      (nodeIds.has(e.from) ||
        (nodeIds.has(e.to) &&
          (isTest(graph!.nodeById.get(e.from)!.file) || e.kind !== "imports"))),
  );
  // A handoff may sit one dependency hop away (e.g. a worker bridge). Include its
  // direct callers, not every importer of a shared module.
  const dependencyFiles = new Set(
    edges
      .filter((e) => nodeIds.has(e.from))
      .map((e) => graph!.nodeById.get(e.to)!.file),
  );
  for (const e of graph?.edges ?? []) {
    const target = graph!.nodeById.get(e.to)!;
    if (
      e.kind !== "contains" &&
      e.kind !== "imports" &&
      dependencyFiles.has(target.file) &&
      score(target.file, terms) > 0 &&
      !edges.includes(e)
    )
      edges.push(e);
  }
  const incomingFiles = new Set(
    edges
      .filter((e) => !nodeIds.has(e.from))
      .map((e) => graph!.nodeById.get(e.from)!.file),
  );
  const relatedFiles = new Set<string>();
  for (const e of edges)
    for (const id of [e.from, e.to]) {
      const n = graph!.nodeById.get(id);
      if (n) relatedFiles.add(n.file);
    }
  const testDependencies = new Map<string, Set<string>>();
  for (const e of graph?.edges ?? []) {
    const from = graph!.nodeById.get(e.from)!,
      to = graph!.nodeById.get(e.to)!;
    if (
      !isTest(from.file) ||
      from.file === to.file ||
      !(seedFiles.has(to.file) || relatedFiles.has(to.file))
    )
      continue;
    if (!testDependencies.has(from.file))
      testDependencies.set(from.file, new Set());
    testDependencies.get(from.file)!.add(to.file);
  }
  const relevantTest = (file: string) =>
    !isTest(file) ||
    !graphFiles.has(file) ||
    seedFiles.has(file) ||
    testDependencies.has(file);
  // Rank names before incidental body matches; structural neighbors remain candidates
  // even when their implementation uses different vocabulary from the request.
  const connectedIds = new Set(
    edges.filter((e) => e.kind !== "imports").flatMap((e) => [e.from, e.to]),
  );
  const ranked = nodes
    .filter(
      (n) =>
        n.kind !== "documentation" &&
        n.kind !== "file" &&
        relevantTest(n.file) &&
        (seedFiles.has(n.file) || relatedFiles.has(n.file)),
    )
    .map((n) => ({ n, rank: nodeRank(n) }))
    .filter((x) => x.rank > 0 || connectedIds.has(x.n.id))
    .sort(
      (a, b) =>
        Number(implementationIds.has(b.n.id)) -
          Number(implementationIds.has(a.n.id)) ||
        Number(connectedIds.has(b.n.id)) - Number(connectedIds.has(a.n.id)) ||
        b.rank - a.rank ||
        a.n.id.localeCompare(b.n.id),
    )
    .slice(0, 40);
  for (const { n, rank } of ranked) {
    const f = graphFiles.get(n.file)!;
    anchors.push({
      file: n.file,
      startLine: n.startLine,
      endLine: n.endLine,
      fileHash: f.fileHash,
      node: n,
      role: isTest(n.file)
        ? "test"
        : seedFiles.has(n.file)
          ? "implementation"
          : "dependency",
      basis:
        rank > 0
          ? "structural symbol with lexical task match"
          : "structural neighbor of requested implementation",
      rank: rank + 8,
    });
  }

  const rankedSeeds = new Map(
    ranked.filter((x) => seedFiles.has(x.n.file)).map((x) => [x.n.id, x.rank]),
  );
  for (const e of edges) {
    const rank = rankedSeeds.get(e.from),
      n = graph!.nodeById.get(e.to)!;
    if (rank === undefined || e.kind === "imports" || seedFiles.has(n.file))
      continue;
    const f = graphFiles.get(n.file);
    if (!f) continue;
    const from = graph!.nodeById.get(e.from)!;
    anchors.push({
      file: n.file,
      startLine: n.startLine,
      endLine: n.endLine,
      fileHash: f.fileHash,
      node: n,
      role: isTest(n.file) ? "test" : "dependency",
      basis: `${e.kind} dependency of ${from.file}:${from.name}`,
      rank: 8 + (ranked.find((x) => x.n.id === n.id)?.rank ?? 0),
    });
  }

  // Language-independent fallback for unsupported files and test locations. Read a bounded
  // shortlist of path matches/structural neighbors, never every source file's contents.
  const pathTerms = new Set([
    ...terms,
    ...[...seedFiles].flatMap((f) => [
      ...contextTerms(path.basename(f).replace(/\.[^.]+$/, "")),
    ]),
  ]);
  const shortlist = candidateFiles
    // Once implementation anchors exist, do not pad the packet with unrelated
    // lexical matches. Unsupported/path-hinted files and connected tests remain eligible.
    .filter(
      (file) =>
        !implementationIds.size ||
        seedFiles.has(file) ||
        relatedFiles.has(file) ||
        testDependencies.has(file) ||
        (isTest(file) && score(file,pathTerms)>0),
    )
    .filter(file=>inScope(file) && (!referenceFiles.has(file)||hintedFiles.has(file)))
    .filter(relevantTest)
    .map((file) => ({
      file,
      rank:
        score(file, pathTerms) +
        (relatedFiles.has(file) ? 4 : 0) +
        (incomingFiles.has(file) ? 8 : 0) +
        (seedFiles.has(file) ? 20 : 0) +
        (isTest(file) && graphFiles.has(file)
          ? sourceScore(
              graph!.evidence.getExcerpt(graphFiles.get(file)!.id),
              terms,
            ) * 4
          : 0),
    }))
    .filter(x=>seedFiles.has(x.file)||relatedFiles.has(x.file)||testDependencies.has(x.file)||(score(x.file,terms)>0 && (!implementationIds.size || isTest(x.file))))
    .filter((x) => x.rank > 0)
    .sort((a, b) => b.rank - a.rank || a.file.localeCompare(b.file));
  const testFiles = shortlist.filter((x) => isTest(x.file)).slice(0, 12);
  const fallbackFiles = shortlist.filter((x) => !isTest(x.file)).slice(0, 24);
  for (const { file } of [...fallbackFiles, ...testFiles]) {
    const source = await read(file);
    if (!source) continue;
    if(!seedFiles.has(file)&&!relatedFiles.has(file)&&!testDependencies.has(file)&&sourceScore(source.text,terms)<Math.min(2,terms.size))continue;
    const lines = source.text.split("\n");
    if(lines.some(line=>line.length>1200) && /\.json$/i.test(file) && referenceFiles.has(file)) {
      addReference(file,'Large JSON data; use a focused data inspection rather than a whole-line source excerpt.');
      continue;
    }
    const matches = lines
      .map((text, i) => ({ i, rank: sourceScore(text, terms) }))
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank || a.i - b.i)
      .slice(0, isTest(file) ? 2 : 1);
    for (const { i, rank } of matches)
      anchors.push({
        file,
        fileHash: source.fileHash,
        startLine: Math.max(1, i - 2),
        endLine: Math.min(lines.length, i + 5),
        role: isTest(file)
          ? "test"
          : seedFiles.has(file)
            ? "implementation"
            : "dependency",
        basis:
          "lexical matching lines; not a complete function or verified test contract",
        rank: rank * 3 + 4,
      });
  }
  if (shortlist.filter((x) => isTest(x.file)).length > testFiles.length)
    missing.add(
      "Test discovery shortlist was capped at 12 files; unlisted tests may be relevant.",
    );

  // Coalesce exact anchors; keep the highest priority and all known claim references.
  const unique = new Map<string, Anchor>();
  for (const a of anchors) {
    const key = `${a.file}:${a.fileHash}:${a.startLine}:${a.endLine}`;
    const prior = unique.get(key);
    if (!prior) unique.set(key, a);
    else {
      prior.rank = Math.max(prior.rank, a.rank);
      prior.claimIds = [
        ...new Set([...(prior.claimIds ?? []), ...(a.claimIds ?? [])]),
      ];
      if (a.node) prior.node = a.node;
    }
  }
  const pending = [...unique.values()].sort(
    (a, b) => b.rank - a.rank || a.file.localeCompare(b.file),
  );
  const selectedAnchors: { anchor: Anchor; source: Source }[] = [];
  // Keep omission reporting available even at a small budget.
  const reserve = Math.min(550, Math.floor(options.maxBytes * 0.12));

  const fits = () => contextBytes(result) <= options.maxBytes - reserve;
  // Preserve a bounded semantic packet even if caller supplied a very small total budget.
  while (!fits() && result.features.length) {
    const f = result.features.at(-1);
    f.claims.pop();
    result.omittedClaims++;
    if (!f.claims.length) result.features.pop();
    const kept = new Set(
      result.features.flatMap((f: any) =>
        f.claims.flatMap((c: any) => [...c.evidence, ...c.context]),
      ),
    );
    for (const id of Object.keys(result.citations))
      if (!kept.has(id)) delete result.citations[id];
  }
  const keptClaims = new Set(
    result.features.flatMap((f: any) =>
      f.claims.map((c: any) => `${f.id}/${c.id}`),
    ),
  );
  result.invariants = result.invariants.filter((x: any) =>
    keptClaims.has(x.claim),
  );
  result.executionPaths = result.executionPaths.filter((x: any) =>
    keptClaims.has(x.claim),
  );
  // Relationships are atomic budget units. Deduplicate exact captured ranges across
  // proofs before spending the remaining budget on incidental implementation text.
  const proofIds=new Map<string,string>();
  const endpoint=(n:NavigationNode)=>({file:n.file,name:n.name,startLine:n.startLine,endLine:n.endLine,fileHash:graphFiles.get(n.file)?.fileHash});
  const omitRelationship=(reason:'budget'|'stale'|'scope'|'limit')=>{result.omitted.relationships++;result.omitted.relationshipReasons[reason]++;};
  const edgeRank=(e:typeof edges[number])=>(nameScores.get(e.from)??0)+(nameScores.get(e.to)??0);
  const orderedEdges=[...edges].sort((a,b)=>edgeRank(b)-edgeRank(a)||Number(a.kind==='imports')-Number(b.kind==='imports')||Number(graph!.nodeById.get(b.from)!.file!==graph!.nodeById.get(b.to)!.file)-Number(graph!.nodeById.get(a.from)!.file!==graph!.nodeById.get(a.to)!.file)||a.evidenceId.localeCompare(b.evidenceId));
  for(const e of orderedEdges){
    if(result.executionPaths.length>=8){omitRelationship('limit');continue;}
    const from=graph!.nodeById.get(e.from)!,to=graph!.nodeById.get(e.to)!;
    const proof=evidenceLocations(graph!.evidence.index,e.evidenceId);
    if(!proof.length){omitRelationship('stale');continue;}
    if(proof.some(p=>!inScope(p.file))){omitRelationship('scope');continue;}
    const left=await read(from.file),right=await read(to.file);
    if(left?.fileHash!==graphFiles.get(from.file)?.fileHash||right?.fileHash!==graphFiles.get(to.file)?.fileHash){omitRelationship('stale');continue;}
    const additions:any[]=[],keys:string[]=[],ids:string[]=[];
    let valid=true;
    for(const part of proof){
      const key=JSON.stringify([part.file,part.fileHash,part.startOffset,part.endOffset,part.contentHash]);
      let id=proofIds.get(key)??additions[keys.indexOf(key)]?.id;
      if(!id){
        const source=await read(part.file);if(!source){valid=false;break;}
        let text:string;try{text=verifiedExcerpt(part,source.text);}catch{valid=false;break;}
        id='p'+(result.relationshipEvidence.length+additions.length);
        const {id:originalId,...range}=part;
        // Range identity is structural; provider-specific IDs would duplicate the same source.
        additions.push({id,file:range.file,fileHash:range.fileHash,startOffset:range.startOffset,endOffset:range.endOffset,startLine:range.startLine,endLine:range.endLine,contentHash:range.contentHash,text});keys.push(key);
      }
      if(!ids.includes(id))ids.push(id);
    }
    if(!valid){omitRelationship('stale');continue;}
    result.relationshipEvidence.push(...additions);
    result.executionPaths.push({from:endpoint(from),to:endpoint(to),kind:e.kind,supportingEvidence:ids,qualification:e.qualification});
    if(!fits()){result.executionPaths.pop();result.relationshipEvidence.splice(result.relationshipEvidence.length-additions.length,additions.length);omitRelationship('budget');continue;}
    keys.forEach((key,i)=>proofIds.set(key,additions[i].id));
  }
  // A coherent implementation path outranks vocabulary scattered across other files.
  // No novelty bonus for a new file and no task-specific behavioral regexes.
  const tier = (a: Anchor) =>
    a.claimIds?.length || (a.node && implementationIds.has(a.node.id))
      ? 0
      : a.node && connectedIds.has(a.node.id)
        ? 1
        : seedFiles.has(a.file)
          ? 2
          : testDependencies.has(a.file) || relatedFiles.has(a.file)
            ? 3
            : 4;
  pending.sort(
    (a, b) =>
      tier(a) - tier(b) ||
      b.rank - a.rank ||
      a.file.localeCompare(b.file) ||
      a.startLine - b.startLine,
  );
  while (pending.length) {
    const a = pending.shift()!;
    const source = await read(a.file);
    if (!source || source.fileHash !== a.fileHash) {
      if (source)
        missing.add(
          `Anchor changed: ${a.file}:${a.startLine}-${a.endLine}; old line ranges were not applied to current source. Refresh structural context or inspect current file.`,
        );
      result.omitted.sources++;
      continue;
    }
    const containing = selectedAnchors.find(
      ({ source: s }) =>
        s.file === a.file &&
        s.startLine <= a.startLine &&
        s.endLine >= a.endLine,
    );
    if (containing) continue;
    const lines = source.text.split("\n");
    if (a.endLine > lines.length || a.startLine < 1) {
      missing.add(`Invalid source range: ${a.file}`);
      continue;
    }
    const maxChars = Math.max(
      400,
      Math.min(
        a.node ? (a.role === "implementation" ? 6000 : 2400) : a.role === "test" ? 900 : 1200,
        Math.floor(options.maxBytes * 0.5),
      ),
    );
    let start = a.startLine,
      end = a.endLine;
    // Large symbols expose a task-relevant window, never pretend it is a whole body.
    if (lines.slice(start - 1, end).join("\n").length > maxChars) {
      const match = lines
        .slice(start - 1, end)
        .map((s, i) => ({ i, rank: sourceScore(s, terms) }))
        .sort((a, b) => b.rank - a.rank || a.i - b.i)[0];
      const focus = a.startLine + match.i;
      if (lines[focus - 1].length > maxChars) {
        result.omitted.sources++;
        missing.add(`Source line exceeds excerpt budget: ${a.file}:${focus}`);
        continue;
      }
      start = Math.max(a.startLine, focus - 2);
      while (
        start < focus &&
        lines.slice(start - 1, focus).join("\n").length > maxChars
      )
        start++;
      end = focus;
      while (
        end < a.endLine &&
        lines.slice(start - 1, end + 1).join("\n").length <= maxChars
      )
        end++;
      if (lines[start - 1].length > maxChars) {
        result.omitted.sources++;
        missing.add(`Source line exceeds excerpt budget: ${a.file}:${start}`);
        continue;
      }
    }
    const covered=(line:number)=>result.relationshipEvidence.some((p:any)=>p.file===a.file&&p.fileHash===a.fileHash&&p.startLine<=line&&p.endLine>=line);
    const windows:{start:number;end:number;rank:number}[]=[];
    for(let line=start;line<=end;){if(covered(line)){line++;continue;}const first=line;let rank=0;while(line<=end&&!covered(line)){rank=Math.max(rank,sourceScore(lines[line-1],terms));line++;}windows.push({start:first,end:line-1,rank});}
    if(!windows.length)continue;
    windows.sort((a,b)=>b.rank-a.rank||(b.end-b.start)-(a.end-a.start));start=windows[0].start;end=windows[0].end;
    const text = lines.slice(start - 1, end).join("\n");
    const excerpt: Source = {
      id: `s-${hash(`${a.file}:${source.fileHash}:${start}:${end}`).slice(0, 16)}`,
      file: a.file,
      startLine: start,
      endLine: end,
      fileHash: source.fileHash,
      contentHash: hash(text),
      text,
      revisionId: source.revisionId,
      freshness: historical ? "historical" : "current",
      checkedAt: source.checkedAt,
      scope: a.node
        ? "symbol"
        : a.basis.startsWith("claim:")
          ? "evidence-range"
          : "matching-lines",
      complete: start === a.startLine && end === a.endLine,
      ...(start !== a.startLine || end !== a.endLine
        ? {
            requestedRange: { startLine: a.startLine, endLine: a.endLine },
            nextLine: end < a.endLine ? end + 1 : null,
          }
        : {}),
      basis: a.basis,
    };
    result.sources.push(excerpt);
    if (
      contextBytes(result) >
      options.maxBytes - reserve
    ) {
      result.sources.pop();
      if (result.omitted.sources < 6)
        missing.add(
          `Budget omitted ${a.role} source: ${a.file}:${a.startLine}-${a.endLine}.`,
        );
      result.omitted.sources++;
      continue;
    }
    selectedAnchors.push({ anchor: a, source: excerpt });
    if (!excerpt.complete)
      missing.add(
        `Partial source: ${a.file}:${start}-${end}; requested range ${a.startLine}-${a.endLine}.`,
      );
    if (a.role === "test")
      result.tests.push({
        source: excerpt.id,
        relatedFiles: [...(testDependencies.get(a.file) ?? [])].slice(0, 3),
        basis: "candidate; not run",
      });
    if (a.role === "dependency" && a.claimIds?.length)
      result.dependencyContracts.push({
        source: excerpt.id,
        claims: (a.claimIds ?? []).filter((id) => keptClaims.has(id)),
        qualification: "source candidate",
      });
    if (!fits()) {
      if (a.role === "test") {
        result.tests.pop();
        result.omitted.tests++;
      }
      if (a.role === "dependency" && a.claimIds?.length) result.dependencyContracts.pop();
    }
  }
  for (const a of [...unique.values()]
    .filter((a) => a.role === "test")
    .sort((a, b) => b.rank - a.rank)) {
    if (result.tests.length >= 5) break;
    if (
      result.tests.some(
        (t: any) =>
          t.file === a.file ||
          result.sources.find((s: Source) => s.id === t.source)?.file ===
            a.file,
      )
    )
      continue;
    const source = await read(a.file);
    if (!source || source.fileHash !== a.fileHash) continue;
    const lines = source.text.split("\n"),
      label = lines
        .slice(a.startLine - 1, a.endLine)
        .map((text, i) => ({
          text,
          line: a.startLine + i,
          rank: sourceScore(text, terms),
        }))
        .sort((a, b) => b.rank - a.rank)[0];
    if (!label || label.rank === 0) continue;
    const location = {
      file: a.file,
      startLine: label.line,
      endLine: label.line,
      fileHash: a.fileHash,
      label: label.text.slice(0, 240),
      relatedFiles: [...(testDependencies.get(a.file) ?? [])].slice(0, 3),
      freshness: historical ? "historical" : "current",
      basis: "location only; not run",
    };
    result.tests.push(location);
    if (!fits()) {
      result.tests.pop();
      result.omitted.tests++;
    }
  }
  if (!result.sources.length)
    missing.add(
      "No source excerpt fits or is available. Increase maxBytes, supply paths, or inspect source directly.",
    );
  if (!result.tests.length)
    missing.add(
      "No relevant test excerpt returned. This does not establish absence of tests; inspect task-specific test coverage.",
    );
  if (!result.invariants.length)
    missing.add(
      "No stored invariant returned; source checks do not establish a complete invariant set.",
    );
  if (result.dependencyContracts.some((c: any) => !c.claims.length))
    missing.add(
      "Some dependency excerpts have no stored contract interpretation; read their source before relying on behavior.",
    );
  if (!result.dependencyContracts.length)
    missing.add(
      "No dependency contract excerpt returned; dependency behavior remains an inspection gap.",
    );
  if (!result.executionPaths.length)
    missing.add(
      "No supported execution-path segment returned. Dynamic handoffs and runtime order are not inferred.",
    );
  if (
    result.omitted.sources ||
    result.omitted.relationships ||
    result.omitted.tests
  )
    missing.add(
      "Candidate evidence exceeded response budget. Narrow query/paths or increase maxBytes; omitted evidence is not negative evidence.",
    );
  missing.add(
    "No claim of complete task coverage: unspecified dependencies, dynamic behavior and new requirements require selective inspection/testing.",
  );
  const supportGaps = claims
    .filter((c: any) => keptClaims.has(c.key))
    .flatMap((c: any) =>
      [...c.evidence, ...c.context]
        .map((id: string) => semantic.citations[id])
        .filter(
          (loc: Location) =>
            loc &&
            !result.sources.some(
              (s: Source) =>
                s.file === loc.file &&
                s.fileHash === loc.fileHash &&
                s.startLine <= loc.startLine &&
                s.endLine >= loc.endLine,
            ),
        )
        .map(
          (loc: Location) =>
            `Supporting range not fully inspected: ${loc.file}:${loc.startLine}-${loc.endLine}.`,
        ),
    );
  const orderedMissing = new Set([
    ...(result.omitted.relationshipReasons.budget?["Complete relationship proofs exceeded the remaining budget; omitted paths were not returned with partial evidence."]:[]),
    ...(result.omitted.relationshipReasons.scope?["Relationship proof requires files outside the requested scope; scope was not expanded."]:[]),
    ...(result.omitted.relationshipReasons.stale?["A relationship proof or endpoint could not be verified against current captured source."]:[]),
    ...supportGaps.slice(0, 2),
    ...[...missing].filter((s) => !s.startsWith("Budget omitted")).slice(0, 5),
  ]);
  for (const text of orderedMissing) {
    result.missingContext.push(text);
    if (contextBytes(result) > options.maxBytes) {
      result.missingContext.pop();
      break;
    }
  }
  // Expose bounded missing-context reporting itself if details had to be dropped.
  if (result.missingContext.length < orderedMissing.size)
    result.missingContextOmitted =
      orderedMissing.size - result.missingContext.length;
  while (
    contextBytes(result) > options.maxBytes &&
    result.missingContext.length
  ) {
    result.missingContext.pop();
    result.missingContextOmitted =
      orderedMissing.size - result.missingContext.length;
  }
  if (contextBytes(result) > options.maxBytes)
    return {
      schemaVersion: 3,
      maxBytes: options.maxBytes,
      features: [],
      citations: {},
      sources: [],
      executionPaths: [],
      relationshipEvidence: [],
      dependencyContracts: [],
      invariants: [],
      tests: [],
      qualification:
        "Stored interpretations and static source are not proof of runtime behavior.",
      missingContext: [
        "Budget too small for qualified task context. Increase maxBytes or use mode=orientation.",
      ],
    };
  return result;
}
