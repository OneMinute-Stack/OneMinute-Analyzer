import {cachedRequest,peekRequest,storeRequest} from './requestCache.js';
import {RequestChat} from "./RequestChat.js";
import React, { useEffect, useRef, useState } from "react";
import { GitCompareArrows, ChartNoAxesColumnIncreasing } from "lucide-react";
import type { RequestHistory } from "../src/agents/requests.js";
import type { Change, ChangeDiff, DiffHunk } from "../src/changes/types.js";
import "./changes.css";
import { openCodeFiles } from "./codeFilesNavigation.js";
import { subscribeTasks } from "./taskEvents.js";
import { TokenUsage } from "./TokenUsage.js";
import {
  RequestBehaviorGraph,
  type SavedBehavior,
} from "./RequestBehaviorGraph.js";
type Overview = ReturnType<RequestHistory["list"]> & {
  automaticExplanation?: { enabled: boolean; enabledAt: string } | null;
};
type Task = ReturnType<RequestHistory["inspect"]>;
type FileDiff = {
  path: string;
  previousRevisionId: number | null;
  currentRevisionId: number | null;
  previousContent: string | null;
  currentContent: string | null;
  hunks: DiffHunk[];
  addedLines: number | null;
  removedLines: number | null;
  status?: string;
  diffStatus?: string;
};
async function get(url: string, signal?: AbortSignal) {
  const r = await fetch(url, { signal });
  const data = await r.json();
  if (!r.ok) throw Error(data.error ?? "Unable to load captured requests.");
  return data;
}
function ExactDiff({ diff }: { diff: FileDiff }) {
  return (
    <div className="cc-request-diff">
      <p className="cc-meta">
        Revisions {diff.previousRevisionId ?? "∅"} →{" "}
        {diff.currentRevisionId ?? "∅"} ·{" "}
        <span className="cc-plus">+{diff.addedLines ?? "?"}</span> /{" "}
        <span className="cc-minus">−{diff.removedLines ?? "?"}</span>
      </p>
      {(diff.status ?? diff.diffStatus) !== "exact" ? (
        <p>Exact text diff unavailable ({diff.status ?? diff.diffStatus}).</p>
      ) : diff.hunks.length ? (
        diff.hunks.map((h, i) => (
          <div className="cc-hunk" key={i}>
            <div className="cc-range">
              @@ −{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@
            </div>
            {[
              ...h.removed.map((text, n) => ({
                text,
                n: h.oldStart + n,
                add: false,
              })),
              ...h.added.map((text, n) => ({
                text,
                n: h.newStart + n,
                add: true,
              })),
            ].map((line, j) => (
              <div
                className={`cc-line ${line.add ? "cc-added" : "cc-removed"}`}
                key={j}
              >
                <span>{line.n}</span>
                <b>{line.add ? "+" : "−"}</b>
                <code>
                  {line.text
                    .replace(/\r?\n$/, "")
                    .replace(/\t/g, "→   ")
                    .replace(/ /g, "·")
                    .replace(/\uFEFF/g, "⟨BOM⟩")
                    .replace(/\r/g, "⟨CR⟩")}
                </code>
                <small>
                  {line.text.endsWith("\r\n")
                    ? "CRLF"
                    : line.text.endsWith("\n")
                      ? "LF"
                      : "No final newline"}
                </small>
              </div>
            ))}
          </div>
        ))
      ) : (
        <p>No net text differences.</p>
      )}
      <details>
        <summary>Full captured source</summary>
        <div className="cc-sources">
          <div>
            <h4>Before</h4>
            <pre>{diff.previousContent ?? "(No text content)"}</pre>
          </div>
          <div>
            <h4>After</h4>
            <pre>{diff.currentContent ?? "(No text content)"}</pre>
          </div>
        </div>
      </details>
    </div>
  );
}
function RunningBadge({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(Date.now);
  const start = new Date(startedAt).getTime();
  useEffect(() => {
    if (!Number.isFinite(start)) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const elapsed = Math.max(0, current - start);
      timer = setTimeout(tick, 60_000 - (elapsed % 60_000));
    };
    tick();
    return () => clearTimeout(timer);
  }, [start]);
  const minutes = Number.isFinite(start)
    ? Math.max(0, Math.floor((now - start) / 60_000))
    : 0;
  return (
    <span className="cc-running-badge" role="status">
      <span aria-hidden="true" />
      {minutes >= 1 ? `Running · ${minutes} min` : "Running"}
    </span>
  );
}
function sidebarSelection() {
  const params = new URLSearchParams(location.search),
    change = params.get("change");
  return {
    request: params.get("request") || undefined,
    change:
      change && /^\d+$/.test(change) && Number.isSafeInteger(Number(change))
        ? Number(change)
        : undefined,
  };
}
function writeSidebarSelection(
  request: string | undefined,
  change: number | undefined,
  push = false,
) {
  const url = new URL(location.href);
  url.searchParams.delete("request");
  url.searchParams.delete("change");
  if (change !== undefined) url.searchParams.set("change", String(change));
  else if (request) url.searchParams.set("request", request);
  if (url.href !== location.href)
    history[push ? "pushState" : "replaceState"](null, "", url);
}
export function CodeChanges() {
  const [explanationVersion, setExplanationVersion] = useState(0);
  const [explanationLoadedFor,setExplanationLoadedFor]=useState<string>();
  const [savedBehavior, setBehavior] = useState<SavedBehavior | null>(null),
    [generation, setGeneration] = useState("idle"),
    [generationError, setGenerationError] = useState("");
  const generationInFlight = useRef(false);
  const behaviorOwner=useRef<string|undefined>(undefined);
  const [overview, setOverview] = useState<Overview>({
      requests: [],
      unassignedChanges: 0,
    }),
    [selected, setSelected] = useState<string | undefined>(
      () => sidebarSelection().request,
    ),
    [task, setTask] = useState<Task>();
  useEffect(
    () =>
      subscribeTasks({
        usage: (ids) => {
          if (ids.includes(selected ?? "")) setExplanationVersion((v) => v + 1);
        },
      }),
    [selected],
  );
  const [versions, setVersions] = useState<Record<string, string>>({});
  const loadTask = (id:string):Promise<Task> => cachedRequest(`/api/tasks/${id}`);
  const cachedBehavior=selected?peekRequest(`/api/tasks/${selected}/explanation`):undefined;
  const behavior:SavedBehavior|null=behaviorOwner.current===selected?savedBehavior:(cachedBehavior?.explanation?.groups?.length?cachedBehavior:null);
  const [deltas, setDeltas] = useState<
    Record<string, { added: number | null; removed: number | null; partial?:boolean }>
  >({});
  const deltaCache = useRef(
    new Map<string, { added: number | null; removed: number | null; partial?:boolean }>(),
  );
  const deltaKey = JSON.stringify(
    overview.requests.map((r) => [
      r.id,
      r.state,
      r.endCursor,
      r.boundaryQuality,
      versions[r.id] ?? "",
    ]),
  );
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    const requests = JSON.parse(deltaKey) as [
      string,
      string,
      number | null,
      string,
      string,
    ][];
    const worker = async () => {
      while (cursor < requests.length && !controller.signal.aborted) {
        const entry = requests[cursor++],
          key = JSON.stringify(entry),
          id = entry[0];
        try {
          let counts = deltaCache.current.get(key);
          if (!counts) {
            const detail: Task = await loadTask(id);
            const exact =
              detail.net.status === "available" &&
              !detail.net.scopeChanges.length &&
              detail.net.files.every((f) => f.status === "exact");
            const observed=detail.transitions.map(t=>t.diff);
            const partial=!exact && observed.length>0 && observed.every(d=>d.diffStatus==='exact');
            counts = {
              partial,
              added: exact
                ? detail.net.files.reduce((sum, f) => sum + f.addedLines!, 0)
                : partial ? observed.reduce((sum,d)=>sum+d.addedLines!,0) : null,
              removed: exact
                ? detail.net.files.reduce((sum, f) => sum + f.removedLines!, 0)
                : partial ? observed.reduce((sum,d)=>sum+d.removedLines!,0) : null,
            };
            if (controller.signal.aborted) return;
            deltaCache.current.set(key, counts);
          }
          setDeltas((old) => ({ ...old, [id]: counts! }));
        } catch {
          /* Unavailable counts remain unknown, never zero. */
        }
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(3, requests.length) }, worker),
    );
    return () => controller.abort();
  }, [deltaKey]);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [detailError, setDetailError] = useState("");
  const [panel, setPanel] = useState<"usage" | null>(null),
    [unassignedOpen, setUnassignedOpen] = useState(
      () => sidebarSelection().change !== undefined,
    );
  const [unassigned, setUnassigned] = useState<Change[]>([]),
    [historical, setHistorical] = useState<ChangeDiff>(),
    [historicalId, setHistoricalId] = useState<number | undefined>(
      () => sidebarSelection().change,
    );
  const [chatOpen, setChatOpen] = useState(true),
    [chatNodes, setChatNodes] = useState<string[]>([]);
  useEffect(()=>setChatNodes([]),[selected,behavior?.id]);
  useEffect(() => {
    const restore = () => {
      const selection = sidebarSelection();
      setSelected(selection.request);
      setHistoricalId(selection.change);
      setHistorical(undefined);
      setPanel(null);
      if (selection.change !== undefined) setUnassignedOpen(true);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  useEffect(() => {
    if (selected || historicalId !== undefined)
      writeSidebarSelection(selected, historicalId);
  }, [selected, historicalId]);
  useEffect(() => {
    const c = new AbortController();
    let busy = false,
      again = false;
    const refresh = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const data: Overview = await cachedRequest("/api/tasks");
        if (!c.signal.aborted) {
          setOverview(data);
          setSelected((id) =>
            data.requests.some((r) => r.id === id) ? id : data.requests[0]?.id,
          );
          setError("");
        }
      } catch (e) {
        if (!c.signal.aborted) setError((e as Error).message);
      } finally {
        busy = false;
        if (!c.signal.aborted) {
          setLoading(false);
          if (again) {
            again = false;
            void refresh();
          }
        }
      }
    };
    let previous = "";
    const unsubscribe = subscribeTasks({
      settings: () => void refresh(),
      tasks: (data) => {
        const key = JSON.stringify([data.versions, data.journal]);
        if (key === previous) return;
        previous = key;
        setVersions(data.versions);
        void refresh();
      },
    });
    return () => {
      unsubscribe();
      c.abort();
    };
  }, []);
  useEffect(() => {
    setTask(selected?peekRequest(`/api/tasks/${selected}`):undefined);
    setPanel(null);
  }, [selected]);
  useEffect(() => {
    setDetailError("");
    if (!selected || !versions[selected]) return;
    const c = new AbortController();
    loadTask(selected)
      .then((data) => {
        if (!c.signal.aborted) setTask(data);
      })
      .catch((e) => {
        if (!c.signal.aborted) setDetailError(e.message);
      });
    return () => c.abort();
  }, [selected, versions[selected ?? ""]]);
  useEffect(() => {
    if (!unassignedOpen) return;
    const c = new AbortController();
    get("/api/tasks/unassigned", c.signal)
      .then((data) => setUnassigned(data.changes))
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [unassignedOpen, overview.unassignedChanges]);
  useEffect(() => {
    setHistorical(undefined);
    if (historicalId === undefined) return;
    const c = new AbortController();
    get(`/api/changes/${historicalId}`, c.signal)
      .then((data) => setHistorical(data.diff))
      .catch((e) => {
        if (!c.signal.aborted) setDetailError(e.message);
      });
    return () => c.abort();
  }, [historicalId]);
  useEffect(() => {
    if(behaviorOwner.current!==selected){
      behaviorOwner.current=selected;
      const cached=selected?peekRequest(`/api/tasks/${selected}/explanation`):undefined;
      setBehavior(cached?.explanation?.groups?.length?cached:null);
    }
    setGeneration("idle");
    setGenerationError("");
    if (
      !selected ||
      task?.request.id !== selected ||
      task.request.state !== "completed"
    )
      return;
    const c = new AbortController();
    setGeneration("loading");
    cachedRequest(`/api/tasks/${selected}/explanation`)
      .then((data) => {
        if (!c.signal.aborted) setExplanationLoadedFor(selected);
        if (!c.signal.aborted && !data) {setBehavior(null);setGeneration("idle");}
        if (!c.signal.aborted && data) {
          if (data.explanation?.groups.length) {setBehavior(data);setGeneration("done");}
          else {
            setGeneration(data.automatic ? data.status : "failed");
            setGenerationError(
              (
                data.validationErrors ?? ["Explanation generation failed."]
              ).join(" "),
            );
          }
        }
      })
      .catch(() => {
        if (!c.signal.aborted) {
          setExplanationLoadedFor(selected);
          setGeneration("failed");
          setGenerationError(
            "Unable to load the saved explanation. No new request was sent.",
          );
        }
      });
    return () => c.abort();
  }, [
    selected,
    task?.request.id,
    task?.request.state,
    task?.net.status,
    versions[selected ?? ""],
    explanationVersion,
  ]);
  const automatic =
    !!overview.automaticExplanation?.enabled &&
    !!task &&
    (task.request.state === "active" ||
      Date.parse(
        overview.requests.find((r) => r.id === task.request.id)?.completedAt ??
          "",
      ) >= Date.parse(overview.automaticExplanation.enabledAt));
  const taskRunning =
    task?.request.state === "active" ||
    overview.requests.some((r) => r.id === selected && r.state === "active");
  const transmit = async () => {
    if (!selected || taskRunning || generationInFlight.current) return;
    generationInFlight.current = true;
    setGeneration("preparing");
    setGenerationError("");
    let dispatched = false;
    try {
      const post = async (action: string, body: object) => {
        const response = await fetch(`/api/tasks/${selected}/explanation/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) throw Error(data.error);
        return data;
      };
      const prepared = await post("prepare", {});
      setGeneration("generating");
      dispatched = true;
      // The Generate explanation click authorizes this prepared request only.
      const data = await post("generate", { receiptId: prepared.receiptId, approve: true });
      if (data.status === "validated" || data.status === "partial") {
        storeRequest(`/api/tasks/${selected}/explanation`,data);
        setBehavior(data);
        setGeneration("done");
      } else {
        setGeneration("failed");
        setGenerationError((data.validationErrors ?? ["Explanation rejected"]).join(" "));
      }
    } catch (e) {
      const message = (e as Error).message;
      const blocked = message.includes("estimated input tokens") && message.includes("No inference was sent");
      setGeneration(blocked ? "blocked" : dispatched ? "failed" : "idle");
      setGenerationError(message);
    } finally {
      generationInFlight.current = false;
    }
  };
  const generating =
    !automatic && (generation === "preparing" || generation === "generating");
  const choose = (id: string) => {
    writeSidebarSelection(id, undefined, true);
    setSelected(id);
    setHistoricalId(undefined);
    setHistorical(undefined);
  };
  return (
    <div
      className={`cc-explorer cc-visual cc-requests ${chatOpen ? "cc-chat-open" : ""}`}
    >
      <div className="cc-layout">
        <aside className="cc-files" aria-label="Developer requests">
          <h2>Code Changes</h2>
          <p className="cc-sidebar-hint">Developer requests</p>
          {loading && <p>Loading requests…</p>}
          {error && <p role="alert">{error}</p>}
          {overview.requests.map((r) => (
            <button
              key={r.id}
              disabled={generating}
              className={
                selected === r.id && historicalId === undefined
                  ? "selected"
                  : ""
              }
              aria-pressed={selected === r.id && historicalId === undefined}
              onClick={() => choose(r.id)}
            >
              <div className="cc-file-row">
                <strong>{r.title}</strong>
                {typeof deltas[r.id]?.added === "number" &&
                  typeof deltas[r.id]?.removed === "number" && (
                    <span
                      className="cc-file-delta"
                      title={deltas[r.id].partial ? "Recorded edits only; repeated edits count separately. Complete request total unavailable." : "Net lines added and removed across the complete request"}
                      aria-label={`${deltas[r.id].added} added lines, ${deltas[r.id].removed} removed lines`}
                    >
                      <b className="cc-plus">+{deltas[r.id].added}</b>
                      <b className="cc-minus">−{deltas[r.id].removed}</b>
                      {deltas[r.id].partial&&<small>{r.state === 'active' ? 'observing' : 'observed'}</small>}
                    </span>
                  )}
              </div>
              <div className="cc-request-footer">
                <small>{new Date(r.startedAt).toLocaleString()}</small>
                {r.state === "active" && (
                  <RunningBadge startedAt={r.startedAt} />
                )}
              </div>
            </button>
          ))}
          {!loading && !overview.requests.length && (
            <p className="cc-sidebar-hint">
              No captured requests yet. Changes without native prompt boundaries
              remain unassigned.
            </p>
          )}
          <details
            className="cc-unassigned"
            open={unassignedOpen}
            onToggle={(e) => setUnassignedOpen(e.currentTarget.open)}
          >
            <summary>
              Unassigned history <span>{overview.unassignedChanges}</span>
            </summary>
            <p>
              No reliable request boundary. These are not developer requests.
            </p>
            {unassigned.map((c) => (
              <button
                key={c.id}
                aria-pressed={historicalId === c.id}
                onClick={() => {
                  writeSidebarSelection(undefined, c.id, true);
                  setHistoricalId(c.id);
                  setPanel(null);
                }}
              >
                {c.path}
                <small>
                  Revision change #{c.id} · {c.type}
                </small>
              </button>
            ))}
          </details>
        </aside>
        <div className="cc-diff-details">
          <main className="cc-graph-main">
            <div className="cc-graph-header">
              <div className="cc-canvas-breadcrumb">
                <span className="cc-tiny-icon">⌘</span>
                <strong>
                  {historicalId !== undefined
                    ? "Unassigned history"
                    : (task?.request.title ?? "Developer requests")}
                </strong>
              </div>
              <div className="cc-canvas-actions">
                {task && historicalId === undefined && (
                  <>
                    <button
                      className={
                        "cc-request-action" +
                        (panel === "usage" ? "" : " cc-request-action-primary")
                      }
                      onClick={() => openCodeFiles(task.request.id)}
                    >
                      <GitCompareArrows size={16} strokeWidth={1.8} aria-hidden="true" />
                      <span>Task diff</span>
                      {task.net.status === "available" && (
                        <span className="cc-action-count" aria-label={`${task.net.files.length} ${task.net.files.length === 1 ? "file" : "files"}`}>
                          {task.net.files.length}
                        </span>
                      )}
                    </button>
                    <button
                      className="cc-request-action cc-request-action-usage"
                      aria-pressed={panel === "usage"}
                      onClick={() =>
                        setPanel(panel === "usage" ? null : "usage")
                      }
                    >
                      <ChartNoAxesColumnIncreasing size={16} strokeWidth={1.8} aria-hidden="true" />
                      <span>Token Usage</span>
                    </button>
                  </>
                )}
                {!chatOpen && (
                  <button className="cc-tool" onClick={() => setChatOpen(true)}>
                    Ask Analyzer
                  </button>
                )}
              </div>
            </div>
            {detailError && <p role="alert">{detailError}</p>}
            {historicalId !== undefined ? (
              <section className="cc-task-drilldown">
                <h2>Unassigned change</h2>
                <p>
                  This revision has no captured request association. It has not
                  been grouped into a task.
                </p>
                {historical ? (
                  <>
                    <h3>{historical.path}</h3>
                    <ExactDiff diff={historical} />
                  </>
                ) : (
                  <p>Loading revision…</p>
                )}
              </section>
            ) : (
              <>
                {task?.request.state === 'active' && (task.net.files.length>0 || task.transitions.length>0) && <section className="cc-observed-files" aria-label="Captured file changes">
                  <h3>{task.net.status==='available'?'File changes':'Recorded file changes'}</h3>
                  {task.net.status!=='available'&&<p>{task.net.reason} These diffs show recorded edits; repeated edits count separately.</p>}
                  {task.net.status==='available' ? task.net.files.map(diff=><details key={diff.path}><summary>{diff.path} · <span className="cc-plus">+{diff.addedLines??'?'}</span>{' '}<span className="cc-minus">−{diff.removedLines??'?'}</span></summary><ExactDiff diff={diff}/></details>) : task.transitions.map(t=><details key={t.changeId}><summary>{t.diff.path} · <span className="cc-plus">+{t.diff.addedLines??'?'}</span>{' '}<span className="cc-minus">−{t.diff.removedLines??'?'}</span></summary><ExactDiff diff={t.diff}/></details>)}
                </section>}
                {behavior ? (
                  <RequestBehaviorGraph
                    record={behavior}
                    chatNodes={chatNodes}
                    onChatNode={(id)=>setChatNodes(old=>old.includes(id)?old.filter(n=>n!==id):[...old,id].slice(-12))}
                    changes={task?.net.files ?? []}
                    onOpenDiff={(files) => {
                      if (selected) openCodeFiles(selected, files);
                    }}
                  />
                ) : (generation === "loading" || (selected && (task?.request.id!==selected || (task.request.state==="completed" && explanationLoadedFor!==selected)))) ? (<section className="cc-request-canvas" aria-busy="true"><p className="cc-meta">Loading explanation…</p></section>) : (
                  <section
                    className="cc-request-canvas"
                    aria-label="Request behavior"
                  >
                    <div className="cc-semantic-empty">
                      <span className="cc-empty-symbol">◇</span>
                      <h2>
                        {generation === "preparing"
                          ? "Analyzing this request"
                          : generation === "generating"
                            ? "Creating the visual explanation"
                            : generation === "blocked"
                              ? "Explanation paused by your token limit"
                              : generation === "skipped"
                                ? "Explanation not generated"
                                : generation === "failed"
                                  ? "Explanation unavailable"
                                  : automatic &&
                                      task?.request.state === "completed"
                                    ? "Preparing your explanation"
                                    : task?.request.state === "active"
                                      ? "Tracking this request"
                                      : task
                                        ? "Explain this request"
                                        : "No request selected"}
                      </h2>
                      <p>
                        {task?.request.state === "active"
                          ? "OneMinute Analyzer is recording changes from this coding session. The request will finish when your coding agent reports completion."
                          : automatic
                            ? "The explanation will appear here automatically after the request and its analysis finish."
                            : task
                              ? "Generate a concise visual explanation of the captured request, with functional groups and supporting source evidence."
                              : "Select a developer request to inspect its complete captured change set."}
                      </p>
                      {task && (
                        <>
                          {task.net.status !== "available" && task.boundaries.quality === "missing" && (
                            <p role="status">
                              Capture began mid-request or was interrupted.
                              Earlier changes are not included in a complete
                              task diff.
                            </p>
                          )}
                          <p className="cc-meta">
                            {task.request.state} · {task.files.length} files ·{" "}
                            {task.transitions.length} observed changes
                          </p>
                          {!automatic && (
                            <button
                              className="cc-tool rb-generate"
                              title={
                                taskRunning
                                  ? "Available when this task finishes"
                                  : undefined
                              }
                              disabled={
                                taskRunning ||
                                generating ||
                                task.net.status !== "available" ||
                                !task.net.files.length
                              }
                              onClick={() => void transmit()}
                            >
                              {generation === "preparing"
                                ? "Preparing evidence…"
                                : generation === "generating"
                                  ? "Generating explanation…"
                                  : generation === "blocked"
                                    ? "Check limit again"
                                    : generation === "failed"
                                      ? "Prepare new explanation"
                                      : "Generate explanation"}
                            </button>
                          )}
                          {automatic && (
                            <small>
                              Automatic explanation · one request · no automatic
                              retries
                            </small>
                          )}
                          {generationError && (
                            <p role="alert">{generationError}</p>
                          )}
                        </>
                      )}
                    </div>
                  </section>
                )}
                {task && panel && (
                  <section
                    className="cc-task-drilldown cc-task-overlay"
                    aria-label="Request drill-down"
                  >
                    <button
                      className="cc-panel-close"
                      aria-label="Close request drill-down"
                      onClick={() => setPanel(null)}
                    >
                      ×
                    </button>
                    {panel === "usage" && (
                      <TokenUsage
                        key={task.request.id}
                        taskId={task.request.id}
                      />
                    )}
                  </section>
                )}
              </>
            )}
          </main>
        </div>
        {chatOpen && (
          <RequestChat key={historicalId===undefined?selected??'no-request':'historical'} taskId={historicalId===undefined?selected:undefined}
            sessionTitle={task && task.request.id === selected ? task.request.title : undefined}
            explanationId={behavior?.id} selected={chatNodes.map(id=>({id,title:id.startsWith('step:')
              ? behavior?.explanation.story?.steps[Number(id.slice(5))]?.title??id
              : behavior?.explanation.groups.find(g=>`group:${g.id}`===id)?.title??id}))}
            onRemove={id=>setChatNodes(old=>old.filter(n=>n!==id))} onClose={()=>setChatOpen(false)}/>

        )}
      </div>
    </div>
  );
}
