#!/usr/bin/env bun
// Self-check for the recording pipeline, end to end, against real pages in real browsers:
// init-page.cjs (the MCP bridge) -> human.js -> video-cut.js -> report.js build -> the HTML report.
//
//   bun video-selftest.js [--out <dir>] [--jev]
//
// Prints one PASS/FAIL/SKIP line per check and exits 1 on any FAIL. Needs network for npx (@playwright/mcp),
// Google Chrome, and ffmpeg/ffprobe on PATH. About two minutes without --jev.
//
// The Claude-runner half drives two @playwright/mcp servers over stdio the way a runner subagent does: navigate,
// type, click, browser_run_code_unsafe for page.__startVideo / __runStep / __stopVideo, and one `report.js record`
// per step as it finishes, so video-cut.js lines the clips up against real timestamps. The pages are
// video-fixture/app.html and video-fixture/shared.html, served from here with a small list API for the two-actor
// scenario.
//
// --jev also runs jev-run.js on video-fixture/app.feature, with --video and again with --width 320. It needs
// TYPESAFE_API_KEY and is skipped without it.
//
// Everything lands in <dir>: run/ and run-jev/ (run.db, video/, frames/, report.html), shots/ (the frames
// and screenshots the pixel checks compared).
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { parseArgs } from "util";
import { videoName, VIDEO_SIZE } from "./human.js";
import { HEIGHT } from "./responsive.js";

const HERE = import.meta.dir;
const { values: opts } = parseArgs({ options: { out: { type: "string" }, jev: { type: "boolean" } } });
const OUT = path.resolve(opts.out ?? "/private/tmp/claude-501/-Users-robmadole-Development-repos-robmadole-agent-tools/86a96528-9c6a-4f0d-843f-c55a75dc0220/scratchpad/video-selftest");
const INIT = path.join(HERE, "init-page.cjs");
const REPORT = path.join(HERE, "report.js");
const RUN = path.join(OUT, "run");
const SHOTS = path.join(OUT, "shots");
const started = Date.now();

// Only what this script makes is removed.
fs.mkdirSync(OUT, { recursive: true });
for (const p of ["run", "run-jev", "specs", "shots", "mcp-a", "mcp-b", "jev-artifacts"]) {
  fs.rmSync(path.join(OUT, p), { recursive: true, force: true });
}
for (const p of ["specs", "shots", "mcp-a", "mcp-b"]) fs.mkdirSync(path.join(OUT, p), { recursive: true });

