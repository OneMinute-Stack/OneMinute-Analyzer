import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ReactFlowProvider } from "@xyflow/react";
import { Folder } from "lucide-react";
import type { Analysis } from "../src/types.js";
import "@xyflow/react/dist/style.css";
import "./style.css";
import { LogoMark } from "./LogoMark.js";

import { CodeFiles } from "./CodeFiles.js";
import { CodeChanges } from "./CodeChanges.js";
import { Settings } from "./Settings.js";
const tabs = ["Code Changes", "Code Files", "Settings"] as const;
type Tab = (typeof tabs)[number];
const tabHashes: Record<Tab, string> = {
  "Code Changes": "#changes",
  "Code Files": "#files",
  Settings: "#settings",
};
function tabFromUrl(): Tab {
  if (location.hash.startsWith("#settings/") || location.hash === "#usage")
    return "Settings";
  return tabs.find((tab) => tabHashes[tab] === location.hash) ?? "Code Changes";
}
function App() {
  const [activeTab, setActiveTab] = useState<Tab>(tabFromUrl);
  const selectTab = (tab: Tab) => {
    setActiveTab(tab);
    if (location.hash !== tabHashes[tab]) location.hash = tabHashes[tab];
  };
  useEffect(() => {
    const restoreTab = () => setActiveTab(tabFromUrl());
    window.addEventListener("hashchange", restoreTab);
    window.addEventListener("popstate", restoreTab);
    return () => {
      window.removeEventListener("hashchange", restoreTab);
      window.removeEventListener("popstate", restoreTab);
    };
  }, []);
  const [data, setData] = useState<Analysis>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/analysis", { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error("The local analysis server is unavailable.");
        return r.json();
      })
      .then(setData)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, []);
  if (error)
    return (
      <div className="load">
        <h1>Couldn’t load your project</h1>
        <p>{error}</p>
        <button onClick={() => location.reload()}>Try again</button>
      </div>
    );
  if (!data)
    return (
      <div className="load">
        <LogoMark className="brand-mark" />
        <p>Loading your project…</p>
      </div>
    );
  return (
    <div className="app features-active">
      <header>
        <div className="header-identity">
          <a className="brand" href="/" aria-label="OneMinute Analyzer home">
            <LogoMark className="brand-mark" />
            <b>OneMinute Analyzer</b>
          </a>
          <span className="header-divider" />
          <Folder size={15} />
          <span className="project-name">{data.name}</span>
          {data.framework?.trim() &&
            data.framework.trim().toLowerCase() !== "unknown" && (
              <span className="framework">{data.framework}</span>
            )}
        </div>
        <nav
          className="product-tabs"
          role="tablist"
          aria-label="Project views"
          onKeyDown={(event) => {
            const index = tabs.indexOf(activeTab);
            const next =
              event.key === "ArrowRight"
                ? (index + 1) % tabs.length
                : event.key === "ArrowLeft"
                  ? (index + tabs.length - 1) % tabs.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? tabs.length - 1
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            selectTab(tabs[next]);
            event.currentTarget
              .querySelectorAll<HTMLButtonElement>("button")
              [next]?.focus();
          }}
        >
          {tabs.map((tab, index) => (
            <button
              key={tab}
              id={`project-tab-${index}`}
              role="tab"
              aria-selected={activeTab === tab}
              aria-controls={`project-panel-${index}`}
              tabIndex={activeTab === tab ? 0 : -1}
              onClick={() => selectTab(tab)}
            >
              {tab}
            </button>
          ))}
        </nav>
        <p className="header-credit">
          <span>An open source tools developed by </span>
          <a
            href="https://oneminutestack.com"
            target="_blank"
            rel="noopener noreferrer"
          >
            OneMinute Stack
          </a>
          <a
            className="header-github"
            href="https://github.com/OneMinute-Stack/OneMinute-Analyzer"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Star us on GitHub ⭐"
            aria-describedby="header-github-tooltip"
          >
            <span
              id="header-github-tooltip"
              className="header-github-tooltip"
              role="tooltip"
            >
              Star us on GitHub ⭐
            </span>
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M12 .297C5.37.297 0 5.67 0 12.297c0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.087-.744.083-.729.083-.729 1.205.084 1.838 1.237 1.838 1.237 1.07 1.835 2.809 1.305 3.495.998.108-.776.418-1.305.762-1.605-2.665-.305-5.467-1.334-5.467-5.93 0-1.31.469-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.52 11.52 0 0 1 12 6.099c1.02.005 2.045.138 3.003.404 2.291-1.552 3.297-1.23 3.297-1.23.655 1.652.243 2.873.12 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.621-5.479 5.918.43.372.823 1.102.823 2.222 0 1.606-.015 2.898-.015 3.293 0 .322.216.694.825.576C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
            </svg>
          </a>
        </p>
      </header>
      {tabs.map((tab, index) => (
        <section
          key={tab}
          id={`project-panel-${index}`}
          role="tabpanel"
          aria-labelledby={`project-tab-${index}`}
          hidden={activeTab !== tab}
        >
          {tab === "Code Changes" ? (
            activeTab === "Code Changes" ? (
              <CodeChanges />
            ) : null
          ) : tab === "Settings" ? (
            activeTab === "Settings" ? (
              <Settings />
            ) : null
          ) : activeTab === "Code Files" ? (
            <CodeFiles />
          ) : null}
        </section>
      ))}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ReactFlowProvider>
      <App />
    </ReactFlowProvider>
  </React.StrictMode>,
);
