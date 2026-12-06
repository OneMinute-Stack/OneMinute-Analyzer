import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { ChangeTracker } from "../src/changes/engine.js";
import { ChangeJournal } from "../src/changes/store.js";
import { exactDiff } from "../src/changes/diff.js";
import { inventoryProject } from "../src/inventory.js";
import type { Change, EventAdapter } from "../src/changes/types.js";

async function fixture(run: (root: string) => Promise<void>) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "oma-changes-")),
  );
  try {
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
async function write(root: string, file: string, text: string | Buffer) {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), text);
}
async function until(predicate: () => boolean, timeout = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout)
      throw Error("Timed out waiting for observed change");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
class FakeAdapter implements EventAdapter {
  hint!: (file?: string) => void;
  async start(_root: string, hint: (file?: string) => void) {
    this.hint = hint;
  }
  async close() {}
}

test("baseline, consecutive revisions, reverts, deletion and recreation retain occurrence identity", () =>
  fixture(async (root) => {
    await write(root, "main.py", "print('A')\n");
    const tracker = await ChangeTracker.open(root);
    try {
      assert.equal((await tracker.scan()).baselineCreated, true);
      assert.equal(tracker.journal.stats().changes, 0);
      const baseline = tracker.journal.revisions("main.py")[0];
      for (const content of [
        "print('B')\n",
        "print('C')\n",
        "print('A')\n",
        "print('B')\n",
      ]) {
        await write(root, "main.py", content);
        const scan = await tracker.scan();
        assert.equal(scan.changes.length, 1);
        assert.equal(scan.changes[0].type, "modified");
        assert.equal(
          tracker.journal.diff(scan.changes[0].id).currentContent,
          content,
        );
      }
      const revisions = tracker.journal.revisions("main.py");
      assert.equal(revisions.length, 5);
      assert.equal(revisions[0].hash, revisions[3].hash);
      assert.notEqual(revisions[0].id, revisions[3].id);
      assert.equal(tracker.journal.stats().blobs, 3);
      assert.equal(revisions[1].previousRevisionId, baseline.id);
      await fs.unlink(path.join(root, "main.py"));
      const deletion = (await tracker.scan()).changes[0];
      assert.equal(deletion.type, "deleted");
      assert.equal(deletion.currentRevisionId, null);
      assert.equal(
        tracker.journal.diff(deletion.id).previousContent,
        "print('B')\n",
      );
      await write(root, "main.py", "print('A')\n");
      const creation = (await tracker.scan()).changes[0];
      assert.equal(creation.type, "created");
      assert.equal(creation.previousRevisionId, null);
      assert.equal((await tracker.scan()).changes.length, 0);
    } finally {
      await tracker.close();
    }
  }));

test("shared inventory includes languages, config, documentation and tests with existing exclusions", () =>
  fixture(async (root) => {
    for (const file of [
      "src/a.rs",
      "app.py",
      "main.go",
      "config.yaml",
      "README.md",
      "tests/a.py",
      "package.json",
      "node_modules/a.py",
      "dist/a.py",
      ".env",
      "vendor/a.py",
      "ignored/a.py",
      "nested/skip.py",
      "nested/keep.py",
    ])
      await write(root, file, file === "package.json" ? "{}" : "text\n");
    await write(root, ".gitignore", "ignored/\n");
    await write(root, "nested/.gitignore", "skip.py\n");
    const inventory = await inventoryProject(root, { profile: "tracking" });
    assert.deepEqual(
      inventory.files.sort(),
      [
        "README.md",
        "app.py",
        "config.yaml",
        "main.go",
        "nested/keep.py",
        "package.json",
        "src/a.rs",
        "tests/a.py",
      ].sort(),
    );
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      assert.equal(tracker.journal.stats().files, 8);
    } finally {
      await tracker.close();
    }
  }));

