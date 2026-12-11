import {runtimeFile} from '../runtime-paths.js';
import {setupVersion} from './setup-version.js';
import {executable as agentExecutable} from '../chat-harness.js';
import { removeProjectInstructions } from "../project-engine/setup.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { capabilities, hookNames } from "./adapters.js";
import {
  agentDirectory,
  durableWrite,
  readRegular,
  secureDirectory,
} from "./delivery.js";
import type { Installation, Provider } from "./types.js";
const exec = promisify(execFile);
export async function detect(
  provider: Provider,
  executable: string = provider,
) {
  try {
    const launch=executable===provider?await agentExecutable(provider):{command:executable,prefix:[]};
    const { stdout } = await exec(launch.command, [...launch.prefix,"--version"], {
      timeout: 5000,
      maxBuffer: 8192,
    });
    const version = /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(stdout)?.[1] ?? "unknown";
    return {
      provider,
      executable,
      version,
      capabilities: capabilities(provider, version),
    };
  } catch {
    return {
      provider,
      executable,
      version: "unknown",
      capabilities: capabilities(provider, "unknown"),
      diagnostic:
        "Unable to execute --version; check PATH and the agent's Node requirements.",
    };
  }
}
const quote = (s: string) =>
  process.platform === "win32"
    ? `"${s.replace(/"/g, '""')}"`
    : `'${s.replace(/'/g, "'\\''")}'`;