// --- results ------------------------------------------------------------------------------------------------
const results = [];
async function check(name, fn) {
  try { results.push({ name, state: "PASS", note: (await fn()) ?? "" }); }
  catch (e) { results.push({ name, state: "FAIL", note: String(e?.message ?? e).split("\n").slice(0, 4).join(" | ") }); }
}
const skip = (name, why) => results.push({ name, state: "SKIP", note: why });
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const same = (a, b, what) => expect(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

// --- specs --------------------------------------------------------------------------------------------------
const FEATURE = "specs/selftest.feature";
const SHARED = "specs/shared.feature";
const SIGN_IN = ['Given I am on the "Sign In" page', 'When I fill in "Email" with "user@example.com"',
  'And I fill in "Password" with "password"', 'And I click the "Sign in" button'];
const REJECTED = ['Given I am on the "Sign In" page', 'When I fill in "Email" with "nobody@test.dev"',
  'And I click the "Sign in" button', 'Then I should see "Invalid email or password"'];
const SCENARIOS = {
  "Sign in": [...SIGN_IN, 'Then I should see "Welcome back"'],
  "Save settings below the fold": [...SIGN_IN, 'And I select "Pro" from the "Plan" dropdown',
    'And I check the "Agree to terms" checkbox', 'And I click the "Save" button', 'Then I should see "Settings saved: Pro"'],
  "Wrong password": ['Given I am on the "Sign In" page', 'When I fill in "Email" with "user@example.com"',
    'And I fill in "Password" with "wrongpassword"', 'And I click the "Sign in" button', 'Then I should see "Invalid email or password"'],
  "Recording never stopped": REJECTED,
  "Runner dies": REJECTED,
};
const TOGETHER = "Alice adds an item and Bob sees it";
const SHARED_STEPS = ['Given Alice and Bob are on the "Shared list" page', 'When Alice fills in "Item" with "Tent"',
  'And Alice clicks the "Add" button', 'Then Bob should see "Tent"'];
fs.writeFileSync(path.join(OUT, FEATURE), "Feature: Video selftest\n\n" + Object.entries(SCENARIOS)
  .map(([name, steps]) => `  Scenario: ${name}\n${steps.map((s) => `    ${s}\n`).join("")}`).join("\n"));
fs.writeFileSync(path.join(OUT, SHARED), `Feature: Shared list\n\n  Scenario: ${TOGETHER}\n${SHARED_STEPS.map((s) => `    ${s}\n`).join("")}`);
fs.copyFileSync(path.join(HERE, "video-fixture", "app.feature"), path.join(OUT, "specs", "app.feature"));

// --- the app ------------------------------------------------------------------------------------------------
// Over http: the MCP server refuses file:// URLs.
let items = [];
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/items") {
      if (req.method === "POST") items.push(String((await req.json()).name));
      if (req.method === "DELETE") items = [];
      return Response.json(items);
    }
    if (u.pathname === "/app.html" || u.pathname === "/shared.html") {
      return new Response(Bun.file(path.join(HERE, "video-fixture", u.pathname)), { headers: { "content-type": "text/html" } });
    }
    return new Response("not found", { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
const CTX = { base: BASE, routes: { "Sign In": "/app.html", "Shared list": "/shared.html" } };

// --- report.js, as a runner calls it --------------------------------------------------------------------------
function report(args, { ok = true } = {}) {
  const p = spawnSync("bun", [REPORT, ...args], { cwd: OUT, encoding: "utf8" });
  if (ok && p.status !== 0) throw new Error(`report.js ${args.slice(0, 3).join(" ")} exited ${p.status}: ${p.stderr.trim().split("\n").at(-1)}`);
  return p.stdout.trim();
}
const recorded = {}; // clip base name -> how many step records fell inside its recording
function record(feature, scenario, step, passed, { clips, extra = [] }) {
  report(["record", "--run", "run", "--feature", feature, "--scenario", scenario, "--step", step,
    "--status", passed ? "passed" : "failed", "--runner", "claude", "--run-id", "claude-1", ...extra]);
  for (const c of clips) recorded[c] = (recorded[c] ?? 0) + 1;
}

// --- a minimal MCP stdio client (as in init-page-selftest.js) -------------------------------------------------
const clients = [];
function client(name) {
  const cwd = path.join(OUT, name);
  // Its own process group, so stopping it takes npx's child (the server) and the browser with it.
  const srv = spawn("npx", ["@playwright/mcp@latest", "--isolated", "--headless", "--output-dir", cwd, "--init-page", INIT],
    { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let buf = "", id = 0;
  const waiting = new Map();
  srv.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {}
    }
  });
  const send = (method, params) => new Promise((res, rej) => {
    const n = ++id;
    const timer = setTimeout(() => rej(new Error(`${name}: timed out waiting for ${method} ${params?.name ?? ""}`)), 90_000);
    waiting.set(n, (m) => { clearTimeout(timer); res(m); });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  const c = {
    name, cwd,
    async start() {
      await send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "video-selftest", version: "1" } });
      srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    // A tool call's text, whatever it says.
    async tool(tool, args = {}) {
      const r = await send("tools/call", { name: tool, arguments: args });
      return (r.result?.content ?? []).map((x) => x.text ?? "").join("\n") + (r.error ? ` ${JSON.stringify(r.error)}` : "");
    },
    // browser_run_code_unsafe with a function and one JSON argument; its return value comes back parsed.
    async run(fn, arg) {
      const text = await c.tool("browser_run_code_unsafe", { code: `async (page) => (${fn.toString()})(page, ${JSON.stringify(arg ?? null)})` });
      const m = text.match(/### Result\n([\s\S]*?)(?:\n### |$)/);
      try { return JSON.parse(m[1]); } catch { throw new Error(`${name}: browser_run_code_unsafe gave no result: ${text.slice(0, 300)}`); }
    },
    stop() { try { process.kill(-srv.pid, "SIGTERM"); } catch {} },
  };
  clients.push(c);
  return c;
}
function cleanup() {
  for (const c of clients) c.stop();
  server.stop(true);
}
process.on("SIGINT", () => { cleanup(); process.exit(130); });

// --- what a runner does ---------------------------------------------------------------------------------------
const startVideo = (c, feature, scenario, more = {}) => c.run((page, a) => page.__startVideo(a), { run: RUN, feature, scenario, ...more });
const stopVideo = (c) => c.run((page) => page.__stopVideo());
const bridge = (c, raw) => c.run((page, a) => page.__runStep(a.raw, a.ctx), { raw, ctx: CTX });
const unsettled = [];
// One spec step: the bridge settles it, then it is recorded, as a runner does when __runStep returns true.
async function step(c, feature, scenario, text, o) {
  const done = await bridge(c, o.raw ?? text);
  if (!done) unsettled.push(`${scenario}: ${text}`);
  record(feature, scenario, text, done, o);
  return done;
}
// Where the page is scrolled to, and whether an element (by selector, or the one holding a text) is inside the viewport.
const where = (c, target) => c.run((page, t) => page.evaluate((t) => {
  const el = t.text ? [...document.querySelectorAll(t.css)].find((e) => e.textContent.includes(t.text)) : document.querySelector(t.css);
  const r = el?.getBoundingClientRect();
  return { scrollY: Math.round(scrollY), found: Boolean(el), inView: Boolean(r) && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight };
}, t), target);
const screenshot = (c, name) => c.run((page, file) => page.screenshot({ path: file }).then(() => file), path.join(SHOTS, name));

// --- pixels ---------------------------------------------------------------------------------------------------
// One frame of anything ffmpeg reads (a .png, the first frame of a .webm or .mp4) as raw RGB.
function rgb(file, filter) {
  const p = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: 64 << 20 });
  if (p.status !== 0 || !p.stdout.length) throw new Error(`ffmpeg could not read a frame of ${path.basename(file)}: ${p.stderr.toString().trim().split("\n").at(-1)}`);
  return p.stdout;
}
const small = (file) => rgb(file, "scale=320:180");
// Pixels that clearly differ.
const changed = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 60) n++; return n; };
const probe = (file) => {
  const p = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file], { encoding: "utf8" });
  const j = JSON.parse(p.stdout || "{}");
  return { width: j.streams?.[0]?.width, height: j.streams?.[0]?.height, duration: Number(j.format?.duration) };
};

