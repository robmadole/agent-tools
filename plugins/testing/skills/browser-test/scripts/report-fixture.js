#!/usr/bin/env bun
// A synthetic run that puts the HTML report into as many of its UI states as one page can hold, so a change to
// assets/template.html can be looked at (and checked by report-fixture-check.js) without running a real app.
//
//   bun report-fixture.js --out <dir>
//
// Writes into <dir>:
//   specs/*.feature        the specs the run pretends to have played
//   run/                   the main run: run.db, video/ (raw .webm, cut .mp4, .steps.json)
//   run/report.html        the main report: six features, every verdict, video, screenshots, responsive, findings
//   run-min/report.html    a second, all-green run with one feature: no "Needs attention", no findings
// and prints JSON: the files, the totals, the states covered, and what it could not produce.
//
// Everything is made here: screenshots are PNGs drawn with a 3x5 pixel font, recordings are those same frames
// strung together by ffmpeg with a moving block over them (so the still-cut in video-cut.js has motion to keep).
// The clock is pinned, in this process and in every report.js it spawns, so the same input gives the same report.
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { parseArgs } from "util";
import { openRun, recordStep, recordFindings, parseSpec } from "./report.js";
import { videoName } from "./human.js";
import { checkFfmpeg } from "./video-cut.js";

const { values: opts } = parseArgs({ options: { out: { type: "string" } } });
if (!opts.out) { console.error("usage: bun report-fixture.js --out <dir>"); process.exit(2); }
const OUT = path.resolve(opts.out);
const REPORT = path.join(import.meta.dir, "report.js");
const BASE = Date.UTC(2026, 0, 15, 15, 0, 0);

// Only what this script makes is removed, so pointing --out at the wrong directory can't empty it.
fs.mkdirSync(OUT, { recursive: true });
for (const p of ["run", "run-min", "specs", "src"]) {
  fs.rmSync(path.join(OUT, p), { recursive: true, force: true });
}
fs.mkdirSync(path.join(OUT, "specs"), { recursive: true });
fs.mkdirSync(path.join(OUT, "src", "frames"), { recursive: true });

