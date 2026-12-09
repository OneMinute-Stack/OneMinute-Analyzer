import type { Extracted } from "./extract.js";
import type {
  StructuralNode,
  StructuralMatch,
  StructuralChange,
} from "./types.js";
export function matchNodes(
  before: StructuralNode[],
  after: StructuralNode[],
  fileLineage: boolean,
) {
  if (before.length * after.length > 4_000_000)
    throw Error("Declaration matching budget exceeded");
  const matches: StructuralMatch[] = [],
    changes: StructuralChange[] = [];
  const key = (n: StructuralNode, all: StructuralNode[]) => {
    const parents: string[] = [];
    let p = all.find((x) => x.id === n.parentId);
    while (p && p.kind !== "file") {
      parents.unshift(`${p.kind}:${p.name}`);
      p = all.find((x) => x.id === p!.parentId);
    }
    return JSON.stringify([
      n.kind,
      n.kind === "file" ? "file" : n.name,
      parents,
    ]);
  };
  const oldGroups = new Map<string, StructuralNode[]>(),
    newGroups = new Map<string, StructuralNode[]>();
  for (const [list, map] of [
    [before, oldGroups],
    [after, newGroups],
  ] as const)
    for (const n of list) {
      const k = key(n, list);
      map.set(k, [...(map.get(k) ?? []), n]);
    }
  const paired = new Set<string>();
  if (fileLineage)
    for (const [k, old] of oldGroups) {
      const current = newGroups.get(k) ?? [];
      if (
        old.length === 1 &&
        current.length === 1 &&
        old[0].name !== "<anonymous>" &&
        ((old[0].parentId === null && current[0].parentId === null) ||
          matches.some(
            (m) =>
              m.status === "matched" &&
              m.before === old[0].parentId &&
              m.after === current[0].parentId,
          ))
      ) {
        const a = old[0],
          b = current[0];
        matches.push({
          before: a.id,
          after: b.id,
          status: "matched",
          basis:
            "unique-kind-name-and-declaration-context within observed file lineage",
        });
        paired.add(a.id);
        paired.add(b.id);
        const facets = Object.keys(a.fingerprints).filter(
          (k) =>
            a.fingerprints[k as keyof typeof a.fingerprints] !==
            b.fingerprints[k as keyof typeof b.fingerprints],
        );
        if (a.packageId !== b.packageId || a.moduleId !== b.moduleId)
          facets.push("ownership");
        if (facets.length)
          changes.push({ kind: "modified", before: a.id, after: b.id, facets });
      } else
        for (const a of old)
          for (const b of current)
            matches.push({
              before: a.id,
              after: b.id,
              status: "ambiguous",
              basis:
                "duplicate declaration context; ordinals do not establish continuity",
            });
    }
  const removed = before.filter((n) => !paired.has(n.id)),
    added = after.filter((n) => !paired.has(n.id));
  for (const a of removed.filter(
    (n) => !matches.some((m) => m.before === n.id && m.status === "ambiguous"),
  ))
    changes.push({
      kind: "removed",
      before: a.id,
      after: null,
      facets: ["declaration"],
    });
  for (const b of added.filter(
    (n) => !matches.some((m) => m.after === n.id && m.status === "ambiguous"),
  ))
    changes.push({
      kind: "added",
      before: null,
      after: b.id,
      facets: ["declaration"],
    });
  // Candidate only: matching kind/body and parent context does not establish continuity.
  for (const a of removed.filter((n) => n.kind !== "file"))
    for (const b of added.filter((n) => n.kind === a.kind)) {
      if (
        a.name !== b.name &&
        a.fingerprints.body &&
        a.fingerprints.body === b.fingerprints.body &&
        a.fingerprints.parameters === b.fingerprints.parameters
      )
        matches.push({
          before: a.id,
          after: b.id,
          status: "candidate",
          basis:
            "same kind, parameters and body; possible rename, not continuity",
        });
    }
  return { matches, changes };
}
export function multisetDifference<T>(
  before: T[],
  after: T[],
  key: (x: T) => string,
) {
  const remaining = [...after],
    removed: T[] = [];
  for (const item of before) {
    const i = remaining.findIndex((x) => key(x) === key(item));
    if (i < 0) removed.push(item);
    else remaining.splice(i, 1);
  }
  return { removed, added: remaining };
}
export function compareRelationships(
  before: Extracted,
  after: Extracted,
  matches: StructuralMatch[],
) {
  const correspondence = new Map(
    matches
      .filter((m) => m.status === "matched")
      .map((m) => [m.before, m.after]),
  );
  // Unchanged context files can use their unique evidence locator within the same path.
  for (const a of before.nodes)
    if (!correspondence.has(a.id)) {
      const bs = after.nodes.filter(
        (b) =>
          b.evidenceId === a.evidenceId && b.location.file === a.location.file,
      );
      if (
        bs.length === 1 &&
        (a.location.revisionId === bs[0].location.revisionId ||
          a.location.fileHash === bs[0].location.fileHash)
      )
        correspondence.set(a.id, bs[0].id);
    }
  const key = (e: Extracted["edges"][number]) =>
    JSON.stringify([
      e.kind,
      e.side === "before"
        ? (correspondence.get(e.source) ?? e.source)
        : e.source,
      e.side === "before" && e.target
        ? (correspondence.get(e.target) ?? e.target)
        : e.target,
      e.resolution,
      e.label,
    ]);
  return multisetDifference(before.edges, after.edges, key);
}
