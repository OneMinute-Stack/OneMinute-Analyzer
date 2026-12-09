import { concernPresentation } from "../src/change-explanation/concerns.js";
import React, { useMemo, useState, useEffect, useRef } from "react";
import {
  behaviorPresentation,
  completeSentences,
} from "./behaviorPresentation.js";
import {
  ReactFlow,
  Controls,
  Handle,
  Position,
  MarkerType,
  useNodesInitialized,
  useReactFlow,
  useUpdateNodeInternals,
  type Node,
  type Edge,
  type NodeProps,
} from "@xyflow/react";
import type {
  FunctionalExplanation,
  RequestCitation,
  ComponentRejection,
} from "../src/change-explanation/request.js";
export type SavedBehavior = {
  id: string;
  status: string;
  model: string;
  explanation: FunctionalExplanation;
  citations: Record<string, RequestCitation>;
  relations: {
    id: string;
    source: string;
    target: string;
    kind: string;
    sourceCitation: string;
    targetCitation: string;
  }[];
  limitations: string[];
  latencyMs: number;
  authoredBy?: string;
  validationErrors: string[];
  rejectedComponents?: ComponentRejection[];
  validationWarnings?: string[];
};
type ChangeCount = {
  path: string;
  addedLines: number | null;
  removedLines: number | null;
};
type FeatureNode = Node<
  {
    title: string;
    text: string;
    concern: boolean;
    changed: boolean;
    vertical?: boolean;
    step?: number;
    incoming?: Position;
    outgoing?: Position;
    onOpenDiff?: () => void;
    counts?: { added: number | null; removed: number | null; files: number };
  },
  "feature"