const clip = (feature, scenario, actor, width) => path.join(RUN, "video", videoName(feature, scenario, actor, width));
const CLIPS = {
  signIn: clip(FEATURE, "Sign in"), settings: clip(FEATURE, "Save settings below the fold"), wrong: clip(FEATURE, "Wrong password"),
  neverStopped: clip(FEATURE, "Recording never stopped"), narrow: clip(FEATURE, "Sign in", null, 375), dies: clip(FEATURE, "Runner dies"),
  alice: clip(SHARED, TOGETHER, "Alice"), bob: clip(SHARED, TOGETHER, "Bob"),
};
const key = (base) => path.basename(base);
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

// ==============================================================================================================
// The Claude-runner path
// ==============================================================================================================
const seen = {}; // what the drive observed, for the checks after it
let driveError = null;
try {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    if (spawnSync(tool, ["-version"], { stdio: "ignore" }).status !== 0) throw new Error(`${tool} is not on PATH`);
  }
  report(["init", "--run", "run", FEATURE, SHARED]);
  const A = client("mcp-a"), B = client("mcp-b");
  await Promise.all([A.start(), B.start()]);

  // --- three scenarios back to back in one tab ---------------------------------------------------------------
  let on = { clips: [key(CLIPS.signIn)] };
  seen.start1 = await startVideo(A, FEATURE, "Sign in");
  for (const [i, s] of SCENARIOS["Sign in"].entries()) {
    await step(A, FEATURE, "Sign in", s, on);
    if (i === 0) await screenshot(A, "ref-sign-in-page.png"); // what a scenario's first frame should look like
  }
  await screenshot(A, "end-of-sign-in.png");
  seen.stop1 = await stopVideo(A);

  on = { clips: [key(CLIPS.settings)] };
  seen.start2 = await startVideo(A, FEATURE, "Save settings below the fold");
  const settings = SCENARIOS["Save settings below the fold"];
  for (const s of settings.slice(0, 4)) await step(A, FEATURE, "Save settings below the fold", s, on);
  seen.beforeSelect = await where(A, { css: 'select[name="plan"]' });
  await step(A, FEATURE, "Save settings below the fold", settings[4], on);
  seen.afterSelect = await where(A, { css: 'select[name="plan"]' });
  await step(A, FEATURE, "Save settings below the fold", settings[5], on);
  await step(A, FEATURE, "Save settings below the fold", settings[6], on);
  // Back to the top, so the Then has to bring its text into view by itself.
  await A.run((page) => page.evaluate(() => scrollTo({ top: 0, behavior: "instant" })));
  seen.beforeThen = await where(A, { css: "#saved" });
  await step(A, FEATURE, "Save settings below the fold", settings[7], on);
  seen.afterThen = await where(A, { css: "#saved" });
  await screenshot(A, "end-of-save-settings.png");
  seen.stop2 = await stopVideo(A);

  // The third with the MCP's own tools instead of the bridge: navigate, type and click by snapshot ref.
  on = { clips: [key(CLIPS.wrong)] };
  const wrong = SCENARIOS["Wrong password"];
  seen.start3 = await startVideo(A, FEATURE, "Wrong password");
  const nav = await A.tool("browser_navigate", { url: `${BASE}/app.html` });
  const snapFile = nav.match(/\[Snapshot\]\(([^)]+\.yml)\)/)?.[1];
  const snap = snapFile ? fs.readFileSync(path.resolve(A.cwd, snapFile), "utf8") : nav;
  const ref = (role, name) => {
    const m = snap.match(new RegExp(`${role} "${name}" \\[ref=(\\w+)\\]`));
    if (!m) throw new Error(`no ${role} "${name}" in the snapshot browser_navigate gave: ${snap.slice(0, 200)}`);
    return m[1];
  };
  record(FEATURE, "Wrong password", wrong[0], /Page Title: Sign In/.test(nav), on);
  seen.type1 = await A.tool("browser_type", { element: "Email", target: ref("textbox", "Email"), text: "user@example.com" });
  record(FEATURE, "Wrong password", wrong[1], true, on);
  seen.type2 = await A.tool("browser_type", { element: "Password", target: ref("textbox", "Password"), text: "wrongpassword" });
  record(FEATURE, "Wrong password", wrong[2], true, on);
  seen.click = await A.tool("browser_click", { element: "Sign in", target: ref("button", "Sign in") });
  record(FEATURE, "Wrong password", wrong[3], true, on);
  seen.typed = await A.run((page) => page.evaluate(() => [document.querySelector("[name=email]").value, document.querySelector("[name=password]").value]));
  // The pointer is parked on the button it just clicked. Three pictures of that spot: the raw page (pointer and a
  // ripple in it), page.screenshot() as a runner's helper takes it, and the raw page with both hidden by hand.
  seen.overlay = await A.run(async (page, a) => {
    const box = await page.getByRole("button", { name: "Sign in" }).boundingBox();
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    const cdp = await page.context().newCDPSession(page);
    const raw = async () => (await cdp.send("Page.captureScreenshot", { format: "png" })).data;
    const ripple = () => page.evaluate(([x, y]) => window.__ripple?.(x, y), [x, y]);
    const state = () => page.evaluate(() => {
      const g = document.querySelector("x-pw-glass");
      return { pointer: g ? getComputedStyle(g).display : null, ripples: document.querySelectorAll("[data-browser-test-ripple]").length };
    });
    await ripple();
    const before = await state();
    const control = await raw();
    await ripple();
    await page.screenshot({ path: a.patched });
    const tag = await page.addStyleTag({ content: "x-pw-glass, [data-browser-test-ripple] { display: none !important; }" });
    const clean = await raw();
    await tag.evaluate((e) => e.remove());
    await ripple();
    return { x, y, before, control, clean, after: await state() };
  }, { patched: path.join(SHOTS, "overlay-page-screenshot.png") });
  fs.writeFileSync(path.join(SHOTS, "overlay-control.png"), Buffer.from(seen.overlay.control, "base64"));
  fs.writeFileSync(path.join(SHOTS, "overlay-clean.png"), Buffer.from(seen.overlay.clean, "base64"));
  delete seen.overlay.control; delete seen.overlay.clean;
  // And the tool a runner takes its step screenshots with.
  // The server only writes inside its own workspace, so the file is moved beside the others afterwards.
  seen.mcpShot = await A.tool("browser_take_screenshot", { filename: "overlay-mcp-tool.png", scale: "css" });
  if (fs.existsSync(path.join(A.cwd, "overlay-mcp-tool.png"))) fs.renameSync(path.join(A.cwd, "overlay-mcp-tool.png"), path.join(SHOTS, "overlay-mcp-tool.png"));
  await step(A, FEATURE, "Wrong password", wrong[4], on);
  seen.stop3 = await stopVideo(A);

  // --- a recording nobody stops, then a width replay on the same tab ------------------------------------------
  on = { clips: [key(CLIPS.neverStopped)] };
  seen.start4 = await startVideo(A, FEATURE, "Recording never stopped");
  for (const s of REJECTED.slice(0, 2)) await step(A, FEATURE, "Recording never stopped", s, on);

  on = { clips: [key(CLIPS.narrow)], extra: ["--pass", "responsive", "--width", "375", "--run-id", "resp-375"] };
  seen.startNarrow = await startVideo(A, FEATURE, "Sign in", { width: 375 });
  for (const s of SCENARIOS["Sign in"]) await step(A, FEATURE, "Sign in", s, on);
  seen.narrowViewport = await A.run((page) => page.viewportSize());
  const measured = path.join(RUN, "responsive", "sign-in-375.json");
  seen.measure = await A.run((page, file) => page.__measure({ file }), measured);
  seen.findingOut = report(["finding", "--run", "run", "--focus", "responsive", "--feature", FEATURE, "--scenario", "Sign in",
    "--step", SCENARIOS["Sign in"].at(-1), "--width", "375", "--run-id", "resp-375", "--from", measured], { ok: false });
  seen.stopNarrow = await stopVideo(A);

  // --- two actors ----------------------------------------------------------------------------------------------
  await fetch(`${BASE}/api/items`, { method: "DELETE" });
  // Not recording yet: a fill still has to bring its field into view, for the step's screenshot.
  await bridge(B, 'Given I am on the "Shared list" page');
  seen.quietBefore = await where(B, { css: '[name="new-item"]' });
  seen.quietFill = await bridge(B, 'When I fill in "Item" with "draft"');
  seen.quietAfter = await where(B, { css: '[name="new-item"]' });

  on = { clips: [key(CLIPS.alice), key(CLIPS.bob)] };
  [seen.startAlice, seen.startBob] = await Promise.all([
    startVideo(A, SHARED, TOGETHER, { actor: "Alice" }), startVideo(B, SHARED, TOGETHER, { actor: "Bob" })]);
  const arrived = await Promise.all([A, B].map((c) => bridge(c, 'Given I am on the "Shared list" page')));
  seen.aliceViewport = await A.run((page) => page.viewportSize());
  record(SHARED, TOGETHER, SHARED_STEPS[0], arrived.every(Boolean), on);
  seen.fillBefore = await where(A, { css: '[name="new-item"]' });
  await step(A, SHARED, TOGETHER, SHARED_STEPS[1], { ...on, raw: 'When I fill in "Item" with "Tent"' });
  seen.fillAfter = await where(A, { css: '[name="new-item"]' });
  await step(A, SHARED, TOGETHER, SHARED_STEPS[2], { ...on, raw: 'And I click the "Add" button' });
  seen.bobBefore = await where(B, { css: "#items li", text: "Tent" });
  await step(B, SHARED, TOGETHER, SHARED_STEPS[3], { ...on, raw: 'Then I should see "Tent"' });
  seen.bobAfter = await where(B, { css: "#items li", text: "Tent" });
  [seen.stopAlice, seen.stopBob] = await Promise.all([stopVideo(A), stopVideo(B)]);

  // --- the runner dies mid-scenario ----------------------------------------------------------------------------
  on = { clips: [key(CLIPS.dies)] };
  seen.start5 = await startVideo(A, FEATURE, "Runner dies");
  for (const s of REJECTED.slice(0, 2)) await step(A, FEATURE, "Runner dies", s, on);
  seen.close = await A.tool("browser_close");
} catch (e) {
  driveError = e;
} finally {
  for (const c of clients) c.stop();
}

