import {MessageCircle} from 'lucide-react';
import React, { useEffect, useMemo, useState, useRef } from "react";
import { diffLines } from "diff";
import type { RequestHistory } from "../src/agents/requests.js";
import { subscribeTasks } from "./taskEvents.js";
import "./codeFiles.css";
import {
  readableSource,
  type CodeRange,
} from "../src/code-questions/format.js";
import {attachCodeToChat,takeCodeDraft} from "./codeChatDraft.js";
import {createPortal} from "react-dom";
type Task = ReturnType<RequestHistory["inspect"]>;
type FileDiff = Task["net"]["files"][number];
function selection() {
  const p = new URLSearchParams(location.search);
  return {
    request: p.get("request") ?? "",
    file: p.get("file") ?? "",
    related: p.getAll("related"),
  };
}
function SourceDiff({
  file,
  onSelection,
}: {
  file: FileDiff;
  onSelection: (ranges: CodeRange[]) => void;
}) {
  const [display, setDisplay] = useState<{
    before: string;
    after: string;
    formatted: boolean;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    setDisplay(null);
    void Promise.all([
      readableSource(file.path, file.previousContent ?? ""),
      readableSource(file.path, file.currentContent ?? ""),
    ]).then(([before, after]) => {
      if (!cancelled)
        setDisplay({
          before: before.text,
          after: after.text,
          formatted: before.formatted && after.formatted,
        });
    });
    return () => {
      cancelled = true;
    };
  }, [file]);
  const params=new URLSearchParams(location.search);
  const attachment=params.get('codeSelection')==='1'?takeCodeDraft(params.get('request')??undefined):undefined;
  const focus=attachment?.file===file.path&&attachment.previousRevisionId===file.previousRevisionId&&attachment.currentRevisionId===file.currentRevisionId?attachment:undefined;
  const source = useRef<HTMLDivElement>(null);
  const [hint,setHint]=useState<{left:number;top:number;ranges:CodeRange[]}>();
  useEffect(()=>{const clear=()=>setHint(undefined);const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')clear();};window.addEventListener('scroll',clear,true);window.addEventListener('resize',clear);window.addEventListener('keydown',escape);return()=>{window.removeEventListener('scroll',clear,true);window.removeEventListener('resize',clear);window.removeEventListener('keydown',escape);};},[]);
  useEffect(()=>{
    const selectionChanged=()=>{
      const selection=window.getSelection();
      if(!selection||selection.isCollapsed||!selection.rangeCount){setHint(undefined);return;}
      const range=selection.getRangeAt(0);
      if(!source.current?.contains(range.startContainer)||!source.current?.contains(range.endContainer))setHint(undefined);
    };
    document.addEventListener('selectionchange',selectionChanged);
    return()=>document.removeEventListener('selectionchange',selectionChanged);
  },[]);
  useEffect(()=>setHint(undefined),[file]);
  useEffect(() => {
    const first = source.current?.querySelector<HTMLElement>(
      focus?".cf-selected-code":".cf-added,.cf-removed",
    );
    if (first && source.current)
      source.current.scrollTop = Math.max(
        0,
        first.offsetTop - source.current.offsetTop - 66,
      );
  }, [display,focus]);
  const lines = useMemo(() => {
    if (file.status !== "exact" || !display) return [];
    let before = 0,
      after = 0;
    return diffLines(display.before, display.after).flatMap((part) => {
      const rows = part.value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      return rows.map((text) => ({
        text,
        kind: part.added ? "added" : part.removed ? "removed" : "same",
        before: part.added ? null : ++before,
        after: part.removed ? null : ++after,
      }));
    });
  }, [file, display]);
  const capture = () => {
    setHint(undefined);
    const selected = window.getSelection();
    if (
      !selected ||
      selected.isCollapsed ||
      !selected.rangeCount ||
      !source.current
    )
      return;
    const range = selected.getRangeAt(0);
    if (
      !source.current.contains(range.startContainer) ||
      !source.current.contains(range.endContainer)
    )
      return;
    const ranges: CodeRange[] = [];
    source.current
      .querySelectorAll<HTMLElement>("code[data-side]")
      .forEach((code) => {
        if (range.intersectsNode(code)){
          const offset=(node:Node,value:number)=>{const r=document.createRange();r.selectNodeContents(code);r.setEnd(node,value);return r.toString().length;};
          const startColumn=code.contains(range.startContainer)?offset(range.startContainer,range.startOffset):0;
          const endColumn=code.contains(range.endContainer)?offset(range.endContainer,range.endOffset):(code.textContent??'').length;
          if(endColumn<=startColumn)return;
          ranges.push({startColumn,endColumn,
            side: code.dataset.side as CodeRange["side"],
            start: Number(code.dataset.line),
            end: Number(code.dataset.line),
          });
        }
      });
    if(ranges.length){const rect=range.getBoundingClientRect();setHint({ranges,left:Math.max(8,Math.min(rect.right+8,window.innerWidth-220)),top:Math.max(8,Math.min(rect.bottom+6,window.innerHeight-48))});}
  };
  if (file.status !== "exact")
    return <p className="cf-message">Text diff unavailable ({file.status}).</p>;
  if (!display)
    return <p className="cf-message">Formatting captured source…</p>;
  if (!lines.length) return <p className="cf-message">This file is empty.</p>;
  return (
    <>
    <div
      ref={source}
      onMouseUp={capture}
      onKeyUp={capture}
      className="cf-source"
      role="region"
      aria-label={"Diff for " + file.path}
      tabIndex={0}
    >
      {lines.map((line, i) => (
        <div className={"cf-line cf-" + line.kind + (focus?.ranges.some(r=>r.side===(line.kind==='removed'?'before':'after')&&(line.kind==='removed'?line.before!:line.after!)>=r.start&&(line.kind==='removed'?line.before!:line.after!)<=r.end)?" cf-selected-code":"")} key={i}>
          <span className="cf-number">{line.before}</span>
          <span className="cf-number">{line.after}</span>
          <span className="cf-sign">
            {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}
          </span>
          <code
            data-side={line.kind === "removed" ? "before" : "after"}
            data-line={line.kind === "removed" ? line.before : line.after}
          >
            {line.text.replace(/\r?\n$/, "")}
          </code>
          {!line.text.endsWith("\n") && <small>No final newline</small>}
        </div>
      ))}
    </div>
    {hint&&createPortal(<button className="cf-selection-hint" style={{left:hint.left,top:hint.top}} disabled={hint.ranges.length>200} onMouseDown={e=>e.preventDefault()} onClick={()=>{onSelection(hint.ranges);setHint(undefined);window.getSelection()?.removeAllRanges();}}><MessageCircle size={15} aria-hidden="true"/><span>{hint.ranges.length>200?'Select up to 200 lines':'Ask clarification'}</span></button>,document.body)}
    </>
  );
}
export function CodeFiles() {
  const [route, setRoute] = useState(selection),
    [task, setTask] = useState<Task>(),
    [error, setError] = useState(""),
    [version, setVersion] = useState("");
  useEffect(() => {
    const restore = () => setRoute(selection());
    window.addEventListener("popstate", restore);
    window.addEventListener("hashchange", restore);
    return () => {
      window.removeEventListener("popstate", restore);
      window.removeEventListener("hashchange", restore);
    };
  }, []);
  useEffect(
    () =>
      subscribeTasks({
        tasks: (event) => setVersion(event.versions[route.request] ?? ""),
      }),
    [route.request],
  );
  useEffect(() => {
    setTask((previous) =>
      previous?.request.id === route.request ? previous : undefined,
    );
    setError("");
    if (!route.request) return;
    const c = new AbortController();
    fetch("/api/tasks/" + encodeURIComponent(route.request), {
      signal: c.signal,
    })
      .then(async (r) => {
        if (!r.ok)
          throw Error(
            "This request is no longer available. It may have been removed by your chat retention setting.",
          );
        return r.json();
      })
      .then((data) => {
        if (!c.signal.aborted) setTask(data);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [route.request, version]);
  const partial=task?.net.status!=='available';
  const observed=task?.transitions.map(t=>({...t.diff,status:t.diff.diffStatus}))??[];
  const files = partial ? [...new Map(observed.map(f=>[f.path,{...f,addedLines:null,removedLines:null}])).values()] : task?.net.files ?? [],
    selected =
      files.find((f) => f.path === route.file) ??
      (!route.file ? files[0] : undefined);
  const choose = (file: string) => {
    const url = new URL(location.href);
    url.searchParams.set("file", file);
    history.pushState(null, "", url);
    setRoute(selection());
  };
  useEffect(() => {
    if (selected && !route.file) {
      const url = new URL(location.href);
      url.searchParams.set("file", selected.path);
      history.replaceState(null, "", url);
      setRoute(selection());
    }
  }, [selected, route.file]);
  return (
    <div className="cf-workspace">
      <aside className="cf-sidebar" aria-label="Changed files">
        <h2>Code Files</h2>
        <p>{task?.request.title ?? "Task changes"}</p>
        {files.map((file) => (
          <button
            key={file.path}
            title={file.path}
            aria-pressed={selected?.path === file.path}
            onClick={() => choose(file.path)}
          >
            <span>{file.path}</span>
            {route.related.includes(file.path) && (
              <small>Related to this explanation</small>
            )}
            <small>
              {file.addedLines !== null && (
                <b className="cf-plus">+{file.addedLines}</b>
              )}{" "}
              {file.removedLines !== null && (
                <b className="cf-minus">−{file.removedLines}</b>
              )}
            </small>
          </button>
        ))}
      </aside>
      <main className="cf-main">
        <div className="cf-heading">
          <div>
            <strong>{selected?.path ?? "Task diff"}</strong>
            <small>
              {files.length} changed {files.length === 1 ? "file" : "files"} ·
              {partial?'Recorded edits · partial request coverage':'Captured before / after'}
            </small>
          </div>
          <div className="cf-actions">
            <button
              disabled={!selected||partial}
              onClick={() => {
                if (selected)
                  location.hash='changes';
              }}
            >
              {" "}
              ? Ask question
            </button>
            <button
              onClick={() => {
                location.hash = "changes";
              }}
            >
              Back to request
            </button>
          </div>
        </div>
        <div className="cf-capabilities">
          <p>
            Readable view: supported files are formatted for display and long
            lines wrap. Stored code stays unchanged; line numbers refer to this
            view. Use <strong>? Ask question</strong> for a file, or select code
            and choose <strong>Ask clarification</strong>.
          </p>
        </div>
        {error ? (
          <p className="cf-message" role="alert">
            {error}
          </p>
        ) : !route.request ? (
          <p className="cf-message">
            Open Task diff or See Changes from Code Changes to browse a
            request’s captured files.
          </p>
        ) : !task ? (
          <p className="cf-message">Loading captured files…</p>
        ) : partial ? (
          <div><p className="cf-message">{task.net.reason}</p>{observed.filter(f=>f.path===selected?.path).map(f=><section key={f.id}><p className="cf-message">Recorded edit #{f.id} · +{f.addedLines??'?'} −{f.removedLines??'?'}</p><SourceDiff file={f} onSelection={ranges=>attachCodeToChat(route.request,{file:f.path,ranges,previousRevisionId:f.previousRevisionId,currentRevisionId:f.currentRevisionId})}/></section>)}</div>
        ) : selected ? (
          <SourceDiff key={selected.path} file={selected} onSelection={ranges=>attachCodeToChat(route.request,{file:selected.path,ranges,previousRevisionId:selected.previousRevisionId,currentRevisionId:selected.currentRevisionId})} />
        ) : (
          <p className="cf-message">
            {route.file
              ? "This file has no net diff in this request. Select a changed file from the sidebar."
              : "No net file changes in this request."}
          </p>
        )}
      </main>

    </div>
  );
}