test("existing staged, unstaged and untracked Git changes are baseline, without requiring Git in detector", () =>
  fixture(async (root) => {
    execFileSync("git", ["init", "-q", root]);
    await write(root, "existing.py", "original\n");
    execFileSync("git", ["-C", root, "add", "existing.py"]);
    await write(root, "existing.py", "already modified\n");
    await write(root, "untracked.md", "already here\n");
    const tracker = await ChangeTracker.open(root);
    try {
      assert.deepEqual((await tracker.scan()).changes, []);
      assert.equal(
        tracker.journal
          .content(tracker.journal.revisions("existing.py")[0].id)
          .toString(),
        "already modified\n",
      );
    } finally {
      await tracker.close();
    }
  }));

test("exact diff preserves CRLF, whitespace, BOM and final newline; hunks reconstruct the result", () => {
  const cases = [
    ["", ""],
    ["", "\n"],
    ["a\n", "a"],
    ["a\r\n", "a\n"],
    ["\uFEFFa\r\n x\n", "a\r\n  x\n"],
    ["α\n😀\n", "α\n界\n"],
    ["a\nb\nc\n", "A\nb\nC\n"],
  ];
  for (const [before, after] of cases) {
    const diff = exactDiff(before, after)!;
    const tokens = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const hunk of [...diff.hunks].reverse()) {
      assert.deepEqual(
        tokens.slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldLines),
        hunk.removed,
      );
      tokens.splice(hunk.oldStart - 1, hunk.oldLines, ...hunk.added);
    }
    assert.equal(tokens.join(""), after);
    assert.equal(
      diff.addedLines,
      diff.hunks.reduce((sum, h) => sum + h.newLines, 0),
    );
  }
});

test("binary contents remain retrievable without fabricated line diffs", () =>
  fixture(async (root) => {
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      await write(root, "data.bin", Buffer.from([0, 255, 4]));
      const change = (await tracker.scan()).changes[0];
      assert.equal(tracker.journal.diff(change.id).diffStatus, "binary");
      assert.deepEqual(
        tracker.journal.content(change.currentRevisionId!),
        Buffer.from([0, 255, 4]),
      );
    } finally {
      await tracker.close();
    }
  }));

test("restart recovery finds net offline changes and retains both contents", () =>
  fixture(async (root) => {
    await write(root, "a.go", "before\n");
    let tracker = await ChangeTracker.open(root);
    await tracker.scan();
    await tracker.close();
    await write(root, "a.go", "after\n");
    await write(root, "new.md", "new\n");
    tracker = await ChangeTracker.open(root);
    try {
      const result = await tracker.scan("startup");
      assert.equal(result.baselineCreated, false);
      assert.equal(result.changes.length, 2);
      const diff = tracker.journal.diff(
        result.changes.find((c) => c.path === "a.go")!.id,
      );
      assert.equal(diff.previousContent, "before\n");
      assert.equal(diff.currentContent, "after\n");
      assert.equal(diff.reason, "startup");
      assert.equal(diff.attribution, "unknown");
    } finally {
      await tracker.close();
    }
  }));

test("conservative rename requires unique identity plus content; copies are creations", () =>
  fixture(async (root) => {
    await write(root, "old.rs", "fn main() {}\n");
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      await fs.rename(path.join(root, "old.rs"), path.join(root, "new.rs"));
      const changes = (await tracker.scan()).changes;
      assert.equal(changes.length, 1);
      assert.equal(changes[0].type, "renamed");
      assert.equal(changes[0].previousPath, "old.rs");
      await fs.copyFile(path.join(root, "new.rs"), path.join(root, "copy.rs"));
      assert.equal((await tracker.scan()).changes[0].type, "created");
    } finally {
      await tracker.close();
    }
  }));

test(
  "unreadable files and directories preserve last known contents",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () =>
    fixture(async (root) => {
      await write(root, "private/a.py", "before\n");
      const tracker = await ChangeTracker.open(root);
      try {
        await tracker.scan();
        await fs.chmod(path.join(root, "private/a.py"), 0);
        const unreadable = await tracker.scan();
        assert.equal(unreadable.changes.length, 0);
        assert.ok(unreadable.warnings.length);
        await fs.chmod(path.join(root, "private/a.py"), 0o600);
        await fs.chmod(path.join(root, "private"), 0);
        const blocked = await tracker.scan();
        assert.equal(blocked.changes.length, 0);
        assert.ok(blocked.warnings.length);
      } finally {
        await fs.chmod(path.join(root, "private"), 0o700);
        await fs.chmod(path.join(root, "private/a.py"), 0o600);
        await tracker.close();
      }
    }),
);