// --- the clock ----------------------------------------------------------------------------------------------
// report.js stamps records and the report with Date.now(). In this process it is replaced outright; a spawned
// report.js gets the same through --preload.
let clock = BASE;
const realNow = Date.now;
Date.now = () => clock;
const PRELOAD = path.join(OUT, "src", "clock.js");
fs.writeFileSync(PRELOAD, "Date.now = () => Number(process.env.FIXTURE_NOW);\n");
// Relative spec and run paths, from <dir>, so the report shows `specs/checkout.feature` wherever <dir> is.
function cli(args) {
  const p = Bun.spawnSync(["bun", "--preload", PRELOAD, REPORT, ...args],
    { cwd: OUT, env: { ...process.env, FIXTURE_NOW: String(clock), TZ: "UTC" } });
  if (p.exitCode !== 0) throw new Error(`report.js ${args.join(" ")}\n${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

// --- pictures -----------------------------------------------------------------------------------------------
const GLYPHS = {
  0: "111101101101111", 1: "010110010010111", 2: "111001111100111", 3: "111001111001111", 4: "101101111001001",
  5: "111100111001111", 6: "111100111101111", 7: "111001001001001", 8: "111101111101111", 9: "111101111001111",
  A: "111101111101101", B: "110101110101110", C: "111100100100111", D: "110101101101110", E: "111100111100111",
  F: "111100111100100", G: "111100101101111", H: "101101111101101", I: "111010010010111", J: "001001001101111",
  K: "101101110101101", L: "100100100100111", M: "101111111101101", N: "110101101101101", O: "111101101101111",
  P: "111101111100100", Q: "111101101111001", R: "111101110101101", S: "111100111001111", T: "111010010010010",
  U: "101101101101111", V: "101101101101010", W: "101101111111101", X: "101101010101101", Y: "101101010010010",
  Z: "111001010100111", '"': "101101000000000", "-": "000000111000000", "/": "001001010100100",
  ":": "000010000010000", "@": "010101111100011", "+": "000010111010000", ".": "000000000000010", "%": "101001010100101", "(": "010100100100010", ")": "010001001001010",
};
const crcOf = (buf) => Bun.hash.crc32(buf) >>> 0;
const chunk = (type, data) => {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crcOf(body));
  return Buffer.concat([head, body, crc]);
};
class Canvas {
  constructor(w, h, bg) {
    this.w = w; this.h = h;
    this.px = Buffer.alloc(w * h * 3);
    this.rect(0, 0, w, h, bg);
  }
  rect(x, y, w, h, [r, g, b]) {
    x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.round(h);
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) {
        const o = (j * this.w + i) * 3;
        this.px[o] = r; this.px[o + 1] = g; this.px[o + 2] = b;
      }
    }
  }
  text(str, x, y, s, color) {
    for (const ch of String(str).toUpperCase()) {
      const g = GLYPHS[ch];
      if (g) for (let k = 0; k < 15; k++) if (g[k] === "1") this.rect(x + (k % 3) * s, y + Math.floor(k / 3) * s, s, s, color);
      x += 4 * s;
    }
  }
  // Word-wrapped; returns the y under the last line.
  lines(str, x, y, s, color, max) {
    const words = String(str).split(/\s+/);
    let line = "";
    const flush = () => { this.text(line, x, y, s, color); y += 8 * s; line = ""; };
    for (const w of words) {
      if (line && (line + " " + w).length > max) flush();
      line = line ? `${line} ${w}` : w;
    }
    if (line) flush();
    return y;
  }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let j = 0; j < this.h; j++) this.px.copy(raw, j * (this.w * 3 + 1) + 1, j * this.w * 3, (j + 1) * this.w * 3);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0); ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
      chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
  }
}

const STATUS_COLOR = { passed: [22, 163, 74], failed: [220, 38, 38], skipped: [107, 114, 128] };
const INK = [31, 41, 55], SOFT = [107, 114, 128], WHITE = [255, 255, 255];
const frames = new Map();
// One "page" per step: the feature across the top, the scenario, which step this is, and how it went. `label` is
// the width or the actor, top right, so a frame says which view it belongs to.
function frame({ f, scenario, i, n, text, status, w, h, label }) {
  const key = [f.file, scenario, i, status, w, h, label].join("|");
  if (frames.has(key)) return frames.get(key);
  const s = w >= 1000 ? 5 : w >= 700 ? 4 : 3;
  const pad = 6 * s;
  const max = Math.floor((w - 2 * pad) / (4 * s));
  const c = new Canvas(w, h, [244, 245, 247]);
  c.rect(0, 0, w, 15 * s, f.color);
  c.text(f.name || "FEATURE", pad, 5 * s, s, WHITE);
  if (label) c.text(label, w - pad - String(label).length * 4 * s, 5 * s, s, WHITE);
  c.rect(pad, 22 * s, w - 2 * pad, h - 50 * s, WHITE);
  let y = c.lines(scenario, pad * 2, 28 * s, s, SOFT, max - 6);
  c.text(`STEP ${i + 1} OF ${n}`, pad * 2, y + 4 * s, 2 * s, INK);
  y = c.lines(text, pad * 2, y + 22 * s, s, INK, max - 6);
  if (status === "failed") c.rect(pad * 2, y + 4 * s, w - 4 * pad, 3 * s, STATUS_COLOR.failed);
  c.rect(0, h - 15 * s, w, 15 * s, STATUS_COLOR[status]);
  c.text(status, pad, h - 10 * s, s, WHITE);
  const bytes = c.png();
  frames.set(key, bytes);
  return bytes;
}
let frameNo = 0;
const frameFiles = new Map();
function frameFile(bytes) {
  if (!frameFiles.has(bytes)) {
    const file = path.join(OUT, "src", "frames", `${String(frameNo++).padStart(3, "0")}.png`);
    fs.writeFileSync(file, bytes);
    frameFiles.set(bytes, file);
  }
  return frameFiles.get(bytes);
}

// --- specs --------------------------------------------------------------------------------------------------
const SPECS = {
  checkout: { color: [37, 99, 235], text: `Feature: Checkout
  testdata: create customer "Ada" --with-saved-card
  testdata: create product "Blue Mug" --stock 3

  Background:
    Given I am signed in as "ada@example.com"
    And my cart holds "Blue Mug"

  Scenario: Pay with a saved card
    When I open the "Checkout" page
    And I choose the card ending "4242"
    And I click "Pay now"
    Then I should see "Thanks for your order"

  Scenario: Pay with an expired card
    When I open the "Checkout" page
    And I choose the card ending "0002"
    And I click "Pay now"
    Then I should see "Your card has expired"

  Scenario: Apply a coupon
    When I open the "Checkout" page
    And I fill "Coupon" with "SPRING10"
    Then I should see "10% off"

  Scenario: Remove an item
    When I open the "Cart" page
    And I click "Remove"
    Then I should see "Your cart is empty"

  Scenario Outline: Reject a bad quantity
    When I fill "Quantity" with "<qty>"
    Then I should see "<message>"

    Examples:
      | qty | message                     |
      | 0   | Quantity must be at least 1 |
      | 99  | Only 3 left in stock        |
` },
  "gift-cards": { color: [71, 85, 105], text: `Feature:

  Scenario: Buy a gift card
    Given I am on the "Gift cards" page
    When I click "Buy a $25 card"
    Then I should see "Gift card added"
` },
  search: { color: [217, 119, 6], text: `Feature: Search

  Scenario: Search by name
    Given I am on the "Shop" page
    When I fill "Search" with "mug"
    Then I should see "Blue Mug"

  Scenario: Filter results
    Given I am on the "Shop" page
    When I fill "Search" with "mug"
    And I tick "In stock only"
    Then I should see "1 result"
` },
  settings: { color: [13, 148, 136], text: `Feature: Account settings
  testdata: create user "sam@example.com"

  Background:
    Given I am on the "Sign in" page
    And I sign in as "sam@example.com"

  Scenario: Change email
    When I fill "Email" with "sam+new@example.com"
    Then I should see "Check your inbox"

  Scenario: Change password
    When I fill "New password" with "correct horse"
    Then I should see "Password updated"

  Scenario: Delete account
    When I click "Delete my account"
    And I confirm with "DELETE"
    Then I should see "Sorry to see you go"

  Scenario: Update profile photo
    When I upload "avatar.png" as my photo
    Then I should see my new photo
` },
  "shared-cart": { color: [147, 51, 234], text: `Feature: Shared cart stays in sync between shoppers on different devices

  Scenario: Alice adds an item and Bob sees it
    Given Alice and Bob have the cart "Weekend trip" open
    When Alice adds "Tent" to the cart
    Then Bob should see "Tent" in the cart
    And Bob should see "1 item"

  Scenario: Cart total syncs after a refresh
    Given I have the cart "Weekend trip" open
    When I refresh the page
    Then I should see the total "$129.00"

  Scenario: Rename the cart
    Given I have the cart "Weekend trip" open
    When I change the cart name to "Camping"
    Then I should see the heading "Camping"
` },
  wishlist: { color: [219, 39, 119], text: `Feature: Wishlist

  Scenario: Add to wishlist
    Given I am on the "Blue Mug" page
    When I click "Add to wishlist"
    Then I should see "Saved to your wishlist"

  Scenario: Share a wishlist
    Given I am on the "Wishlist" page
    When I click "Share"
    And I fill "Email" with "friend@example.com"
    Then I should see "Invitation sent"
` },
  "sign-in": { color: [71, 85, 105], text: `Feature: Sign in

  Scenario: Valid credentials
    Given I am on the "Sign in" page
    When I sign in as "ada@example.com"
    Then I should see "Dashboard"

  Scenario: Sign out
    Given I am signed in as "ada@example.com"
    When I click "Sign out"
    Then I should see "Signed out"
` },
};
for (const [slug, f] of Object.entries(SPECS)) {
  f.file = `specs/${slug}.feature`;
  fs.writeFileSync(path.join(OUT, f.file), f.text);
  const spec = parseSpec(path.join(OUT, f.file));
  f.name = spec.name;
  f.steps = Object.fromEntries(spec.scenarios.map((s) => [s.name, s.steps.map((x) => x.text)]));
}

// --- recording ----------------------------------------------------------------------------------------------
let RUN, db;
const jobs = []; // recordings to encode
function openFixtureRun(name, specs) {
  RUN = path.join(OUT, name);
  cli(["init", "--run", name, ...specs.map((s) => SPECS[s].file)]);
  db = openRun(RUN);
  fs.mkdirSync(path.join(RUN, "video"), { recursive: true });
}

// Plays one attempt at a scenario: a record per step, the clock moved on `stepMs` before each, stopping at
// `upto` steps or after a failure. Returns what a recording of it needs.
function play(f, scenario, o = {}) {
  const expected = f.steps[scenario];
  if (!expected) throw new Error(`no scenario "${scenario}" in ${f.file}`);
  const runner = o.runner ?? "jev";
  const stepMs = o.stepMs ?? 1300;
  const [w, h] = o.width ? [o.width, 800] : [1280, 720];
  const t0 = clock;
  const steps = [];
  for (let i = 0; i < (o.upto ?? expected.length); i++) {
    clock += stepMs;
    const status = o.fail?.at === i ? "failed" : o.skip?.at === i ? "skipped" : "passed";
    const shot = o.shots && !(o.noShot ?? []).includes(i);
    const text = o.drift?.[i] ?? expected[i];
    recordStep(db, {
      runId: o.runId ?? `${runner}-1`, runner, feature: f.file, scenario, step: text, status,
      reason: status === "failed" ? o.fail.reason : status === "skipped" ? o.skip.reason : null,
      screenshot: shot ? frame({ f, scenario, i, n: expected.length, text, status, w, h, label: o.width && `${o.width}PX` }) : null,
      lane: runner === "jev" ? (i % 3 === 2 ? "model" : "helper") : null, pass: o.pass, width: o.width,
    });
    steps.push({ i, text, status });
    if (status === "failed") break;
  }
  clock += 4000;
  return { f, scenario, steps, t0, stepMs, width: o.width, n: expected.length };
}

// A recording of an attempt. `via: "claude"` leaves a .video.json, so video-cut.js takes the step times from
// the records in run.db; otherwise a Jev-style .timeline.json carries them.
function clip(p, o = {}) {
  const steps = p.steps.slice(0, o.upto ?? p.steps.length);
  const [w, h] = p.width ? [p.width & ~1, 800] : [1280, 720]; // x264 wants even sides; Playwright records 375 as 374
  const label = o.actor ?? (p.width && `${p.width}PX`);
  const base = path.join(RUN, "video", videoName(p.f.file, p.scenario, o.actor, p.width));
  const tail = 300;
  jobs.push({ out: base + ".webm", w, h, stepMs: p.stepMs, tail,
    frames: steps.map((s) => frameFile(frame({ f: p.f, scenario: p.scenario, i: s.i, n: p.n, text: s.text, status: s.status, w, h, label }))) });
  const common = { ...(!o.noFeature && { feature: p.f.file }), scenario: p.scenario,
    ...(o.actor && { actor: o.actor }), ...(p.width && { width: p.width }) };
  if (o.via === "claude") {
    fs.writeFileSync(base + ".video.json", JSON.stringify({ ...common, calledAt: p.t0 - 400, startedAt: p.t0,
      stoppedAt: p.t0 + steps.length * p.stepMs + 200, ended: o.ended ?? "stopped" }, null, 2));
  } else {
    fs.writeFileSync(base + ".timeline.json", JSON.stringify({ ...common, ...(o.ended && { ended: o.ended }),
      steps: steps.map((s, k) => ({ step: s.text, status: s.status, start: k * p.stepMs, end: (k + 1) * p.stepMs - 20 })) }, null, 2));
  }
}

async function encode() {
  checkFfmpeg();
  const one = async (j) => {
    const args = ["-hide_banner", "-loglevel", "error", "-y"];
    j.frames.forEach((file, k) => args.push("-loop", "1", "-framerate", "25",
      "-t", ((j.stepMs + (k === j.frames.length - 1 ? j.tail : 0)) / 1000).toFixed(3), "-i", file));
    args.push("-f", "lavfi", "-i", "color=c=0xF97316:s=20x20:r=25");
    const n = j.frames.length;
    // The block crosses the frame once a step. Without something moving, every step is one long still and the
    // still-cut reduces it to a single held frame.
    const graph = `${j.frames.map((_, k) => `[${k}:v]`).join("")}concat=n=${n}:v=1:a=0[bg];`
      + `[bg][${n}:v]overlay=x='mod(t*${Math.round((j.w - 20) / (j.stepMs / 1000))}\\,${j.w - 20})':y=${j.h - 110}:shortest=1,format=yuv420p[out]`;
    args.push("-filter_complex", graph, "-map", "[out]", "-c:v", "libvpx", "-b:v", "500k", "-threads", "1",
      "-deadline", "realtime", "-cpu-used", "8", j.out);
    const p = Bun.spawn(["ffmpeg", ...args], { stdout: "ignore", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    if (await p.exited !== 0) throw new Error(`ffmpeg failed making ${j.out}: ${err.trim()}`);
  };
  const queue = jobs.splice(0);
  await Promise.all(Array.from({ length: 4 }, async () => { for (let j; (j = queue.shift());) await one(j); }));
}

function build(name) {
  db.close();
  clock = BASE + 3600_000; // the report's own "generated at"
  const out = JSON.parse(cli(["build", "--run", name]));
  const summary = JSON.parse(cli(["summary", "--run", name]));
  return { ...out, totals: summary.totals };
}

// --- the main run -------------------------------------------------------------------------------------------
const { checkout, search, settings, wishlist } = SPECS;
const shared = SPECS["shared-cart"];
openFixtureRun("run", ["checkout", "gift-cards", "search", "settings", "shared-cart", "wishlist"]);

// Checkout. Passed with video and screenshots, then replayed at four widths that went four different ways.
let p = play(checkout, "Pay with a saved card", { shots: true, stepMs: 700 });
clip(p);
p = play(checkout, "Pay with a saved card", { pass: "responsive", width: 320, runId: "resp-320", shots: true,
  fail: { at: 4, reason: '"Pay now" is 96px past the right edge at 320px and can\'t be clicked' } });
clip(p);
p = play(checkout, "Pay with a saved card", { pass: "responsive", width: 375, runId: "resp-375", runner: "claude", shots: true, upto: 4 });
clip(p, { via: "claude" });
play(checkout, "Pay with a saved card", { pass: "responsive", width: 768, runId: "resp-768", shots: true }); // no clip
// No 1280 replay: the functional run is that width.
// Failed, Claude runner, video only. The reason carries what an app can put in an error message.
p = play(checkout, "Pay with an expired card", { runner: "claude", fail: { at: 3,
  reason: 'Expected the card ending "0002" in <select name="card">, found only "4242". </script><b>not bold</b> $& $\' &amp;' } });
clip(p, { via: "claude" });
// Incomplete, screenshots only.
play(checkout, "Apply a coupon", { shots: true, upto: 3 });
// "Remove an item" is never played: an empty card.
// Outline rows: one clean pass with no media at all, one with a skipped step.
play(checkout, "Reject a bad quantity (example 1)", { stepMs: 30 }); // under 100ms: no time in the header
play(checkout, "Reject a bad quantity (example 2)", { skip: { at: 3, reason: "No stock message is shown for this product" } });
// A record under a scenario name the specs don't have.
recordStep(db, { runId: "jev-1", runner: "jev", feature: checkout.file, scenario: "Pay with a stored card",
  step: 'When I open the "Checkout" page', status: "passed" });

// "Buy a gift card" (a feature with no name) is never played either: its feature's worst verdict is not_run.

// Search. Video only, and three replays that all passed, also video only.
p = play(search, "Search by name");
clip(p);
for (const width of [320, 375, 768]) {
  p = play(search, "Search by name", { pass: "responsive", width, runId: `resp-${width}` });
  clip(p);
}
// Screenshots only, with one step that has no frame of its own; and a replay with neither clip nor frames.
play(search, "Filter results", { shots: true, noShot: [2] });
play(search, "Filter results", { pass: "responsive", width: 768, runId: "resp-768" });

// Account settings. One Background step fails in two scenarios.
const bgFail = { at: 1, reason: "The sign-in form answered 500 Internal Server Error" };
play(settings, "Change email", { shots: true, fail: bgFail });
play(settings, "Change password", { shots: true, fail: bgFail });
// The functional run recorded nothing, but the responsive replays ran.
p = play(settings, "Delete account", { pass: "responsive", width: 320, runId: "resp-320" });
clip(p);
play(settings, "Delete account", { pass: "responsive", width: 768, runId: "resp-768", shots: true,
  fail: { at: 3, reason: 'The "DELETE" confirmation field never took focus' } });
// Jev failed it, Claude then passed it, and a focus pass replayed it: three attempts, not inconsistent.
play(settings, "Update profile photo", { fail: { at: 2, reason: "Jev could not find a file input" } });
play(settings, "Update profile photo", { runner: "claude" });
play(settings, "Update profile photo", { runner: "claude", runId: "focus-1", pass: "focus" });

// Shared cart. Two actors, each with a clip; Bob's stops early.
p = play(shared, "Alice adds an item and Bob sees it", { shots: true });
clip(p, { actor: "Alice" });
clip(p, { actor: "Bob", upto: 3, ended: "page closed" });
// Same runner, two attempts, two verdicts: flagged flaky. Its clip has no feature, as an older recording would.
play(shared, "Cart total syncs after a refresh", { runId: "jev-1", fail: { at: 2, reason: 'Saw the total "$0.00"' } });
p = play(shared, "Cart total syncs after a refresh", { runId: "jev-2" });
clip(p, { noFeature: true });
// The runner recorded different words for a step than the spec has.
play(shared, "Rename the cart", { shots: true, drift: { 1: 'When I rename the cart to "Camping"' } });

// Wishlist. Video and screenshots with nothing else on the card; and an incomplete with both.
p = play(wishlist, "Add to wishlist", { shots: true });
clip(p);
p = play(wishlist, "Share a wishlist", { shots: true, upto: 2 });
clip(p);

// Focus findings.
const a11y = { focus: "accessibility", runId: "focus-1" };
const element = new Canvas(340, 212, [255, 255, 255]);
element.rect(20, 20, 300, 60, [229, 231, 235]);
element.rect(40, 110, 56, 56, [220, 38, 38]);
element.text("ICON BUTTON", 110, 128, 4, INK);
const overflow = new Canvas(320, 400, [244, 245, 247]);
overflow.rect(0, 0, 320, 45, checkout.color);
overflow.rect(18, 80, 302, 180, WHITE);
overflow.rect(300, 80, 20, 180, [220, 38, 38]);
overflow.text("ORDER SUMMARY", 30, 96, 3, INK);
recordFindings(db, a11y, [
  ...[[checkout, "Pay with a saved card", 'When I open the "Checkout" page', "/checkout"],
      [checkout, "Apply a coupon", 'When I open the "Checkout" page', "/checkout?coupon=1"],
      [settings, "Update profile photo", 'When I upload "avatar.png" as my photo', "/account/photo"],
      [search, "Search by name", 'Given I am on the "Shop" page', "/shop"],
      [wishlist, "Add to wishlist", 'When I click "Add to wishlist"', "/wishlist"],
      [wishlist, "Share a wishlist", 'When I click "Share"', "/wishlist/share"]].map(([f, scenario, step, url], k) => ({
    feature: f.file, scenario, step, url: `http://localhost:4000${url}`, source: "axe", rule: "button-name",
    impact: "critical", target: "header button.icon-only", summary: "Buttons must have discernible text",
    detail: "Fix any of the following:\n  Element does not have inner text that is visible to screen readers\n  aria-label attribute does not exist or is empty",
    wcag: "wcag2a wcag412", screenshot: k === 0 ? element.png() : null,
  })),
  { feature: checkout.file, scenario: "Apply a coupon", step: 'And I fill "Coupon" with "SPRING10"',
    url: "http://localhost:4000/checkout", source: "axe", rule: "color-contrast", impact: "serious", target: ".price.muted",
    summary: "Elements must meet minimum color contrast ratio thresholds",
    detail: "Element has insufficient color contrast of 2.9 (foreground #9ca3af, background #ffffff, 12px). Expected 4.5:1",
    wcag: "wcag2aa wcag143" },
  // No target: grouped by page, so two visits to one path with different query strings are one finding.
  ...["?step=1", "?step=2"].map((q) => ({ feature: checkout.file, scenario: "Pay with a saved card",
    step: 'And I click "Pay now"', url: `http://localhost:4000/checkout${q}`, rule: "focus-order", impact: "moderate",
    summary: 'Focus jumps from "Pay now" back to the page header after the order is placed' })),
  // The least a finding can carry: no page, no element, no detail.
  { feature: search.file, scenario: "Filter results", step: 'And I tick "In stock only"', source: "axe", rule: "region",
    impact: "minor", summary: "All page content should be contained by landmarks" },
]);
const resp = { focus: "responsive", runId: "resp" };
recordFindings(db, resp, [
  ...[320, 375].map((width) => ({ feature: checkout.file, scenario: "Pay with a saved card", step: 'When I open the "Checkout" page',
    url: "http://localhost:4000/checkout", source: "measurement", rule: "horizontal-overflow", impact: "serious",
    target: "table.order-summary", summary: "The order summary is wider than the viewport",
    detail: `scrollWidth ${width + 92}px in a ${width}px viewport`, width, screenshot: width === 320 ? overflow.png() : null })),
  { feature: settings.file, scenario: "Delete account", step: 'When I click "Delete my account"',
    url: "http://localhost:4000/account", source: "measurement", rule: "tap-target", impact: "critical",
    target: "button.danger", summary: '"Delete my account" is 18px tall; a tap target needs 24px', width: 320 },
  { feature: search.file, scenario: "Filter results", step: 'And I tick "In stock only"', url: "http://localhost:4000/shop",
    rule: "wrapped-control", impact: "moderate", summary: "The filter row wraps under the results count and reads as part of it", width: 768 },
  // Points at a card with no replays: the link still lands on the card.
  { feature: checkout.file, scenario: "Pay with an expired card", step: 'When I open the "Checkout" page',
    url: "http://localhost:4000/checkout", rule: "line-length", impact: "minor", target: "p.terms",
    summary: "The terms paragraph runs to 140 characters a line", width: 1280 },
  // Measured by the functional run at 1280, on a card with replays: the link opens its Functional view.
  { feature: checkout.file, scenario: "Pay with a saved card", step: 'When I open the "Checkout" page',
    url: "http://localhost:4000/checkout", source: "measurement", rule: "content-clipped", impact: "moderate",
    target: "td.sku", summary: "Text cut off with no ellipsis or other way to reach it", width: 1280 },
]);