async function settings(file: string) {
  try {
    const text = await readRegular(file, 2_000_000);
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error("Invalid settings object");
    return { text, value };
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
    return { text: null, value: {} };
  }
}
export async function installations(root: string): Promise<Installation[]> {
  const dir = agentDirectory(root);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e: any) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const result: Installation[] = [];
  for (const name of names.filter((n) => /^[a-f0-9-]{36}\.json$/.test(n)))
    result.push(JSON.parse(await readRegular(path.join(dir, name))));
  return result;
}
/** Project-scoped only. Managed/global settings are never written. */
export async function connect(
  root: string,
  provider: Provider,
  version: string,
  options: {defaultPromptTitles?:boolean} = {},
) {
  root = await fs.realpath(root);
  const caps = capabilities(provider, version);
  if (caps.profile === "unsupported") throw Error(caps.diagnostics.join(" "));
  const folder = path.join(root, provider === "codex" ? ".codex" : ".claude");
  await secureDirectory(folder);
  await secureDirectory(agentDirectory(root));
  const settingsPath = path.join(
    folder,
    provider === "codex" ? "hooks.json" : "settings.local.json",
  );
  const lock = await fs.open(`${settingsPath}.oma-lock`, "wx", 0o600);
  try {
    const prior=(await installations(root)).find(i=>i.provider===provider);
    const original = await settings(settingsPath);
    const id = prior?.id ?? randomUUID();
    const receipt = path.join(agentDirectory(root), `${id}.json`);
    const command = [
      process.execPath,
      fileURLToPath(runtimeFile("./agents/hook.js")),
      receipt,
    ]
      .map(quote)
      .join(" ");
    const installation: Installation = {
      ...prior,
      ...(options.defaultPromptTitles ? {retainPromptTitle:prior?.retainPromptTitle ?? true} : {}),
      schemaVersion: 1,
      omaSetupVersion: await setupVersion(),
      id,
      provider,
      version,
      root,
      settingsPath,
      command,
      events: hookNames(caps),
      capabilities: caps,
      secret: prior?.secret ?? randomBytes(32).toString("hex"),
    };
    const next = original.value;
    if (
      next.hooks !== undefined &&
      (!next.hooks ||
        typeof next.hooks !== "object" ||
        Array.isArray(next.hooks))
    )
      throw Error("Invalid hooks settings");
    next.hooks ??= {};
    if(prior){
      if(prior.root!==root||prior.settingsPath!==settingsPath)throw Error('Existing OMA hook receipt belongs to a different project; retained.');
      const counts=new Map<string,number>();
      for(const [name,groups] of Object.entries(next.hooks)){
        if(!Array.isArray(groups))throw Error('Invalid hook group');
        for(const group of groups){
          for(const hook of group.hooks??[]){
            if(hook.command!==prior.command)continue;
            if(Object.keys(group).some(k=>k!=='hooks')||hook.type!=='command'||hook.timeout!==2||Object.keys(hook).some(k=>!['type','command','timeout'].includes(k)))throw Error('Custom OMA hooks retained; review them before updating.');
            counts.set(name,(counts.get(name)??0)+1);
          }
        }
      }
      if(JSON.stringify(prior)===JSON.stringify(installation)&&counts.size===installation.events.length&&installation.events.every(name=>counts.get(name)===1))return prior;
      for(const [name,groups] of Object.entries(next.hooks)){
        next.hooks[name]=(groups as any[]).flatMap(group=>{
          if(!Array.isArray(group.hooks))return [group];
          const hooks=group.hooks.filter((h:any)=>h.command!==prior.command);
          return hooks.length?[{...group,hooks}]:[];
        });
        if(!next.hooks[name].length)delete next.hooks[name];
      }
    }
    for (const name of installation.events) {
      if (next.hooks[name] !== undefined && !Array.isArray(next.hooks[name]))
        throw Error("Invalid hook group");
      (next.hooks[name] ??= []).push({
        hooks: [{ type: "command", command, timeout: 2 }],
      });
    }
    // Recheck after preparation. Cooperating OMA installers are locked; external editors are not.
    if ((await settings(settingsPath)).text !== original.text)
      throw Error("Settings changed during setup; retry");
    await durableWrite(receipt, JSON.stringify(installation));
    try {
      await durableWrite(settingsPath, JSON.stringify(next, null, 2) + "\n");
    } catch (e) {
      if(prior)await durableWrite(receipt,JSON.stringify(prior));
      else await fs.rm(receipt, { force: true });
      throw e;
    }
    return installation;
  } finally {
    await lock.close();
    await fs.rm(`${settingsPath}.oma-lock`, { force: true });
  }
}
export async function disconnect(root: string, provider: Provider) {
  root = await fs.realpath(root);
  const instructionsRemoved = await removeProjectInstructions(root, provider);
  const install = (await installations(root)).find(
    (i) => i.provider === provider,
  );
  if (!install)
    return { removed: 0, instructionsRemoved, diagnostics: [instructionsRemoved ? "OMA project instructions removed; reconnect the agent session. No hook installation found." : "No OMA installation found"] };
  const lock = await fs.open(`${install.settingsPath}.oma-lock`, "wx", 0o600);
  try {
    const original = await settings(install.settingsPath);
    let removed = 0;
    const next = original.value;
    for (const name of install.events) {
      if (!Array.isArray(next.hooks?.[name])) continue;
      next.hooks[name] = next.hooks[name].flatMap((group: any) => {
        if (!Array.isArray(group.hooks)) return [group];
        const hooks = group.hooks.filter((h: any) => {
          // Preserve later edits to our entry, including added handler fields.
          const ours =
            h.type === "command" &&
            h.command === install.command &&
            h.timeout === 2 &&
            Object.keys(h).every((k) =>
              ["type", "command", "timeout"].includes(k),
            ) &&
            Object.keys(group).every((k) => k === "hooks");
          if (ours) removed++;
          return !ours;
        });
        return hooks.length ? [{ ...group, hooks }] : [];
      });
    }
    if ((await settings(install.settingsPath)).text !== original.text)
      throw Error("Settings changed during removal; retry");
    await durableWrite(
      install.settingsPath,
      JSON.stringify(next, null, 2) + "\n",
    );
    // Revoke the receipt even if a user-edited command remains: it must not continue collecting.
    await fs.rename(
      path.join(agentDirectory(root), `${install.id}.json`),
      path.join(agentDirectory(root), `${install.id}.removed`),
    );
    return {
      removed,
      instructionsRemoved,
      diagnostics:
        removed !== install.events.length
          ? [
              "Modified or missing OMA entries were preserved; inspect settings for remnants. Delivery receipt revoked.",
            ]
          : [],
    };
  } finally {
    await lock.close();
    await fs.rm(`${install.settingsPath}.oma-lock`, { force: true });
  }
}
