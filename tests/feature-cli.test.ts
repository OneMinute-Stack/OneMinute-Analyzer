import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const cli = new URL("../src/cli.ts", import.meta.url).pathname;
test("CLI removes project discovery options and rejects them before scanning", async () => {
  const help = await exec(process.execPath, ["--import", "tsx", cli, "--help"]);
  assert.doesNotMatch(help.stdout, /--features-model|--explanation|--feature-batches/);
  for (const [args, message] of [
    [["--feature-batches", "1"], /Unknown option/],
    [["--features-model", "local"], /Unknown option/],
    [["--explanation", "graph.json"], /Unknown option/],
  ] as const) {
    await assert.rejects(
      exec(process.execPath, [
        "--import",
        "tsx",
        cli,
        "analyze",
        "init",
        ...args,
      ]),
      (error: unknown) => {
        const result = error as { stderr: string; stdout: string };
        assert.match(result.stderr, message);
        assert.ok(!result.stdout.includes("scanning"));
        return true;
      },
    );
  }
});