await check("drive: both MCP servers played every scenario without an error", () => {
  if (driveError) throw driveError;
  return `${Object.values(recorded).reduce((a, b) => a + b, 0)} step records`;
});
await check("bridge: every step handed to page.__runStep was settled by a helper", () => {
  expect(!unsettled.length, `not settled: ${unsettled.join("; ")}`);
});
await check("mcp tools: browser_navigate, browser_type and browser_click drive a recording tab", () => {
  for (const k of ["type1", "type2", "click"]) expect(seen[k] && !/### Error|Error:/.test(seen[k]), `${k}: ${String(seen[k]).slice(0, 200)}`);
  same(seen.typed, ["user@example.com", "wrongpassword"], "what the fields hold after browser_type");
});
await check("start/stop: __startVideo answers 'recording <file>', __stopVideo answers 'saved <file>'", () => {
  for (const [k, base] of [["start1", CLIPS.signIn], ["start2", CLIPS.settings], ["start3", CLIPS.wrong], ["start4", CLIPS.neverStopped],
    ["startAlice", CLIPS.alice], ["startBob", CLIPS.bob], ["start5", CLIPS.dies]]) same(seen[k], `recording ${base}.webm`, k);
  for (const [k, base] of [["stop1", CLIPS.signIn], ["stop2", CLIPS.settings], ["stop3", CLIPS.wrong], ["stopNarrow", CLIPS.narrow],
    ["stopAlice", CLIPS.alice], ["stopBob", CLIPS.bob]]) same(seen[k], `saved ${base}.webm`, k);
});
await check("recordings: every scenario left a .webm and a .video.json", () => {
  const missing = Object.values(CLIPS).flatMap((b) => [".webm", ".video.json"].map((e) => b + e)).filter((f) => !fs.existsSync(f) || !fs.statSync(f).size);
  expect(!missing.length, `missing: ${missing.map((f) => path.basename(f)).join(", ")}`);
  for (const b of [CLIPS.signIn, CLIPS.settings, CLIPS.wrong, CLIPS.alice, CLIPS.bob]) {
    const p = probe(b + ".webm");
    same([p.width, p.height], [VIDEO_SIZE.width, VIDEO_SIZE.height], `${key(b)}.webm size`);
  }
  return `${Object.keys(CLIPS).length} recordings`;
});
await check("recordings: the screencast starts at the first navigation, after __startVideo was called", () => {
  for (const b of Object.values(CLIPS)) {
    const m = json(b + ".video.json");
    expect(m.calledAt <= m.startedAt && m.startedAt < m.stoppedAt, `${key(b)}: calledAt ${m.calledAt}, startedAt ${m.startedAt}, stoppedAt ${m.stoppedAt}`);
  }
});

// 1. Each scenario's first frame is its own start page. The tab still shows the previous scenario's last page
// when __startVideo is called, and a screenshot of exactly that was taken just before. The recording's first frame
// has to look like a fresh Sign In page (a screenshot of one, from the first scenario) and not like that.
async function ownFirstFrame(file, previousEnd) {
  const first = small(file), page = small(path.join(SHOTS, "ref-sign-in-page.png")), prev = small(path.join(SHOTS, previousEnd));
  // Counted in pixels that clearly differ, at 320x180: a video frame's colors sit a level or two off a screenshot's
  // everywhere, which a mean difference adds up and a count ignores.
  const apart = changed(page, prev), toPage = changed(first, page), toPrev = changed(first, prev);
  spawnSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-frames:v", "1", path.join(SHOTS, `first-frame-${path.basename(file)}.png`)]);
  const note = `pixels of 57600 that differ: from its start page ${toPage}, from the previous end page ${toPrev} (those two pages differ in ${apart})`;
  expect(apart > 500, `the reference pages are too alike to tell apart: ${note}`);
  expect(toPage < apart / 5 && toPrev > apart / 2, `${path.basename(file)} does not open on its own start page: ${note}`);
  return note;
}
await check("first frame: scenario 2 of 3 in one tab opens on its own start page (raw recording)", () => ownFirstFrame(CLIPS.settings + ".webm", "end-of-sign-in.png"));
await check("first frame: scenario 3 of 3 in one tab opens on its own start page (raw recording)", () => ownFirstFrame(CLIPS.wrong + ".webm", "end-of-save-settings.png"));

// 2. Below the fold.
await check("below the fold: a select scrolls into view while recording", () => {
  expect(seen.beforeSelect.found && !seen.beforeSelect.inView && seen.beforeSelect.scrollY === 0, `the Plan select was not below the fold to begin with: ${JSON.stringify(seen.beforeSelect)}`);
  expect(seen.afterSelect.inView && seen.afterSelect.scrollY > 0, `after the step: ${JSON.stringify(seen.afterSelect)}`);
  return `scrollY 0 -> ${seen.afterSelect.scrollY}`;
});
await check('below the fold: a Then I should see "..." settled by a helper brings its text into view', () => {
  expect(seen.beforeThen.scrollY === 0 && !seen.beforeThen.inView, `the text was not off screen to begin with: ${JSON.stringify(seen.beforeThen)}`);
  expect(seen.afterThen.inView && seen.afterThen.scrollY > 0, `after the step: ${JSON.stringify(seen.afterThen)}`);
  return `scrollY 0 -> ${seen.afterThen.scrollY}`;
});
await check("below the fold: a fill scrolls into view while recording", () => {
  expect(!seen.fillBefore.inView && seen.fillBefore.scrollY === 0, `the Item field was not below the fold to begin with: ${JSON.stringify(seen.fillBefore)}`);
  expect(seen.fillAfter.inView && seen.fillAfter.scrollY > 0, `after the step: ${JSON.stringify(seen.fillAfter)}`);
  return `scrollY 0 -> ${seen.fillAfter.scrollY}`;
});
await check("below the fold: a fill scrolls into view when not recording too", () => {
  expect(seen.quietFill === true, "the fill was not settled");
  expect(!seen.quietBefore.inView && seen.quietAfter.inView && seen.quietAfter.scrollY > 0, `before ${JSON.stringify(seen.quietBefore)}, after ${JSON.stringify(seen.quietAfter)}`);
  return `scrollY 0 -> ${seen.quietAfter.scrollY}`;
});

// 3. Two actors.
await check("two actors: one recording per actor, named for them, and the watcher's page shows the other's change", () => {
  for (const [b, actor] of [[CLIPS.alice, "Alice"], [CLIPS.bob, "Bob"]]) {
    expect(b.endsWith(`--${actor.toLowerCase()}`), `${key(b)} is not named for ${actor}`);
    same(json(b + ".video.json").actor, actor, `${key(b)}.video.json actor`);
  }
  expect(seen.bobBefore.found, "Bob's page never showed Alice's item");
  expect(seen.bobAfter.inView && seen.bobAfter.scrollY > 0, `Bob's Then did not bring "Tent" into view: ${JSON.stringify(seen.bobAfter)}`);
});

// 4. Recordings nobody stopped.
await check("cut short: a recording still running at the next __startVideo is saved, and said so", () => {
  expect(String(seen.startNarrow).includes(`the previous recording was never stopped: saved ${CLIPS.neverStopped}.webm`), `__startVideo answered: ${seen.startNarrow}`);
  same(json(CLIPS.neverStopped + ".video.json").ended, "next scenario started", "ended");
});
await check("cut short: a recording still running at browser_close is saved", () => {
  expect(seen.close !== undefined, "browser_close was never reached");
  same(json(CLIPS.dies + ".video.json").ended, "closed", "ended");
});
await check("ended: a recording the runner stopped says 'stopped'", () => {
  for (const b of [CLIPS.signIn, CLIPS.settings, CLIPS.wrong, CLIPS.narrow, CLIPS.alice, CLIPS.bob]) same(json(b + ".video.json").ended, "stopped", `${key(b)} ended`);
});

// 5. The width replay.
await check("width replay: __startVideo({ width: 375 }) plays and records at 375x800", () => {
  same(seen.narrowViewport, { width: 375, height: HEIGHT }, "viewport during the replay");
  same(json(CLIPS.narrow + ".video.json").width, 375, ".video.json width");
  const p = probe(CLIPS.narrow + ".webm");
  // The encoder wants even sides, so 375 is written as 374.
  expect([374, 375, 376].includes(p.width) && p.height === HEIGHT, `recording is ${p.width}x${p.height}`);
  return `recording is ${p.width}x${p.height}`;
});
await check("width replay: the next recording on that tab is back at 1280x720", () => {
  same(seen.aliceViewport, VIDEO_SIZE, "viewport in the scenario after the replay");
});
await check("width replay: __measure writes findings JSON that report.js finding --from takes", () => {
  expect(!seen.measure.error, `__measure: ${seen.measure.error}`);
  const file = path.join(RUN, "responsive", "sign-in-375.json");
  same(seen.measure.file, file, "file __measure says it wrote");
  const found = json(file);
  expect(Array.isArray(found) && found.length === seen.measure.findings, `the file holds ${found.length} findings, __measure said ${seen.measure.findings}`);
  // app.html has no viewport meta, which is a finding at any phone width.
  expect(found.some((f) => f.rule === "viewport-zoomed-out" && f.source === "measurement" && f.url?.endsWith("/app.html")), `no viewport-zoomed-out finding: ${JSON.stringify(found)}`);
  same(JSON.parse(seen.findingOut).recorded, found.length, "findings report.js recorded");
  return `${found.length} finding(s): ${seen.measure.rules.join(", ")}`;
});

// 6. Screenshots during a recording.
await check("screenshot: the pointer and ripple are in the page while recording, and in neither page.screenshot() nor browser_take_screenshot", () => {
  const o = seen.overlay;
  expect(o.before.pointer && o.before.pointer !== "none" && o.before.ripples > 0, `nothing to hide: ${JSON.stringify(o.before)}`);
  expect(o.after.pointer && o.after.pointer !== "none", `the pointer was gone by the time browser_take_screenshot ran: ${JSON.stringify(o.after)}`);
  expect(fs.existsSync(path.join(SHOTS, "overlay-mcp-tool.png")), `browser_take_screenshot wrote no file: ${String(seen.mcpShot).slice(0, 200)}`);
  const at = `crop=160:120:${Math.max(0, o.x - 80)}:${Math.max(0, o.y - 60)}`;
  const px = (name) => rgb(path.join(SHOTS, name), at);
  const clean = px("overlay-clean.png");
  const control = changed(px("overlay-control.png"), clean), page = changed(px("overlay-page-screenshot.png"), clean), tool = changed(px("overlay-mcp-tool.png"), clean);
  const note = `pixels around the click that differ from the bare page: raw capture ${control}, page.screenshot() ${page}, browser_take_screenshot ${tool}`;
  expect(control > 50, `the raw capture shows no pointer or ripple, so this proves nothing: ${note}`);
  expect(page < 10 && tool < 10, note);
  return note;
});

// --- build ------------------------------------------------------------------------------------------------------
let built = null;
await check("build: report.js build cuts all 8 recordings with no problems", () => {
  built = JSON.parse(report(["build", "--run", "run"]));
  expect(!built.video_problems, `video_problems: ${JSON.stringify(built.video_problems)}`);
  same(built.clips, 8, "clips in the report");
  return `${built.cut} cut, ${Math.round(built.clip_bytes / 1024)} KB of clips, report ${Math.round(built.bytes / 1024)} KB`;
});
await check("cut: each clip has an .mp4 and a .steps.json with one entry per step recorded during it", () => {
  for (const b of Object.values(CLIPS)) {
    expect(fs.existsSync(b + ".mp4") && fs.existsSync(b + ".steps.json"), `${key(b)} was not cut`);
    const s = json(b + ".steps.json");
    same(s.steps.length, recorded[key(b)], `${key(b)} steps`);
    expect(s.steps.every((x, i) => x.end - x.start >= 1.19 && (i === 0 ? x.start === 0 : Math.abs(x.start - s.steps[i - 1].end) < 0.001)), `${key(b)}: steps are not back to back and at least 1.2s: ${JSON.stringify(s.steps.map((x) => [x.start, x.end]))}`);
    const p = probe(b + ".mp4");
    expect(Math.abs(p.duration - s.duration) < 0.15, `${key(b)}.mp4 is ${p.duration}s, .steps.json says ${s.duration}s`);
    same(s.poster, +Math.max(0, s.duration - 0.08).toFixed(3), `${key(b)} poster (two frames before the end)`);
  }
});
await check("cut: actor, width and ended carry into .steps.json; a stopped recording has no ended", () => {
  same([json(CLIPS.alice + ".steps.json").actor, json(CLIPS.bob + ".steps.json").actor], ["Alice", "Bob"], "actors");
  same(json(CLIPS.narrow + ".steps.json").width, 375, "width");
  same(json(CLIPS.neverStopped + ".steps.json").ended, "next scenario started", "ended on the recording never stopped");
  same(json(CLIPS.dies + ".steps.json").ended, "closed", "ended on the recording closed under");
  for (const b of [CLIPS.signIn, CLIPS.settings, CLIPS.wrong, CLIPS.narrow, CLIPS.alice, CLIPS.bob]) expect(!("ended" in json(b + ".steps.json")), `${key(b)}.steps.json has ended`);
});
await check("first frame: the cut clips of scenarios 2 and 3 open on their own start page too", async () => {
  await ownFirstFrame(CLIPS.settings + ".mp4", "end-of-sign-in.png");
  return ownFirstFrame(CLIPS.wrong + ".mp4", "end-of-save-settings.png");
});

// --- the report, in a browser -------------------------------------------------------------------------------------
const { chromium } = await import("playwright-core");
async function inReport(file, fn) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`file://${path.join(OUT, file)}`);
    // Clips load as their card nears the screen; walk the page so all of them do.
    await page.evaluate(async () => {
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (let y = 0; y < document.body.scrollHeight; y += 500) { scrollTo({ top: y, behavior: "instant" }); await frame(); }
      scrollTo({ top: 0, behavior: "instant" });
    });
    await page.waitForFunction(() => [...document.querySelectorAll("video")].every((v) => v.readyState >= 2 && !v.seeking), null, { timeout: 30_000 }).catch(() => {});
    const videos = await page.evaluate(() => [...document.querySelectorAll("video")].map((v) => ({
      label: v.getAttribute("aria-label"), error: v.error?.message ?? null, ready: v.readyState, w: v.videoWidth, h: v.videoHeight,
      at: v.currentTime, duration: v.duration, poster: CLIPS[v.dataset.clip].poster })));
    await page.screenshot({ path: path.join(SHOTS, file.replace("/report.html", ".png")), fullPage: true });
    return await fn(page, videos, errors);
  } finally {
    await browser.close();
  }
}
const decodes = (videos) => {
  const bad = videos.filter((v) => v.error || v.ready < 2 || !v.w);
  expect(!bad.length, `clips that did not decode: ${JSON.stringify(bad)}`);
  const off = videos.filter((v) => Math.abs(v.at - v.poster) > 0.05 || v.duration - v.poster > 0.13 || v.duration - v.poster < 0.03);
  expect(!off.length, `clips not showing their last frame: ${JSON.stringify(off.map((v) => ({ label: v.label, at: v.at, poster: v.poster, duration: v.duration })))}`);
};
if (built) {
  await inReport("run/report.html", async (page, videos, errors) => {
    const card = (name) => page.locator("article.card").filter({ has: page.locator("h3", { hasText: new RegExp(`^${name}$`) }) });
    await check("report: opens with no page errors", () => expect(!errors.length, errors.join(" || ")));
    await check("report: all 8 clips decode and open on their last frame", () => {
      same(videos.length, 8, "clips on the page");
      decodes(videos);
      same(videos.filter((v) => v.h === HEIGHT).length, 1, "clips 800px tall (the 375px replay)");
    });
    await check("report: each card lists its scenario's steps", async () => {
      for (const [name, steps] of [...Object.entries(SCENARIOS), [TOGETHER, SHARED_STEPS]]) {
        // A card with a replay holds one list per view; the first is the functional run's.
        same(await card(name).locator("ol.steps").first().locator("li[data-i]").count(), steps.length, `steps on "${name}"`);
      }
    });
    await check("report: the two-actor card has Alice | Bob and a clip each", async () => {
      same(await card(TOGETHER).locator(".actors button").allTextContents(), ["Alice", "Bob"], "actor chips");
      same(await card(TOGETHER).locator("figure.clip").evaluateAll((fs) => fs.map((f) => f.dataset.actor)), ["Alice", "Bob"], "clips");
    });
    await check("report: both cut-short recordings are marked", async () => {
      same((await card("Recording never stopped").locator(".cut").allTextContents()).map((t) => t.trim()), ["recording cut short: next scenario started"], "never stopped");
      same((await card("Runner dies").locator(".cut").allTextContents()).map((t) => t.trim()), ["recording cut short: closed"], "runner dies");
      same(await page.locator(".cut").count(), 2, "clips marked cut short");
    });
    await check("report: the Sign in card has a 375 view with its own clip, and the measured finding is listed", async () => {
      same(await card("Sign in").locator('.view[data-view="375"] video').count(), 1, "clips in the 375 view");
      expect((await page.locator("section.findings code").allTextContents()).includes("viewport-zoomed-out"), "no viewport-zoomed-out under Focus findings");
    });
  });
} else {
  for (const n of ["report: opens with no page errors", "report: clips, steps, actors, cut-short marks, 375 view"]) skip(n, "report.js build failed");
}