>;
function Feature({ data }: NodeProps<FeatureNode>) {
  return (
    <>
      <Handle
        type="target"
        position={
          data.incoming ?? (data.vertical ? Position.Top : Position.Left)
        }
      />
      <div className="rb-feature-title">
        {data.step ? (
          <span className="rb-step-number">{data.step}</span>
        ) : (
          <i />
        )}
        {data.title}
        {data.concern && <span title="Review concern">△</span>}
      </div>
      <p>{data.text}</p>
      <div className="rb-step-footer">
        {data.counts && (
          <span
            className="rb-step-counts"
            title="Net line changes in the related files; shared files may appear on multiple steps."
          >
            <span className="cc-plus">+{data.counts.added ?? "?"}</span>
            <span className="cc-minus">−{data.counts.removed ?? "?"}</span>
            <small>
              {data.counts.files} related{" "}
              {data.counts.files === 1 ? "file" : "files"}
            </small>
          </span>
        )}
        <button
          type="button"
          className="rb-see-changes nodrag nopan"
          onClick={data.onOpenDiff}
        >
          See Changes ↗
        </button>
      </div>
      <Handle
        type="source"
        position={
          data.outgoing ?? (data.vertical ? Position.Bottom : Position.Right)
        }
      />
    </>
  );
}
const nodeTypes = { feature: Feature };
function LegacyBehaviorGraph({
  record,
  onOpenDiff,
  chatNodes = [],
  onChatNode,
}: {
  record: SavedBehavior;
  onOpenDiff: (files: string[]) => void;
  chatNodes?: string[];
  onChatNode?: (id:string)=>void;
}) {
  const [side, setSide] = useState<"before" | "after">("after"),
    [selected, setSelected] = useState<string>(),
    [citation, setCitation] = useState<string>();
  const presentation = useMemo(
    () => behaviorPresentation(record.explanation, record.citations),
    [record],
  );
  const { nodes, edges } = useMemo(() => {
    const groups = presentation.groups,
      links = presentation.relationships;
    const ranks = new Map<string, number>(),
      queue = groups
        .filter((g) => !links.some((e) => e.target === g.id))
        .map((g) => g.id);
    if (!queue.length && groups.length) queue.push(groups[0].id);
    queue.forEach((id) => ranks.set(id, 0));
    for (let i = 0; i < queue.length; i++)
      for (const e of links.filter((e) => e.source === queue[i]))
        if (!ranks.has(e.target)) {
          ranks.set(e.target, ranks.get(e.source)! + 1);
          queue.push(e.target);
        }
    const rows = new Map<number, number>();
    const nodes: FeatureNode[] = groups.map((g) => {
      const col = ranks.get(g.id) ?? 0,
        row = rows.get(col) ?? 0;
      rows.set(col, row + 1);
      return {
        id: g.id,
        type: "feature",
        position: { x: col * 380, y: row * 280 },
        className: `rb-feature ${side === "after" ? "rb-after" : ""}`,
        data: {
          onOpenDiff: () =>
            onOpenDiff(
              g.citations
                .map((id) => record.citations[id]?.file)
                .filter(Boolean),
            ),
          title: g.title,
          text:
            completeSentences(g[side])[0] ??
            "Description unfinished. Inspect the saved evidence.",
          changed: side === "after",
          concern:
            side === "after" &&
            concernPresentation(record.explanation.concerns).warnings.some(
              (c) => c.citations.some((id) => g.citations.includes(id)),
            ),
        },
      };
    });
    const edges: Edge[] = links.map((e, i) => ({
      id: String(i),
      source: e.source,
      target: e.target,
      label: undefined,
      type: "default",
      style: { stroke: "#647e72", strokeWidth: 1.4 },
      markerEnd: { type: MarkerType.ArrowClosed, color: "#647e72" },
      labelStyle: { fontSize: 11, fill: "#bac8c0" },
      labelBgStyle: { fill: "#101913" },
      labelBgPadding: [7, 5],
      labelBgBorderRadius: 5,
    }));
    return { nodes, edges };
  }, [record, side, presentation, onOpenDiff]);
  const previouslyUnavailable =
    presentation.groups.length > 0 &&
    presentation.groups.every((g) =>
      /\bunavailable\b|\bbut no\b|\bnot available\b/i.test(g.before),
    );
  const group = record.explanation.groups.find((g) => g.id === selected),
    source = citation ? record.citations[citation] : undefined;
  return (
    <section className="rb-workspace" aria-label="Behavioral change graph">
      <div className="rb-heading">
        <div>
          <h2>{record.explanation.title}</h2>
          <small>
            {side === "after"
              ? "What this request changed"
              : "What was available before this request"}
          </small>
        </div>
        <div
          className="cc-canvas-actions"
          role="group"
          aria-label="Behavior perspective"
        >
          {(["before", "after"] as const).map((value) => (
            <button
              key={value}
              className={`cc-request-action ${side === value ? "cc-request-action-primary" : "cc-request-action-usage"}`}
              aria-pressed={side === value}
              onClick={() => {
                setSide(value);
                setCitation(undefined);
              }}
            >
              {value === "before" ? "Before" : "After"}
            </button>
          ))}
        </div>
      </div>
      {side === "before" ? (
        <div className="rb-before-story">
          <span>BEFORE THIS REQUEST</span>
          <h3>{record.explanation.title}</h3>
          {previouslyUnavailable ? (
            <>
              <p className="rb-before-summary">
                This capability was not available before this request.
              </p>
              <button onClick={() => setSelected(presentation.groups[0].id)}>
                Inspect previous implementation ↗
              </button>
            </>
          ) : (
            presentation.groups.map((g) => (
              <button key={g.id} onClick={() => setSelected(g.id)}>
                {completeSentences(g.before)[0] ??
                  "Previous behavior is not clearly described."}
                <small>View evidence ↗</small>
              </button>
            ))
          )}
          <p>Connections captured after the change are not shown here.</p>
        </div>
      ) : (
        <ReactFlow
          proOptions={{ hideAttribution: true }}
          key={record.id + side}
          nodes={nodes.map((n) => ({ ...n, selected: chatNodes.includes(`group:${n.id}`) }))}
          onNodeClick={(_,node)=>onChatNode?.(`group:${node.id}`)}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesConnectable={false}
          deleteKeyCode={null}
          fitView
          fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
          minZoom={0.25}
          maxZoom={1.6}
          colorMode="dark"
        >
          <Controls showInteractive={false} />
        </ReactFlow>
      )}
      {concernPresentation(record.explanation.concerns).warnings.length > 0 &&
        side === "after" && (
          <div className="rb-concerns">
            {concernPresentation(record.explanation.concerns).warnings.map(
              (c, i) => (
                <button
                  key={i}
                  onClick={() => {
                    setSelected(undefined);
                    setCitation(c.citations[0]);
                  }}
                >
                  △ {c.text}
                </button>
              ),
            )}
          </div>
        )}
      <div className="rb-secondary">
        {presentation.support.length > 0 && (
          <details>
            <summary>
              Tests & documentation · {presentation.support.length}
            </summary>
            {presentation.support.map((g) => (
              <button
                className="cc-tool"
                key={g.id}
                onClick={() => setSelected(g.id)}
              >
                {g.title} ↗
              </button>
            ))}
          </details>
        )}
        {record.status === "partial" && (
          <details className="rb-validation">
            <summary role="status">
              Partial validation · {record.rejectedComponents?.length ?? 0}{" "}
              rejected components · {record.validationWarnings?.length ?? 0}{" "}
              warnings
            </summary>
            <p>
              Only accepted components are drawn. Original model output is
              preserved; citation checks do not prove behavioral correctness.
            </p>
            {record.rejectedComponents?.map((r, i) => (
              <p key={"r" + i}>
                Rejected {r.component}: {r.label} — {r.reasons.join("; ")}
              </p>
            ))}
            {record.validationWarnings?.map((w, i) => (
              <p key={"w" + i}>{w}</p>
            ))}
          </details>
        )}
      </div>
      <details className="rb-limitations">
        <summary>Coverage and interpretation limits</summary>
        {[
          ...new Set([
            ...record.limitations,
            ...record.explanation.limitations,
          ]),
        ].map((t, i) => (
          <p key={i}>{t}</p>
        ))}
        <p>
          {record.model} · {record.latencyMs} ms · citations validated;
          behavioral correctness is not proven.
        </p>
      </details>
      {(group || source) && (
        <aside className="rb-inspector" aria-label="Behavior evidence">
          <button
            className="cc-panel-close"
            aria-label="Close behavior evidence"
            onClick={() => {
              setSelected(undefined);
              setCitation(undefined);
            }}
          >
            ×
          </button>
          {group && (
            <>
              <h3>{group.title}</h3>
              <div className="rb-behavior-points">
                {completeSentences(group[side]).map((sentence, i) => (
                  <p key={i}>{sentence}</p>
                ))}
                {!completeSentences(group[side]).length && (
                  <p>
                    No complete description was returned for this component.
                  </p>
                )}
              </div>
              <details>
                <summary>Original model wording</summary>
                <p>{group[side]}</p>
              </details>
              <h4>Supporting source</h4>
              {group.citations.map((id) => (
                <button
                  className="cc-tool"
                  key={id}
                  onClick={() => setCitation(id)}
                >
                  {record.citations[id].file} · {record.citations[id].side}
                </button>
              ))}
              <details>
                <summary>Relationship evidence</summary>
                {record.explanation.relationships
                  .filter((e) => e.source === group.id || e.target === group.id)
                  .map((e, i) => (
                    <p key={i}>
                      {e.label}
                      {e.evidenceIds
                        .flatMap((id) => {
                          const r = record.relations.find((r) => r.id === id);
                          return r ? [r.sourceCitation, r.targetCitation] : [];
                        })
                        .map((id, j) => (
                          <button
                            className="cc-tool"
                            key={j}
                            onClick={() => setCitation(id)}
                          >
                            {record.citations[id].file} ·{" "}
                            {record.citations[id].side}
                          </button>
                        ))}
                    </p>
                  ))}
              </details>
            </>
          )}
          {source && (
            <>
              <h4>
                {source.file} · {source.side}
              </h4>
              <p className="cc-meta">Immutable revision {source.revision}</p>
              <pre>{source.text}</pre>
            </>
          )}
        </aside>
      )}
    </section>
  );
}