test("capture limits retain last revision and report coverage rather than deletion", () =>
  fixture(async (root) => {
    await write(root, "a.py", "a");
    const tracker = await ChangeTracker.open(root, { maxFileBytes: 10 });
    try {
      await tracker.scan();
      await write(root, "a.py", "x".repeat(11));
      const result = await tracker.scan();
      assert.equal(result.changes.length, 0);
      assert.ok(result.warnings.length);
      assert.equal(
        tracker.journal
          .content(tracker.journal.revisions("a.py")[0].id)
          .toString(),
        "a",
      );
    } finally {
      await tracker.close();
    }
  }));

test("ignore scope changes do not masquerade as file creations or deletions", () =>
  fixture(async (root) => {
    await write(root, "a.py", "a");
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      await write(root, ".gitignore", "a.py\n");
      assert.equal((await tracker.scan()).changes.length, 0);
      await write(root, "a.py", "b");
      await write(root, ".gitignore", "");
      assert.equal((await tracker.scan()).changes.length, 0);
      await write(root, "a.py", "c");
      assert.equal((await tracker.scan()).changes[0].type, "modified");
    } finally {
      await tracker.close();
    }
  }));

test("duplicate event hints are coalesced; only dirty file content is recaptured", () =>
  fixture(async (root) => {
    await write(root, "a.py", "a");
    await write(root, "b.py", "b");
    const adapter = new FakeAdapter();
    const events: Change[] = [];
    const tracker = await ChangeTracker.open(root, {
      adapter,
      settleMs: 20,
      reconcileMs: 60_000,
      onChanges: (changes) => events.push(...changes),
    });
    try {
      await tracker.start();
      await write(root, "a.py", "changed");
      for (let i = 0; i < 100; i++) adapter.hint("a.py");
      await until(() => events.length === 1);
      assert.equal(
        JSON.parse(tracker.journal.metadata("lastScan")!).captured,
        1,
      );
      for (let i = 0; i < 100; i++) adapter.hint("a.py");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(events.length, 1);
    } finally {
      await tracker.close();
    }
  }));

test("periodic reconciliation recovers missing watcher events", () =>
  fixture(async (root) => {
    const adapter = new FakeAdapter();
    const events: Change[] = [];
    const tracker = await ChangeTracker.open(root, {
      adapter,
      settleMs: 10,
      reconcileMs: 50,
      onChanges: (changes) => events.push(...changes),
    });
    try {
      await tracker.start();
      await write(root, "missed.py", "recovered\n");
      await until(() => events.length === 1);
      assert.equal(events[0].type, "created");
    } finally {
      await tracker.close();
    }
  }));

test("real watcher handles atomic saves, new directories and bulk changes", () =>
  fixture(async (root) => {
    await write(root, "a.py", "before\n");
    const events: Change[] = [];
    const tracker = await ChangeTracker.open(root, {
      settleMs: 20,
      reconcileMs: 60_000,
      onChanges: (changes) => events.push(...changes),
    });
    try {
      await tracker.start();
      await write(root, ".save-temp", "after\n");
      await fs.rename(path.join(root, ".save-temp"), path.join(root, "a.py"));
      await until(() => events.some((c) => c.path === "a.py"));
      assert.deepEqual(
        events.filter((c) => c.path === "a.py").map((c) => c.type),
        ["modified"],
      );
      for (let i = 0; i < 30; i++)
        await write(root, `newdir/f${i}.go`, `version ${i}\n`);
      await until(
        () => events.filter((c) => c.type === "created").length === 30,
      );
      await fs.rm(path.join(root, "newdir"), { recursive: true });
      await until(
        () => events.filter((c) => c.type === "deleted").length === 30,
      );
    } finally {
      await tracker.close();
    }
  }));

