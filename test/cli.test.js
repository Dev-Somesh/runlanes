import { spawn } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "src", "cli.js");
const FIX = path.join(here, "fixtures", "claude-code");

/** A project with enough runs that its JSON cannot fit in a pipe's buffer. */
function stageLarge(t, runs = 600) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rl-cli-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "repo");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  const proj = path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const subs = path.join(proj, "sess-1", "subagents");
  fs.mkdirSync(subs, { recursive: true });
  fs.copyFileSync(path.join(FIX, "parent.jsonl"), path.join(proj, "sess-1.jsonl"));
  for (let i = 0; i < runs; i++) {
    fs.copyFileSync(path.join(FIX, "run-writer.jsonl"), path.join(subs, `agent-run-${i}.jsonl`));
    fs.copyFileSync(path.join(FIX, "run-writer.meta.json"), path.join(subs, `agent-run-${i}.meta.json`));
  }
  return { cwd, env: { ...process.env, HOME: home, USERPROFILE: home } };
}

test("--json reaches a slow reader whole", async (t) => {
  const { cwd, env } = stageLarge(t);
  const child = spawn(process.execPath, [CLI, "--dir", cwd, "--json"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  // Reading nothing at first fills the pipe. Exiting at that point is what cut
  // the output off part way through. The listener goes on before the pause:
  // Node discards a finished child's output if nothing is listening for it.
  const chunks = [];
  child.stdout.on("data", (c) => chunks.push(c));
  child.stdout.pause();
  setTimeout(() => child.stdout.resume(), 1500);
  assert.equal(await closed, 0);
  const out = Buffer.concat(chunks);
  assert.ok(out.length > 200 * 1024, `expected over 200 KB, got ${out.length} bytes`);
  assert.equal(JSON.parse(out.toString("utf8")).lifetime.runs, 600);
});

test("a reader that stops early does not crash --json", async (t) => {
  const { cwd, env } = stageLarge(t);
  const child = spawn(process.execPath, [CLI, "--dir", cwd, "--json"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  child.stdout.once("data", () => child.stdout.destroy());
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(stderr, "");
  assert.equal(code, 0);
});