export function RequestBehaviorGraph({
  record,
  changes = [],
  onOpenDiff,
  chatNodes = [],
  onChatNode,
}: {
  record: SavedBehavior;
  changes?: ChangeCount[];
  onOpenDiff: (files: string[]) => void;
  chatNodes?: string[];
  onChatNode?: (id:string)=>void;
}) {
  return record.explanation.story ? (
    <StoryGraph record={record} changes={changes} onOpenDiff={onOpenDiff} chatNodes={chatNodes} onChatNode={onChatNode} />
  ) : (
    <LegacyBehaviorGraph record={record} onOpenDiff={onOpenDiff} chatNodes={chatNodes} onChatNode={onChatNode} />
  );
}
function StoryGraph({
  record,
  changes,
  onOpenDiff,
  chatNodes = [],
  onChatNode,
}: {
  record: SavedBehavior;
  changes: ChangeCount[];
  onOpenDiff: (files: string[]) => void;
  chatNodes?: string[];
  onChatNode?: (id:string)=>void;
}) {
  const story = record.explanation.story!;
  const [side, setSide] = useState<"before" | "after">("after"),
    [evidence, setEvidence] = useState<string[]>([]),
    [citation, setCitation] = useState<string>();
  const show = (ids: string[]) => {
    setEvidence(ids);
    setCitation(undefined);
  };
  const source = citation ? record.citations[citation] : undefined;
  const countsFor = (ids: string[]) => {
    const paths = new Set(ids.map((id) => record.citations[id]?.file));
    const files = changes.filter((f) => paths.has(f.path));
    return {
      files: files.length,
      added: files.some((f) => f.addedLines === null)
        ? null
        : files.reduce((sum, f) => sum + f.addedLines!, 0),
      removed: files.some((f) => f.removedLines === null)
        ? null
        : files.reduce((sum, f) => sum + f.removedLines!, 0),
    };
  };
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [heights, setHeights] = useState<Record<string, number>>({});
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((old) =>
        Math.abs(old.width - width) < 1 && Math.abs(old.height - height) < 1
          ? old
          : { width, height },
      );
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [side]);
  const count = story.steps.length,
    gap = 48,
    padding = 32;
  const cardWidth = Math.max(300, Math.min(420, size.width - 2 * padding));
  const cardHeight = Math.max(190, ...Object.values(heights));
  const candidates = Array.from({ length: count }, (_, i) => {
    const columns = i + 1,
      rows = Math.ceil(count / columns);
    const width = columns * cardWidth + (columns - 1) * gap,
      height = rows * cardHeight + (rows - 1) * gap;
    return {
      columns,
      rows,
      zoom: Math.min(
        1.15,
        (size.width - 2 * padding) / width,
        (size.height - 2 * padding) / height,
      ),
    };
  });
  // Prefer a vertical flow when it remains readable; otherwise use the best-fitting wrapped flow.
  const best =
    candidates[0].zoom >= 0.95
      ? candidates[0]
      : candidates.reduce((a, b) => (b.zoom > a.zoom + 0.03 ? b : a));
  const slots = story.steps.map((_, i) => {
    const row = Math.floor(i / best.columns),
      col = i % best.columns;
    return { row, col: row % 2 ? best.columns - 1 - col : col };
  });
  const direction = (
    a: { row: number; col: number },
    b: { row: number; col: number },
  ) =>
    a.row !== b.row
      ? Position.Bottom
      : a.col < b.col
        ? Position.Right
        : Position.Left;
  const opposite = (p: Position) =>
    p === Position.Bottom
      ? Position.Top
      : p === Position.Right
        ? Position.Left
        : Position.Right;
  const nodes: FeatureNode[] = story.steps.map((step, i) => ({
    id: String(i),
    type: "feature",
    position: {
      x: slots[i].col * (cardWidth + gap),
      y: slots[i].row * (cardHeight + gap),
    },
    style: { width: cardWidth },
    ...(heights[String(i)]
      ? { measured: { width: cardWidth, height: heights[String(i)] } }
      : {}),
    className: "rb-feature rb-after rb-story-step",
    data: {
      onOpenDiff: () =>
        onOpenDiff(
          step.citations
            .map((id) => record.citations[id]?.file)
            .filter(Boolean),
        ),
      title: step.title,
      text: step.text,
      concern: false,
      changed: true,
      step: i + 1,
      incoming: i ? opposite(direction(slots[i - 1], slots[i])) : Position.Top,
      outgoing:
        i < count - 1 ? direction(slots[i], slots[i + 1]) : Position.Bottom,
      counts: countsFor(step.citations),
    },
  }));
  // Arrows retain explanation order when the layout wraps; they are not runtime topology.
  const edges: Edge[] = story.steps
    .slice(1)
    .map((_, i) => ({
      id: String(i),
      source: String(i),
      target: String(i + 1),
      type: "smoothstep",
      style: { stroke: "#77a88b", strokeWidth: 1.8 },
      markerEnd: { type: MarkerType.ArrowClosed, color: "#77a88b" },
    }));
  const layoutKey = JSON.stringify([
    record.id,
    size,
    cardWidth,
    cardHeight,
    best.columns,
  ]);
  return (
    <section
      className={`rb-workspace rb-story rb-story-${side}`}
      aria-label="What changed and how it works"
    >
      {concernPresentation(record.explanation.concerns).warnings.length > 0 && (
        <div
          className="rb-concerns"
          role="status"
          aria-label="Potential implementation issues"
        >
          {concernPresentation(record.explanation.concerns).warnings.map(
            (concern, i) => (
              <button key={i} onClick={() => show(concern.citations)}>
                Potential issue: {concern.text}
              </button>
            ),
          )}
        </div>
      )}
      <div className="rb-heading">
        <span className="rb-story-kicker">
          {side === "before" ? "BEFORE CHANGES" : "THE CHANGE"}
        </span>
        <div
          className="cc-canvas-actions"
          role="group"
          aria-label="Behavior perspective"
        >
          {(["before", "after"] as const).map((value) => (
            <button
              key={value}
              className={`cc-request-action ${side === value ? "cc-request-action-primary" : "cc-request-action-usage"}`}
              aria-pressed={side === value}
              onClick={() => {
                setSide(value);
                setEvidence([]);
                setCitation(undefined);
              }}
            >
              {value === "before" ? "Before" : "After"}
            </button>
          ))}
        </div>
      </div>
      {side === "after" && (
        <div className="rb-story-intro">
          <h2>{story.what.text}</h2>
        </div>
      )}
      {side === "after" ? (
        <>
          <div className="rb-story-how">
            <span className="rb-reading-direction">
              Follow the numbered steps ↓
            </span>
          </div>
          <div className="rb-story-canvas" ref={canvas}>
            <ReactFlow
              proOptions={{ hideAttribution: true }}
              nodes={nodes.map(n=>({...n,selected:chatNodes.includes(`step:${n.id}`)}))}
              onNodeClick={(_,node)=>onChatNode?.(`step:${node.id}`)}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={(changes) => {
                const measured = changes.filter(
                  (c) => c.type === "dimensions" && c.dimensions,
                );
                if (measured.length)
                  setHeights((old) => {
                    const next = { ...old };
                    let changed = false;
                    for (const c of measured)
                      if (
                        c.type === "dimensions" &&
                        c.dimensions &&
                        Math.abs((old[c.id] ?? 0) - c.dimensions.height) > 1
                      ) {
                        next[c.id] = c.dimensions.height;
                        changed = true;
                      }
                    return changed ? next : old;
                  });
              }}
              nodesFocusable={false}
              elementsSelectable={false}
              nodesDraggable={false}
              nodesConnectable={false}
              deleteKeyCode={null}
              minZoom={0.3}
              maxZoom={1.6}
              colorMode="dark"
            >
              <AutoFrame layoutKey={layoutKey} />
              <Controls
                showInteractive={false}
                fitViewOptions={{
                  padding: "32px",
                  minZoom: 0.3,
                  maxZoom: 1.15,
                }}
              />
            </ReactFlow>
          </div>
          <div className="rb-story-outcomes">
            {story.outcomes.map((o, i) => (
              <button
                key={i}
                onClick={() =>
                  onOpenDiff(
                    o.citations
                      .map((id) => record.citations[id]?.file)
                      .filter(Boolean),
                  )
                }
              >
                {o.text}
                <span>↗</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <div className="rb-story-before-space">
          <h2>{story.before.text}</h2>
        </div>
      )}

      {evidence.length > 0 && (
        <aside className="rb-inspector" aria-label="Behavior evidence">
          <button
            className="cc-panel-close"
            aria-label="Close behavior evidence"
            onClick={() => {
              setEvidence([]);
              setCitation(undefined);
            }}
          >
            ×
          </button>
          <h3>What supports this explanation</h3>
          {evidence.map((id) => (
            <button
              key={id}
              className="cc-tool"
              onClick={() => setCitation(id)}
            >
              {record.citations[id].file} · {record.citations[id].side}
            </button>
          ))}
          {source && <pre>{source.text}</pre>}
        </aside>
      )}
    </section>
  );
}

function AutoFrame({ layoutKey }: { layoutKey: string }) {
  const initialized = useNodesInitialized(),
    { fitView } = useReactFlow(),
    updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    if (!initialized) return;
    let cancelled = false,
      frame = 0;
    void document.fonts.ready.then(() => {
      if (cancelled) return;
      frame = requestAnimationFrame(() => {
        updateNodeInternals(["0", "1", "2", "3", "4", "5"]);
        frame = requestAnimationFrame(() => {
          if (!cancelled)
            void fitView({
              padding: "32px",
              minZoom: 0.3,
              maxZoom: 1.15,
              duration: 0,
            });
        });
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [initialized, layoutKey, fitView, updateNodeInternals]);
  return null;
}