await encode();
cli(["flag", "--run", "run", "--feature", shared.file, "--scenario", "Cart total syncs after a refresh",
     "--flaky", "true", "--reason", "The first attempt read the total before the sync request came back"]);
const main = build("run");

// --- the minimal run ----------------------------------------------------------------------------------------
clock = BASE;
openFixtureRun("run-min", ["sign-in"]);
play(SPECS["sign-in"], "Valid credentials", { shots: true });
play(SPECS["sign-in"], "Sign out");
const min = build("run-min");

Date.now = realNow;
fs.rmSync(path.join(OUT, "src"), { recursive: true, force: true });

console.log(JSON.stringify({
  report: main.out, report_min: min.out,
  bytes: main.bytes, clips: main.clips ?? 0, clip_bytes: main.clip_bytes ?? 0, frames: main.frames,
  video_problems: main.video_problems ?? [],
  totals: main.totals, totals_min: min.totals,
  states: [
    "header: verdict line with failed, didn't finish and passed counts; meta line with settled-by and a findings link",
    "header (run-min/report.html): only a passed count; title 'all passed'",
    "needs attention: failed scenario with step and reason",
    "needs attention: one Background step failed in 2 scenarios",
    "needs attention: incomplete and not-run scenarios",
    "needs attention: passed, but broke at 320px and 375px (link opens the 320 replay)",
    "needs attention: flaky with reason",
    "needs attention: 1 recorded step matches no scenario",
    "needs attention absent (run-min/report.html)",
    "feature nav: Needs attention + 6 features + Focus findings; worst-verdict icons failed, incomplete, not_run, passed",
    "feature nav with one feature and neither Needs attention nor Focus findings (run-min/report.html)",
    "feature: name, file, pass count red (not all passed) and green (run-min/report.html)",
    "feature: no name, shown by its file name (gift-cards.feature)",
    "feature: folded Test data list, 2 commands and 1 command; features with none",
    "card: passed, failed, incomplete, not_run",
    "card: empty, nothing recorded ('Remove an item', 'Buy a gift card')",
    "card: runner badge jev and claude",
    "card: time in the header; no time when under 100ms ('Reject a bad quantity (example 1)')",
    "card: '2 attempts' and '3 attempts' with the hover list (functional and focus attempts)",
    "card: flaky badge and reason line",
    "card: 'couldn't be finished at 320px, 375px' line",
    "card: incomplete notice 'Recorded N of M steps, then stopped'",
    "steps: Background and Scenario groups; a card with no Background",
    "steps: Scenario Outline rows (example 1, example 2)",
    "steps: drift, 'runner recorded: ...' ('Rename the cart')",
    "steps: skipped step ('Reject a bad quantity (example 2)'); not-recorded steps",
    "steps: failure reason under the failed step, with HTML, </script>, quotes and $& in it",
    "steps: a Background step failed",
    "media: video only ('Pay with an expired card', 'Search by name')",
    "media: screenshots only ('Apply a coupon', 'Rename the cart', 'Filter results')",
    "media: screenshots only with a step that has no frame ('Filter results', step 3)",
    "media: video and screenshots behind tabs ('Add to wishlist', 'Pay with a saved card')",
    "media: neither ('Reject a bad quantity (example 1)', 'Update profile photo')",
    "media: two actors, Alice | Bob, one clip at a time ('Alice adds an item and Bob sees it')",
    "media: 'recording cut short: page closed' on Bob's clip, which also has no time for the last step",
    "media: a clip cut from a .video.json and run.db (Claude runner) and clips cut from a .timeline.json (Jev)",
    "media: a clip with no feature, found by scenario name ('Cart total syncs after a refresh')",
    "responsive: chips Functional · 1280 | 320 | 375 | 768 (no 1280 replay: the functional run is that width)",
    "responsive: per-width verdicts failed (320), incomplete (375), passed (768) on 'Pay with a saved card'",
    "responsive: replay with screenshots and no clip (768 of 'Pay with a saved card' and of 'Delete account')",
    "responsive: a 1280 finding on a card with replays, its link opening the Functional view",
    "responsive: replay with a clip and no screenshots ('Search by name', 320 of 'Delete account')",
    "responsive: replay with neither (768 of 'Filter results'), on a card with one width chip",
    "responsive: 'The functional run recorded nothing' with replays ('Delete account')",
    "responsive: replay note with runner jev and claude; 'Recorded 4 of 6 steps at 375px, then stopped'",
    "findings: accessibility and responsive, each with critical, serious, moderate and minor",
    "findings: sources axe, measurement and judgment",
    "findings: one finding seen in 6 scenarios on 5 pages ('and 2 more')",
    "findings: one finding at 320px and 375px, its links opening those widths",
    "findings: with and without a screenshot, target, page, detail, WCAG tags",
    "findings: a width link into a card that has no replays ('Pay with an expired card')",
    "findings absent (run-min/report.html)",
    "footer: clip, frame and image counts; no clip count in report-min.html",
  ],
  not_produced: [
    "title and verdict line with nothing failed but something unfinished ('N didn't finish'): needs a third run",
    "a run with no scenarios at all",
    "over_recorded (more records than the spec has steps): summary has it, the template draws nothing for it",
    "video_problems (a recording ffmpeg can't cut): build prints them, the template draws nothing for them",
    "inconsistent but not yet flagged, and flagged not flaky: the template draws nothing for either",
    "a clip whose step text disagrees with the spec (paired by position; drawn the same)",
    "dialog 1:1 zoom, keyboard stepping and other interactions: those are report-fixture-check.js's",
  ],
}, null, 2));
