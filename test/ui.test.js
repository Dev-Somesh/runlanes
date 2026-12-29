import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { buildState } from "../src/server.js";

/**
 * Render the UI against a stub DOM.
 *
 * Every other test here checks data. None rendered the page, so a broken
 * render shipped with 67 tests green: a merge left `cur` referenced after the
 * variable was refactored away, and the console showed no runs, no history, no
 * graph and no Docs tab while the API returned all of it correctly.
 *
 * The stub is deliberately permissive — a Proxy that absorbs any property or
 * call — so this fails on genuine errors in the script (an undefined
 * identifier, a bad property access on real data) rather than on whichever DOM
 * method the UI happens to use next.
 */
function stubDom() {
  const node = () =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return undefined; // not a thenable
        if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
        if (prop === "length") return 0;
        if (prop === Symbol.iterator) return [][Symbol.iterator].bind([]);
        if (prop === "classList" || prop === "style" || prop === "dataset") return node();
        return node();
      },
      set: () => true,
      apply: () => node(),
      has: () => true,
    });

  const doc = node();
  return {
    document: doc,
    window: node(),
    console: { log() {}, error() {}, warn() {} },
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    addEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    Date,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Set,
    Map,
    isNaN,
    parseInt,
    parseFloat,
  };
}

async function uiScript() {
  const html = await readFile(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, "index.html must contain the UI script");
  return m[1];
}

test("the UI script runs against real state without throwing", async () => {
  const sandbox = stubDom();
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // Define the script, then call draw() with a real payload — the same shape
  // the server actually returns, so a field rename shows up here.
  vm.runInContext(await uiScript(), sandbox, { timeout: 5000 });

  const state = buildState(process.cwd());
  assert.doesNotThrow(() => {
    vm.runInContext("draw(__state)", Object.assign(sandbox, { __state: state }), {
      timeout: 5000,
    });
  }, "draw() threw on a real state payload");
});

test("draw survives an empty project with no sessions", async () => {
  const sandbox = stubDom();
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await uiScript(), sandbox, { timeout: 5000 });

  const empty = {
    generatedAt: new Date().toISOString(),
    uiVersion: "test",
    serverStale: false,
    sources: [],
    problems: [],
    current: null,
    sessions: [],
    documents: [],
    lifetime: { sessions: 0, runs: 0, running: 0, tokens: 0, outputTokens: 0, toolCalls: 0, agentSeconds: 0 },
  };
  assert.doesNotThrow(() => {
    vm.runInContext("draw(__empty)", Object.assign(sandbox, { __empty: empty }), { timeout: 5000 });
  }, "draw() threw with no sessions — the first-run case");
});

test("addresses and sharing controls collapse, and open when actually shared", async () => {
  // Addresses are configuration, not status — needed when you go looking,
  // noise otherwise. But a console reachable beyond this machine is a state
  // worth seeing without asking, so sharing forces it open.
  const html = await readFile(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const fn = html.slice(html.indexOf("function renderAccess"));

  assert.match(fn, /<details class="accessdisc"/, "access panel must be a details element");
  assert.match(fn, /const open\s*=\s*sharing\s*\|\|/, "sharing must force the panel open");
  assert.match(fn, /at-access-open/, "the open/closed choice must be remembered");

  // localStorage throws in private mode; the console must not break there.
  const guarded = fn.slice(fn.indexOf("at-access-open") - 300, fn.indexOf("at-access-open") + 400);
  assert.match(guarded, /try\s*\{/, "localStorage access must be guarded");

  // The summary has to say something useful while collapsed, or collapsing it
  // just hides whether the console is exposed.
  assert.match(fn, /this machine only/, "collapsed summary must state the reachability");
});

/** The UI script in a sandbox whose window is not a snapshot. */
async function liveUi({ reduced = false } = {}) {
  const sandbox = stubDom();
  sandbox.matchMedia = () => ({ matches: reduced });
  sandbox.cancelAnimationFrame = () => {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await uiScript(), sandbox, { timeout: 5000 });
  const run = (code, vars = {}) => vm.runInContext(code, Object.assign(sandbox, vars), { timeout: 5000 });
  return run;
}

const ev = (path, kind, s) => ({ path, kind, at: `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z` });
const agent = (id, fileEvents, status = "running") => ({
  id,
  name: id,
  status,
  tokens: 0,
  reads: fileEvents.filter((e) => e.kind === "read").map((e) => e.path),
  writes: fileEvents.filter((e) => e.kind === "write").map((e) => e.path),
  fileEvents,
});
/** Draw into a plain object so the markup and positions can be inspected. */
const DRAW = `follow(__runs,__t);
  __svg={setAttribute(){},querySelectorAll:()=>[],innerHTML:""};
  graph(__runs,[],__svg,false,[],true);__svg.innerHTML`;

test("an agent moves only for contact that is new since the last poll", async () => {
  const run = await liveUi();
  const first = agent("a", [ev("one.js", "read", 1), ev("two.js", "write", 2)]);
  run(DRAW, { __runs: [first], __t: 1000 });
  assert.equal(run(`(motion.trips.get("a")||[]).length`), 0, "history was replayed as live movement");
  assert.equal(run(`whereIs("a",1000).e.path`), "two.js");

  const next = agent("a", [...first.fileEvents, ev("three.js", "write", 9)]);
  run(DRAW, { __runs: [next], __t: 5000 });
  assert.equal(run(`motion.trips.get("a").length`), 1);
  assert.equal(run(`whereIs("a",5000).moving`), true);

  // Redrawing the same data, as a resize does, must not restart the trip.
  run(DRAW, { __runs: [next], __t: 5500 });
  assert.equal(run(`motion.trips.get("a")[0].start`), 5000);

  const end = run(`({w:whereIs("a",9000),g:motion.geo.get(edge("a","three.js"))})`);
  assert.equal(end.w.moving, false);
  assert.equal(end.w.e.path, "three.js");
  assert.equal(end.w.p[0], end.g[2]);
  assert.equal(end.w.p[1], end.g[3]);
});

test("a file only one running agent touched still gets a row to move to", async () => {
  const run = await liveUi();
  const html = run(DRAW, { __runs: [agent("a", [ev("solo.js", "write", 1)])], __t: 0 });
  assert.match(html, />solo\.js</);
  assert.match(html, /data-mark="a"/);
  assert.match(html, /class="flow"/);
});

test("a finished run has no marker, and reduced motion makes no trips", async () => {
  const run = await liveUi({ reduced: true });
  const a = agent("a", [ev("one.js", "write", 1)]);
  const done = agent("b", [ev("done.js", "write", 1)], "finished");
  assert.doesNotMatch(run(DRAW, { __runs: [a, done], __t: 0 }), /data-mark="b"/);
  run(DRAW, { __runs: [agent("a", [...a.fileEvents, ev("two.js", "read", 2)]), done], __t: 4000 });
  assert.equal(run(`motion.trips.get("a").length`), 0);
  assert.equal(run(`whereIs("a",4000).e.path`), "two.js");
});