test("SQLite rollback retains current state and removes orphan revisions on failed commit", () =>
  fixture(async (root) => {
    await write(root, "a.py", "a");
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      tracker.journal.db.exec(
        "CREATE TRIGGER reject_change BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      await write(root, "a.py", "b");
      await assert.rejects(tracker.scan(), /injected failure/);
      assert.equal(tracker.journal.stats().revisions, 1);
      assert.equal(tracker.journal.stats().blobs, 1);
      tracker.journal.db.exec("DROP TRIGGER reject_change");
      assert.equal((await tracker.scan()).changes.length, 1);
      const reader = new ChangeJournal(tracker.databasePath);
      try {
        assert.equal(reader.stats().changes, 1);
      } finally {
        reader.close();
      }
    } finally {
      await tracker.close();
    }
  }));

test("process death rolls back an open transaction and restart reconciles current bytes", () =>
  fixture(async (root) => {
    await write(root, "a.py", "before");
    let tracker = await ChangeTracker.open(root);
    await tracker.scan();
    const database = tracker.databasePath;
    await tracker.close();
    const driver = path.resolve("node_modules/better-sqlite3/lib/index.js");
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [
          "-e",
          `
    const Database = require(${JSON.stringify(driver)});
    const db = new Database(${JSON.stringify(database)});
    db.exec("BEGIN IMMEDIATE; UPDATE files SET revision=NULL; DELETE FROM metadata WHERE key='baselineAt'");
    process.kill(process.pid, 'SIGKILL');
  `,
        ],
        { stdio: "pipe" },
      ),
    );
    await write(root, "a.py", "after");
    tracker = await ChangeTracker.open(root);
    try {
      const result = await tracker.scan("startup");
      assert.equal(result.baselineCreated, false);
      assert.equal(result.changes.length, 1);
      assert.equal(
        tracker.journal.diff(result.changes[0].id).previousContent,
        "before",
      );
      assert.equal(
        tracker.journal.db.pragma("integrity_check", { simple: true }),
        "ok",
      );
    } finally {
      await tracker.close();
    }
  }));

test("full reconciliation detects equal-length contents even when mtime is restored", () =>
  fixture(async (root) => {
    await write(root, "a.py", "aaaa");
    const tracker = await ChangeTracker.open(root);
    try {
      await tracker.scan();
      const stat = await fs.stat(path.join(root, "a.py"));
      await write(root, "a.py", "bbbb");
      await fs.utimes(path.join(root, "a.py"), stat.atime, stat.mtime);
      const results = await Promise.all([tracker.scan(), tracker.scan()]);
      assert.equal(
        results.reduce((sum, result) => sum + result.changes.length, 0),
        1,
      );
    } finally {
      await tracker.close();
    }
  }));

test(
  "initial unreadable contents are completed as baseline and not attributed as creations",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () =>
    fixture(async (root) => {
      await write(root, "a.py", "baseline");
      await fs.chmod(path.join(root, "a.py"), 0);
      const tracker = await ChangeTracker.open(root);
      try {
        assert.ok((await tracker.scan()).warnings.length);
        await fs.chmod(path.join(root, "a.py"), 0o600);
        assert.equal((await tracker.scan()).changes.length, 0);
        assert.equal(tracker.journal.revisions("a.py").length, 1);
      } finally {
        await fs.chmod(path.join(root, "a.py"), 0o600);
        await tracker.close();
      }
    }),
);

test("custom database path cannot feed its own changes back into tracking", () =>
  fixture(async (root) => {
    const adapter = new FakeAdapter();
    const tracker = await ChangeTracker.open(root, {
      databasePath: path.join(root, ".state/journal.sqlite"),
      adapter,
      settleMs: 10,
    });
    try {
      await tracker.start();
      const lastScan = tracker.journal.metadata("lastScan");
      adapter.hint(".state/journal.sqlite-wal");
      adapter.hint(".state/journal.sqlite");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(tracker.journal.metadata("lastScan"), lastScan);
      assert.equal(tracker.journal.stats().files, 0);
    } finally {
      await tracker.close();
    }
  }));


test("custom database in scanned source is rejected", () =>
  fixture(async (root) => {
    const tracker = await ChangeTracker.open(root, {databasePath: path.join(root, "journal.sqlite")});
    try {
      await assert.rejects(tracker.start(), /Graph journal must be outside scanned source or inside a hidden state directory/);
    } finally { await tracker.close(); }
  }));