// ==============================================================================================================
// The Jev path
// ==============================================================================================================
const JEV_CHECKS = ["jev: --video records every scenario with a timeline", "jev: --width 320 records every scenario at 320x800 and measures",
  "jev: report.js build cuts every recording", "jev: the report's clips decode and open on their last frame"];
if (!opts.jev) {
  for (const n of JEV_CHECKS) skip(n, "pass --jev to run jev-run.js");
} else if (!process.env.TYPESAFE_API_KEY) {
  for (const n of JEV_CHECKS) skip(n, "TYPESAFE_API_KEY is not set");
} else {
  const APP = "specs/app.feature";
  const NAMES = ["Successful sign-in", "Wrong password shows an error", "Save settings after signing in",
    "Empty fields are rejected (example 1)", "Empty fields are rejected (example 2)", "Deliberate failure"];
  const base = (name, width) => path.join(OUT, "run-jev", "video", videoName(APP, name, null, width));
  const jev = (extra) => new Promise((resolve) => {
    const p = spawn("bun", [path.join(HERE, "jev-run.js"), APP, "--base-url", BASE, "--values", '{"password":"password"}',
      "--routes", '{"Sign In":"/app.html"}', "--report-run", "run-jev", "--artifacts", "jev-artifacts", "--video", ...extra],
      { cwd: OUT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => p.kill(), 420_000);
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  const ran = (r) => {
    let j;
    try { j = JSON.parse(r.out); } catch { throw new Error(`jev-run.js exited ${r.code} with no result: ${r.err.trim().split("\n").slice(-2).join(" | ")}`); }
    return j;
  };
  report(["init", "--run", "run-jev", APP]);
  await check(JEV_CHECKS[0], async () => {
    const j = ran(await jev(["--report-id", "jev-1", "--report-shots"]));
    for (const n of NAMES) {
      expect(fs.existsSync(base(n) + ".webm") && fs.statSync(base(n) + ".webm").size > 0, `no recording for "${n}"`);
      const t = json(base(n) + ".timeline.json");
      same([t.feature, t.scenario], [APP, n], "timeline feature and scenario");
      expect(t.steps.length > 0 && t.steps.every((s, i) => s.start <= s.end && (i === 0 || s.start >= t.steps[i - 1].start)), `"${n}" timeline is out of order: ${JSON.stringify(t.steps.map((s) => [s.start, s.end]))}`);
      const p = probe(base(n) + ".webm");
      same([p.width, p.height], [VIDEO_SIZE.width, VIDEO_SIZE.height], `"${n}" recording size`);
    }
    return `${NAMES.length} recordings in ${(j.elapsed_ms / 1000).toFixed(0)}s`;
  });
  await check(JEV_CHECKS[1], async () => {
    const j = ran(await jev(["--report-id", "resp-320", "--width", "320"]));
    for (const n of NAMES) {
      expect(fs.existsSync(base(n, 320) + ".webm"), `no 320px recording for "${n}"`);
      same(json(base(n, 320) + ".timeline.json").width, 320, `"${n}" timeline width`);
      const p = probe(base(n, 320) + ".webm");
      same([p.width, p.height], [320, HEIGHT], `"${n}" recording size`);
    }
    const s = JSON.parse(report(["summary", "--run", "run-jev"]));
    expect(s.findings.groups.some((g) => g.rule === "viewport-zoomed-out" && g.widths?.includes(320)), `no viewport-zoomed-out finding at 320: ${JSON.stringify(s.findings.groups.map((g) => g.rule))}`);
    same(s.responsive.length, NAMES.length, "scenarios with a 320 replay");
    return `${NAMES.length} recordings in ${(j.elapsed_ms / 1000).toFixed(0)}s, ${s.findings.total} finding(s)`;
  });
  let jevBuilt = null;
  await check(JEV_CHECKS[2], () => {
    jevBuilt = JSON.parse(report(["build", "--run", "run-jev"]));
    expect(!jevBuilt.video_problems, `video_problems: ${JSON.stringify(jevBuilt.video_problems)}`);
    same(jevBuilt.clips, NAMES.length * 2, "clips in the report");
    for (const n of NAMES) for (const w of [null, 320]) {
      const s = json(base(n, w) + ".steps.json"), t = json(base(n, w) + ".timeline.json");
      same(s.steps.length, t.steps.length, `"${n}"${w ? " at 320" : ""} steps`);
    }
    return `${jevBuilt.cut} cut, report ${Math.round(jevBuilt.bytes / 1024)} KB`;
  });
  if (jevBuilt) {
    await inReport("run-jev/report.html", (page, videos, errors) => check(JEV_CHECKS[3], () => {
      expect(!errors.length, errors.join(" || "));
      same(videos.length, NAMES.length * 2, "clips on the page");
      decodes(videos);
    }));
  } else skip(JEV_CHECKS[3], "report.js build failed");
}

cleanup();
const wide = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`${r.state}  ${r.name.padEnd(wide)}  ${r.note}`);
const n = (s) => results.filter((r) => r.state === s).length;
console.log(`\n${n("PASS")} passed, ${n("FAIL")} failed, ${n("SKIP")} skipped in ${((Date.now() - started) / 1000).toFixed(0)}s · ${OUT}`);
process.exit(n("FAIL") ? 1 : 0);
