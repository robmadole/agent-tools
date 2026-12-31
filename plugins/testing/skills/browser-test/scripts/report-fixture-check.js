#!/usr/bin/env bun
// Opens the reports report-fixture.js built and checks them in a real browser: every state the fixture is
// there to show is on the page, the interactions do what the template says they do, and nothing throws.
// Saves a screenshot of each state for a person to look over.
//
//   bun report-fixture.js --out <dir> && bun report-fixture-check.js --dir <dir>
//
// Reads <dir>/run/report.html and <dir>/run-min/report.html, writes <dir>/shots/*.png, prints one line per check and
// exits 1 if any failed. Needs Google Chrome (the clips are H.264, which Playwright's own Chromium can't play).
import fs from "fs";
import path from "path";
import { parseArgs } from "util";
import { chromium } from "playwright";

const { values: opts } = parseArgs({ options: { dir: { type: "string" } } });
if (!opts.dir) { console.error("usage: bun report-fixture-check.js --dir <dir>"); process.exit(2); }
const DIR = path.resolve(opts.dir);
const SHOTS = path.join(DIR, "shots");
fs.rmSync(SHOTS, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });
for (const f of ["run/report.html", "run-min/report.html"]) {
  if (!fs.existsSync(path.join(DIR, f))) { console.error(`No ${f} in ${DIR}. Run report-fixture.js --out ${DIR} first.`); process.exit(2); }
}

const results = [];
async function check(name, fn) {
  try {
    results.push({ name, ok: true, note: (await fn()) ?? "" });
  } catch (e) {
    results.push({ name, ok: false, note: String(e.message).split("\n").slice(0, 3).join(" | ") });
  }
}
// A measurement worth a person's eye that the template makes no promise about: reported, never a failure.
async function note(name, fn) {
  try { results.push({ name, ok: null, note: await fn() }); } catch (e) { results.push({ name, ok: false, note: String(e.message).split("\n")[0] }); }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const same = (a, b, what) => expect(a === b, `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
// The sidebar sits beside the report, never over it, so an element's shot needs nothing moved out of the way.
async function shot(target, name, o = {}) {
  await target.screenshot({ path: path.join(SHOTS, `${name}.png`), ...o });
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
async function open(file, viewport = { width: 1280, height: 900 }) {
  const page = await browser.newPage({ viewport });
  // The report scrolls smoothly; the check jumps, so a scroll has landed by the time the next line looks.
  await page.addInitScript(() => addEventListener("DOMContentLoaded", () => { document.documentElement.style.scrollBehavior = "auto"; }));
  page.on("pageerror", (e) => errors.push(`${file}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${file}: console: ${m.text()}`); });
  await page.goto(`file://${path.join(DIR, file)}`);
  return page;
}

const page = await open("run/report.html");
const card = (name) => page.locator("article.card").filter({ has: page.locator("h3", { hasText: new RegExp(`^${name.replace(/[()]/g, "\\$&")}$`) }) });
const view = (c) => c.locator(".stack > .view:not([hidden])"); // the run a card with replays is showing
const count = (sel) => page.locator(sel).count();
const has = async (sel, what = sel) => expect(await count(sel) > 0, `nothing matches ${what}`);
const height = (loc) => loc.evaluate((e) => e.getBoundingClientRect().height);
const text = (loc) => loc.evaluate((e) => e.textContent.replace(/\s+/g, " ").trim());
const now = (scope, i) => scope.locator(`ol.steps li.now[data-i="${i}"]`).waitFor({ timeout: 5000 });
const totals = await page.evaluate(() => DATA.totals);

// Clips load as their card nears the screen. Walk the page once so every one of them is in, then wait for each
// to land on the frame it opens on, so the screenshots show a frame and not a black box.
async function loadClips(p) {
  await p.evaluate(async () => {
    // Two frames per stop, not a fixed delay: the observer only sees a card that is in range when a frame is drawn,
    // and a fast walk under load can skip past one between frames.
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo(0, y); await frame(); }
    scrollTo(0, 0);
  });
  await p.waitForFunction(() => [...document.querySelectorAll("video")].every((v) => v.readyState >= 2 && !v.seeking), null, { timeout: 20000 })
    .catch(async () => {
      const stuck = await p.evaluate(() => [...document.querySelectorAll("video")].filter((v) => v.readyState < 2 || v.seeking)
        .map((v) => `${v.getAttribute("aria-label")} (src ${Boolean(v.src)}, readyState ${v.readyState}, seeking ${v.seeking}, error ${v.error?.message ?? "none"})`));
      throw new Error(`clips not ready after 20s: ${stuck.join("; ")}`);
    });
}

// --- nothing broke on load --------------------------------------------------------------------------------
await check("clips: every clip loads and decodes", async () => {
  await loadClips(page);
  const v = await page.evaluate(() => [...document.querySelectorAll("video")].map((x) => ({ err: x.error?.message ?? null, w: x.videoWidth, d: x.duration })));
  same(v.length, 14, "clips on the page");
  expect(v.every((x) => !x.err && x.w > 0 && x.d > 0), `a clip failed to load: ${JSON.stringify(v.filter((x) => x.err || !x.w))}`);
  return `${v.length} clips`;
});
await check("clips: each opens on its poster time, not on 0", async () => {
  const off = await page.evaluate(() => [...document.querySelectorAll("video")]
    .filter((v) => Math.abs(v.currentTime - CLIPS[v.dataset.clip].poster) > 0.05).map((v) => `${v.getAttribute("aria-label")}: ${v.currentTime}`));
  expect(!off.length, `not on the poster: ${off.join("; ")}`);
});

// --- screenshots of the page as it opens ---------------------------------------------------------------------
await page.evaluate(() => scrollTo(0, 0));
await shot(page, "00-top");
await shot(page, "01-full-page", { fullPage: true });
for (const [k, name] of (await page.locator("article.card h3").allTextContents()).entries()) {
  await shot(card(name), `card-${String(k + 1).padStart(2, "0")}-${slug(name)}`);
}
await shot(page.locator("section.attention"), "10-needs-attention");
await shot(page.locator("section.findings"), "11-focus-findings");
await page.evaluate(() => scrollTo(0, 0));

// --- header and Needs attention ----------------------------------------------------------------------------
// The header tally: one segment each for failed and passed, plus didn't finish only when there is some. The words
// are for screen readers (in .sr); a count of zero greys its segment out.
const tallyOf = (p) => p.locator("#verdict > span").evaluateAll((els) => els.map((e) => e.title));
await check("sidebar: the run bar has a segment per verdict, its count inside, the word in a tooltip", async () => {
  same((await tallyOf(page)).join(" / "), `${totals.passed} passed / ${totals.failed} failed / ${totals.incomplete + totals.not_run} didn't finish`, "tally");
  same((await page.locator("#verdict > span").evaluateAll((els) => els.map((e) => e.firstChild.textContent))).join(" "),
    `${totals.passed} ${totals.failed} ${totals.incomplete + totals.not_run}`, "visible counts");
  same(await page.title(), `Browser test — ${totals.failed} failed`, "title");
});
await check("header: no meta line under the heading", async () => {
  expect(!(await page.locator("#meta").count()), "the meta line is back");
});
await check("needs attention: a row of each kind", async () => {
  const rows = await page.locator("section.attention > ul > li").evaluateAll((lis) => lis.map((li) => ({
    icon: li.querySelector("use").getAttribute("href"), link: li.firstElementChild.tagName === "A",
    width: li.firstElementChild.dataset.width ?? null, text: li.textContent.replace(/\s+/g, " ").trim() })));
  const kinds = {
    failed: (r) => r.icon === "#i-circle-xmark" && r.link && r.text.includes("Pay with an expired card"),
    "background cluster": (r) => r.link && r.text.includes("One Background step failed in 2 scenarios") && r.text.includes("Change email") && r.text.includes("Change password"),
    incomplete: (r) => r.icon === "#i-circle-exclamation" && r.text.includes("The runner stopped after 3 of 5 steps"),
    "not run": (r) => r.icon === "#i-circle-exclamation" && r.text.includes("The runner stopped after 0 of"),
    "broke at a width": (r) => r.icon === "#i-mobile-screen" && r.width === "320" && r.text.includes("couldn't be finished at 320px, 375px"),
    flaky: (r) => r.text.includes("Flaky: The first attempt read the total"),
    orphans: (r) => !r.link && r.text.includes("1 recorded step match no scenario"),
  };
  for (const [k, test] of Object.entries(kinds)) expect(rows.some(test), `no "${k}" row`);
  return `${rows.length} rows`;
});
await check("escaping: a failure reason with HTML in it is text, in the row and under the step", async () => {
  const reason = '</script><b>not bold</b> $& $\' &amp;';
  for (const sel of ["section.attention", "ol.steps .why"]) {
    expect((await page.locator(sel).allTextContents()).some((t) => t.includes(reason)), `${sel} lacks the reason verbatim`);
  }
  same(await count("section.attention b, ol.steps .why b"), 0, "<b> elements made from the reason");
});

// --- nav and features ------------------------------------------------------------------------------------------
await check("sidebar: the run bar, then a group per feature and one for Focus findings; no score, no footer", async () => {
  // Every count fits inside its segment, however small its share.
  const cramped = await page.locator("#verdict > span").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.title));
  same(cramped.join(", "), "", "segments too narrow for their count");
  same(await count("#score, footer"), 0, "score or footer");
  const heads = await page.locator("nav.fnav .ghead").evaluateAll((hs) => hs.map((h) => [...h.children].map((c) => c.textContent.trim()).join(" ")));
  same(heads.join(" | "), "Checkout 2 / 6 | gift-cards.feature 0 / 1 | Search 2 / 2 | Account settings 1 / 4 | Shared cart stays in sync between shoppers on different devices 3 / 3 | Wishlist 1 / 2 | Focus findings 9", "group heads");
  // A long feature name wraps beside its count; the count stays on one line, even at the narrowest sidebar.
  for (const w of [null, "240px"]) {
    if (w) await page.evaluate((w) => document.documentElement.style.setProperty("--side-w", w), w);
    const wrapped = await page.locator("nav.fnav .ghead").evaluateAll((hs) => hs
      .filter((h) => h.querySelector(".n").getBoundingClientRect().height > parseFloat(getComputedStyle(h.querySelector(".n")).lineHeight) + 1)
      .map((h) => h.querySelector(".label").textContent));
    same(wrapped.join(", "), "", `group counts wrapped${w ? ` at --side-w ${w}` : ""}`);
    expect(await page.locator("nav.fnav .ghead .label").evaluateAll((ls) => ls.some((l) => l.getClientRects().length && l.getBoundingClientRect().height > 20)),
      "no group name is long enough to wrap, so the count's line is untested");
  }
  await page.evaluate(() => document.documentElement.style.removeProperty("--side-w"));
  same(await count("nav.fnav a.sc"), await count("article.card") + 2, "a link per scenario and per focus");
  expect(await page.locator("nav.fnav").isVisible(), "the scenario list is hidden");
  expect(await page.locator("#side-wrap").evaluate((e) => getComputedStyle(e).position === "sticky"), "the sidebar is not sticky");
});
await check("sidebar: marks the scenario being read, and keeps it in sight", async () => {
  await page.evaluate(() => scrollTo(0, 0));
  const n = await count("nav.fnav a.sc");
  for (const i of [0, 5, 12, n - 3, n - 1]) {
    await page.locator("nav.fnav a.sc").nth(i).click();
    await page.waitForFunction((k) => document.querySelectorAll("nav.fnav a.sc")[k].getAttribute("aria-current") === "true", i, { timeout: 3000 })
      .catch(() => { throw new Error(`after clicking scenario link ${i + 1}, it is not aria-current`); });
    same(await count('nav.fnav a.sc[aria-current="true"]'), 1, "links marked current");
    const inSight = await page.evaluate((k) => {
      const a = document.querySelectorAll("nav.fnav a.sc")[k].getBoundingClientRect(), s = document.getElementById("side").getBoundingClientRect();
      return a.top >= s.top && a.bottom <= s.bottom;
    }, i);
    expect(inSight, `current link ${i + 1} is scrolled out of the sidebar`);
    if (i === 12) await shot(page, "12-sidebar-current");
  }
  await page.evaluate(() => scrollTo(0, 0));
});
await check("feature: name or file name, file, pass count, folded test data", async () => {
  const heads = await page.locator("section.feature .fhead").evaluateAll((hs) => hs.map((h) => h.textContent.replace(/\s+/g, " ").trim()));
  same(heads.join(" | "), "Checkout specs/checkout.feature 2 of 6 passed | gift-cards.feature specs/gift-cards.feature 0 of 1 passed | Search specs/search.feature 2 of 2 passed | "
    + "Account settings specs/settings.feature 1 of 4 passed | Shared cart stays in sync between shoppers on different devices specs/shared-cart.feature 3 of 3 passed | Wishlist specs/wishlist.feature 1 of 2 passed", "feature heads");
  same(await count("details.testdata"), 2, "features with test data");
  const d = page.locator("#f-0 details.testdata");
  expect(!(await d.locator("li").first().isVisible()), "test data is open before it is clicked");
  await d.locator("summary").click();
  same(await d.locator("li").count(), 2, "test data commands");
  expect(await d.locator("li").first().isVisible(), "test data did not open");
  await shot(page.locator("#f-0 .fhead + details"), "13-test-data-open");
  await d.locator("summary").click();
});

// --- cards -----------------------------------------------------------------------------------------------------
await check("cards: every verdict, and the empty card", async () => {
  for (const v of ["passed", "failed", "incomplete", "not_run"]) await has(`article.card.${v}`);
  same(await count("article.card"), 18, "cards");
  same(await count("article.card.empty"), 2, "empty cards");
  same(await text(card("Remove an item").locator(".stopped")), "runner stopped before step 1 of 5", "empty card line");
  same(await card("Remove an item").locator(".watch, video, img").count(), 0, "media on an empty card");
});
await check("cards: runner badge, time, attempts hover", async () => {
  same(await text(card("Pay with a saved card").locator(".badge.runner.jev")), "jev", "jev badge");
  same(await text(card("Pay with an expired card").locator(".badge.runner.claude")), "claude", "claude badge");
  same(await text(card("Pay with a saved card").locator(".chead .run")), "3s", "time, in whole seconds");
  same(await text(card("Pay with an expired card").locator(".badge.verdict")), "failed", "verdict badge");
  same(await card("Reject a bad quantity (example 1)").locator(".chead .run").count(), 0, "time on a run under 100ms");
  const abbr = card("Update profile photo").locator(".chead abbr");
  same(await text(abbr), "3 attempts", "attempts");
  same(await abbr.getAttribute("title"), "functional jev-1: failed\nfunctional claude-1: passed\nfocus focus-1: passed", "attempts hover");
  same(await text(card("Cart total syncs after a refresh").locator(".chead abbr")), "2 attempts", "attempts on the flaky card");
});
await check("cards: flaky badge and reason; broke-at-width line; incomplete notice", async () => {
  const f = card("Cart total syncs after a refresh");
  same(await text(f.locator(".badge.flaky")), "flaky", "flaky badge");
  same(await text(f.locator(".flaky-why")), "The first attempt read the total before the sync request came back", "flaky reason");
  same(await text(card("Pay with a saved card").locator(".resp-why")), "couldn't be finished at 320px, 375px in the responsive replay", "broke-at line");
  same(await text(card("Apply a coupon").locator(".failure.warn b")), "The runner stopped after 3 of 5 steps.", "incomplete notice");
  same(await text(card("Reject a bad quantity (example 2)").locator(".failure.warn b")), "The runner skipped 1 step.", "skipped notice");
});
await check("steps: Background group, Outline rows, drift, skipped, not recorded, reason under the failed step", async () => {
  same((await card("Apply a coupon").locator("li.group").allTextContents()).join(","), "Background,Scenario", "groups");
  same(await card("Rename the cart").locator("li.group").count(), 0, "groups on a card with no Background");
  await has('article.card h3:text-is("Reject a bad quantity (example 2)")', "the Outline's second row");
  same(await text(card("Rename the cart").locator(".drift")), 'runner recorded: When I rename the cart to "Camping"', "drift");
  same(await card("Reject a bad quantity (example 2)").locator("li.skipped").count(), 1, "skipped steps");
  same(await card("Apply a coupon").locator("li.not_recorded").count(), 2, "not-recorded steps");
  const bad = card("Pay with an expired card").locator("li.failed");
  same(await bad.getAttribute("data-i"), "3", "failed step");
  expect((await text(bad.locator(".why"))).startsWith('Expected the card ending "0002" in <select name="card">'), "no reason under the failed step");
  same(await text(card("Change email").locator("li.failed .kw")), "And", "the failed Background step");
  same(await card("Apply a coupon").locator("ol.steps q").first().textContent(), "ada@example.com", "quoted value in bold");
});

// --- media -----------------------------------------------------------------------------------------------------
await check("media: video only, screenshots only, both, neither", async () => {
  const kinds = async (name) => {
    const c = card(name);
    return [await c.locator("video").count(), await c.locator("figure.shot").count(), await c.locator(".tabs").count(), await c.locator(".watch.bare").count()].join("");
  };
  same(await kinds("Pay with an expired card"), "1000", "video only [videos, shots, tabs, bare]");
  same(await kinds("Apply a coupon"), "0100", "screenshots only");
  same(await kinds("Add to wishlist"), "1110", "both");
  same(await kinds("Reject a bad quantity (example 1)"), "0001", "neither");
  same(await kinds("Update profile photo"), "0001", "neither, three attempts");
});
await check("media: screenshots-only card opens on the failed step, else the last frame", async () => {
  same(await card("Change email").locator("li.now").getAttribute("data-i"), "1", "step shown on a failed card");
  same(await card("Apply a coupon").locator("li.now").getAttribute("data-i"), "2", "step shown on an incomplete card");
  same(await card("Apply a coupon").locator("figure.shot img").getAttribute("alt"), 'When I open the "Checkout" page', "frame shown");
});
await check("media: a step with no frame and no clip can't be picked", async () => {
  const c = card("Filter results");
  expect(await view(c).first().locator('li[data-i="2"] .go').isDisabled(), "step 3 of Filter results is clickable");
  expect(await view(c).first().locator('li[data-i="1"] .go').isEnabled(), "step 2 of Filter results is disabled");
});

await check("tabs: Video | Screenshots keep the step and the card's height", async () => {
  const c = card("Add to wishlist");
  await c.scrollIntoViewIfNeeded();
  const h = [await height(c)];
  await c.locator('li[data-i="1"] .go').click();
  await now(c, 1);
  await c.locator('[role=tab][data-tab="shots"]').click();
  same(await c.locator('[role=tab][data-tab="shots"]').getAttribute("aria-selected"), "true", "Screenshots tab selected");
  expect(await c.locator("figure.shot").isVisible() && !(await c.locator(".clips").isVisible()), "Screenshots tab does not show the frame alone");
  await now(c, 1);
  same(await c.locator("figure.shot img").getAttribute("alt"), 'When I click "Add to wishlist"', "frame after switching tabs");
  h.push(await height(c));
  await shot(c, "20-tabs-screenshots");
  await c.locator('li[data-i="2"] .go').click();
  same(await c.locator("figure.shot img").getAttribute("alt"), 'Then I should see "Saved to your wishlist"', "frame after picking step 3");
  await c.locator('[role=tab][data-tab="video"]').click();
  expect(await c.locator(".clips").isVisible() && !(await c.locator("figure.shot").isVisible()), "Video tab does not show the clip alone");
  await now(c, 2);
  h.push(await height(c));
  expect(h.every((x) => Math.abs(x - h[0]) < 0.5), `card height changed across tabs: ${h.join(", ")}`);
  await c.locator('[role=tab][data-tab="video"]').focus();
  await page.keyboard.press("ArrowRight");
  same(await c.locator('[role=tab][data-tab="shots"]').getAttribute("aria-selected"), "true", "Screenshots after ArrowRight");
  await page.keyboard.press("ArrowLeft");
  return `height ${h[0]}px`;
});
await check("video: a step's play mark plays from that step and the highlight follows", async () => {
  const c = card("Add to wishlist");
  await c.locator('[role=tab][data-tab="shots"]').click();
  await c.locator('li[data-i="0"] .mark').click();
  same(await c.locator('[role=tab][data-tab="video"]').getAttribute("aria-selected"), "true", "Video tab after pressing play under Screenshots");
  await now(c, 0);
  await now(c, 1); // it moved on by itself
  const state = await c.locator("video").evaluate((v) => ({ paused: v.paused, t: v.currentTime }));
  expect(state.t > 1, `clip is at ${state.t}s after reaching step 2`);
  await c.locator("video").evaluate((v) => v.pause());
});
await check("video: controls only while the pointer is on the clip", async () => {
  const v = card("Add to wishlist").locator("video");
  await page.mouse.move(0, 0);
  same(await v.evaluate((x) => x.controls), false, "controls with the pointer away");
  await v.hover();
  same(await v.evaluate((x) => x.controls), true, "controls under the pointer");
  await page.mouse.move(0, 0);
});

await check("actors: Alice | Bob, one clip at a time, cut-short caption, chips hidden under Screenshots", async () => {
  const c = card("Alice adds an item and Bob sees it");
  await c.scrollIntoViewIfNeeded();
  same((await c.locator(".actors button").allTextContents()).join("|"), "Alice|Bob", "actor chips");
  same((await c.locator("figcaption").allTextContents()).map((t) => t.trim()).join("|"), "Alice|Bob · recording cut short: page closed", "captions");
  same(await c.locator("figure.clip:visible").getAttribute("data-actor"), "Alice", "the clip shown at first");
  same(await c.locator('.actors button[data-actor="Alice"]').getAttribute("aria-pressed"), "true", "Alice pressed");
  await shot(c, "21-actors-alice");
  await c.locator('li[data-i="2"] .go').click();
  await c.locator('.actors button[data-actor="Bob"]').click();
  same(await c.locator("figure.clip:visible").count(), 1, "clips under Bob");
  same(await c.locator("figure.clip:visible").getAttribute("data-actor"), "Bob", "the clip shown");
  same(await c.locator("li.now").getAttribute("data-i"), "2", "the step kept when switching actor");
  await c.locator('[role=tab][data-tab="shots"]').click();
  expect(!(await c.locator(".actors").isVisible()), "actor chips still showing under Screenshots");
  await c.locator('[role=tab][data-tab="video"]').click();
  expect(await c.locator(".actors").isVisible(), "actor chips did not come back under Video");
  // Bob's clip ends a step early; picking the last step moves to Alice's clip, which has it.
  await c.locator('li[data-i="3"] .go').click();
  same(await c.locator("figure.clip:visible").getAttribute("data-actor"), "Alice", "the clip shown for a step only Alice has");
  // Bob's clip ends a step early; the last step still plays, from Alice's.
  expect(await c.locator('li[data-i="3"] .mark').isEnabled(), "the last step can't be played");
});
await check("actors: the card keeps its height whichever actor is shown", async () => {
  const c = card("Alice adds an item and Bob sees it");
  await c.locator('.actors button[data-actor="Alice"]').click();
  const alice = await height(c);
  await c.locator('.actors button[data-actor="Bob"]').click();
  const bob = await height(c);
  expect(Math.abs(alice - bob) < 0.5, `Alice ${alice}px, Bob ${bob}px`);
  await c.locator('.actors button[data-actor="Alice"]').click();
  return `${Math.round(alice)}px`;
});

// --- responsive ----------------------------------------------------------------------------------------------
const paid = card("Pay with a saved card");
const chip = (c, key) => view(c).locator(`.widths button[data-view="${key}"]`).click();
await check("responsive: chips, per-width verdict icons, no replay note", async () => {
  await paid.scrollIntoViewIfNeeded();
  const chips = await view(paid).locator(".widths button").evaluateAll((bs) => bs.map((b) => b.textContent.trim() + (b.querySelector("use") ? `(${b.querySelector("use").getAttribute("href").slice(3)})` : "")));
  same(chips.join(" "), "Functional · 1280 320(circle-xmark) 375(circle-exclamation) 768", "chips");
  same(await paid.locator(".stack > .view").count(), 4, "views");
  same(await paid.locator(".replay-note").count(), 0, "replay notes");
  same(await text(paid.locator(".why-width")), "Recorded 4 of 6 steps at 375px, then stopped.", "375 stopped line");
  same(await paid.locator('.view[data-view="320"] .watch').getAttribute("style"), "--ar: 320 / 800", "320 frame proportions");
});
await check("responsive: a chip shows that run, pressed and focused; the card's height never changes", async () => {
  const h = {};
  for (const key of ["f", "320", "375", "768", "f"]) {
    await chip(paid, key);
    same(await view(paid).getAttribute("data-view"), key, "view showing");
    same(await view(paid).locator('.widths button[aria-pressed="true"]').getAttribute("data-view"), key, "chip pressed");
    same(await page.evaluate(() => document.activeElement?.dataset.view ?? null), key, "chip focused");
    h[key] = await height(paid);
    if (key !== "f") await shot(paid, `22-width-${key}`);
  }
  const hs = Object.values(h);
  expect(hs.every((x) => Math.abs(x - hs[0]) < 0.5), `card height changed across chips: ${JSON.stringify(h)}`);
  return `height ${hs[0]}px`;
});
await check("responsive: media per width (clip+frames, frames only, clip only, neither)", async () => {
  const media = async (c, key) => [await c.locator(`.view[data-view="${key}"] video`).count(), await c.locator(`.view[data-view="${key}"] figure.shot`).count()].join("");
  same(await media(paid, "320"), "11", "Pay with a saved card at 320 [videos, shots]");
  same(await media(paid, "768"), "01", "Pay with a saved card at 768");
  same(await media(card("Search by name"), "375"), "10", "Search by name at 375");
  same(await media(card("Filter results"), "768"), "00", "Filter results at 768");
  same(await card("Filter results").locator('.view[data-view="768"] .watch.bare.sized').count(), 1, "bare replay");
});
await check("responsive: Video | Screenshots stay on every run of a card that has both, the missing one disabled", async () => {
  await chip(paid, "f");
  await view(paid).locator('[role=tab][data-tab="video"]').click();
  await chip(paid, "768");
  const tabs = view(paid).locator(".tabs");
  expect(await tabs.isVisible(), "tabs vanished at 768");
  expect(await tabs.locator('[data-tab="video"]').isDisabled(), "Video is not disabled at 768, which has no clip");
  same(await tabs.locator('[data-tab="shots"]').getAttribute("aria-selected"), "true", "Screenshots selected at 768");
  expect(await view(paid).locator("figure.shot").isVisible(), "the frame isn't showing at 768");
  await shot(paid, "25-tabs-kept-768");
  await chip(paid, "f");
  same(await card("Filter results").locator('.view[data-view="768"] .tabs').count(), 0, "tabs on a run with neither");
});
await check("responsive: a width with no media keeps its chip row", async () => {
  const c = card("Filter results");
  await chip(c, "768");
  expect(await c.locator('.view[data-view="768"] .views.widths').isVisible(), "chips vanished at 768");
  await chip(c, "f");
  expect(await c.locator('.view[data-view="f"] .views.widths').isVisible(), "chips missing back on Functional");
});
await check("responsive: switching width keeps the step", async () => {
  await chip(paid, "f");
  await view(paid).locator('li[data-i="3"] .go').click();
  await now(view(paid), 3);
  await chip(paid, "320");
  await now(view(paid), 3);
  await chip(paid, "768"); // frames only
  await now(view(paid), 3);
  same(await view(paid).locator("figure.shot img").getAttribute("alt"), 'And I choose the card ending "4242"', "frame at 768");
});
await check("responsive: switching width from the last step goes to the first", async () => {
  await chip(paid, "f");
  await view(paid).locator('li[data-i="5"] .go').click();
  await now(view(paid), 5);
  await chip(paid, "768");
  await now(view(paid), 0);
  // At 320 the run failed on step 5, so step 5 is its last.
  await chip(paid, "320");
  await view(paid).locator('li[data-i="4"] .go').click();
  await now(view(paid), 4);
  await chip(paid, "f");
  await now(view(paid), 0);
});
await check("responsive: switching width keeps the Screenshots tab", async () => {
  await chip(paid, "f");
  await view(paid).locator('[role=tab][data-tab="shots"]').click();
  await view(paid).locator('li[data-i="2"] .go').click();
  await chip(paid, "320");
  same(await view(paid).locator('[role=tab][data-tab="shots"]').getAttribute("aria-selected"), "true", "Screenshots tab at 320");
  await now(view(paid), 2);
  same(await view(paid).locator("figure.shot img").getAttribute("alt"), 'When I open the "Checkout" page', "frame at 320");
  await view(paid).locator('[role=tab][data-tab="video"]').click();
  await chip(paid, "f");
  await view(paid).locator('[role=tab][data-tab="video"]').click();
});
await check("responsive: functional run recorded nothing, replays still show", async () => {
  const c = card("Delete account");
  await c.scrollIntoViewIfNeeded();
  expect(await c.evaluate((e) => e.classList.contains("not_run") && e.classList.contains("has-views")), "card is not a not_run card with views");
  same(await text(view(c).locator(".stopped-view")), "The functional run recorded nothing for this scenario.", "functional view");
  const h = [await height(c)];
  await chip(c, "320");
  same(await view(c).locator("video").count(), 1, "clip at 320");
  h.push(await height(c));
  await shot(c, "23-delete-account-320");
  await chip(c, "768");
  expect((await text(view(c).locator("li.failed .why"))).includes("never took focus"), "no failure reason at 768");
  h.push(await height(c));
  await shot(c, "23-delete-account-768");
  await chip(c, "f");
  expect(h.every((x) => Math.abs(x - h[0]) < 0.5), `card height changed across chips: ${h.join(", ")}`);
});

// --- findings --------------------------------------------------------------------------------------------------
await check("findings: both foci, every impact, counts, sources", async () => {
  same((await page.locator("section.findings .focus h3").evaluateAll((hs) => hs.map((h) => h.textContent.replace(/\s+/g, " ").trim()))).join(" | "),
    "accessibility1 critical · 1 serious · 1 moderate · 1 minor | responsive1 critical · 1 serious · 2 moderate · 1 minor", "focus headings");
  same(await count("section.findings .finding"), 9, "findings");
  for (const f of ["accessibility", "responsive"]) {
    const order = await page.locator(`.focus:has(h3:text("${f}")) .badge.impact`).allTextContents();
    same(order.join(","), f === "responsive" ? "critical,serious,moderate,moderate,minor" : "critical,serious,moderate,minor", `${f} order`);
  }
  same([...new Set(await page.locator(".badge.source").allTextContents())].sort().join(","), "axe,judgment,measurement", "sources");
  expect((await text(page.locator("section.findings > p"))).startsWith("9 distinct findings from 16 checks"), "findings intro");
});
await check("findings: where line (pages and N more, target, widths, WCAG), detail, screenshot", async () => {
  const f = (rule) => page.locator(".finding").filter({ has: page.locator(`code:text-is("${rule}")`) });
  same(await text(f("button-name").locator(".where")), "on /checkout, /account/photo, /shop and 2 more · at header button.icon-only · wcag2a wcag412", "button-name where");
  same(await f("button-name").locator("ul li").count(), 6, "button-name occurrences");
  same(await f("button-name").locator("img").count(), 1, "button-name screenshot");
  same(await text(f("horizontal-overflow").locator(".where")), "on /checkout · at table.order-summary · at 320px, 375px", "overflow where");
  same(await f("focus-order").locator("ul li").count(), 2, "focus-order occurrences (one path, two query strings)");
  same(await f("region").locator(".where, .detail, img").count(), 0, "where/detail/img on the bare finding");
  expect((await f("button-name").locator(".detail").textContent()).includes("\n  aria-label"), "detail lost its line breaks");
});
await check("findings: a link with a width opens the card on that width", async () => {
  const overflow = page.locator(".finding").filter({ has: page.locator('code:text-is("horizontal-overflow")') });
  await overflow.locator('a[data-width="375"]').click();
  same(await view(paid).getAttribute("data-view"), "375", "view after the 375px finding link");
  same(await page.evaluate(() => location.hash), `#${await paid.getAttribute("id")}`, "hash");
  expect(await paid.evaluate((e) => e.matches(":target")), "card is not :target");
  await shot(paid, "24-finding-link-375");
  await overflow.locator('a[data-width="320"]').click();
  same(await view(paid).getAttribute("data-view"), "320", "view after the 320px finding link");
  // A 1280 finding on a card with replays opens its Functional view: there is no 1280 replay.
  await page.locator('section.findings a[data-width="1280"]', { hasText: "Pay with a saved card" }).click();
  same(await view(paid).getAttribute("data-view"), "f", "view after the 1280px finding link");
  // A link into a card with no replays just lands on it.
  await page.locator('section.findings a[data-width="1280"]', { hasText: "Pay with an expired card" }).click();
  same(await page.evaluate(() => location.hash), `#${await card("Pay with an expired card").getAttribute("id")}`, "hash for a card with no replays");
});
await check("needs attention: the broke-at-a-width row opens the first width that broke", async () => {
  await chip(paid, "f");
  await page.locator('section.attention a[data-width="320"]').click();
  same(await view(paid).getAttribute("data-view"), "320", "view after the Needs attention link");
  await chip(paid, "f");
});

// --- lightbox --------------------------------------------------------------------------------------------------
await check("lightbox: opens on the frame shown, steps with buttons and arrow keys, zooms, closes", async () => {
  const c = card("Apply a coupon");
  await c.locator("figure.shot img").click();
  const box = page.locator("dialog#lightbox");
  expect(await box.evaluate((d) => d.open), "dialog did not open");
  same(await text(box.locator(".pos")), "3 / 3", "position");
  expect(await box.locator(".next").isDisabled(), "next is enabled on the last frame");
  await shot(page, "30-lightbox");
  await box.locator(".prev").click();
  same(await text(box.locator(".pos")), "2 / 3", "position after prev");
  await page.keyboard.press("ArrowLeft");
  same(await text(box.locator(".pos")), "1 / 3", "position after ArrowLeft");
  expect((await text(box.locator("p"))).startsWith('Given I am signed in as "ada@example.com"'), "caption is not the first step");
  await box.locator("img").click();
  expect(await box.evaluate((d) => d.classList.contains("actual")), "click did not switch to 1:1");
  same(await box.locator("img").evaluate((i) => i.getBoundingClientRect().width), 1280, "1:1 width");
  await page.keyboard.press("Escape");
  expect(!(await box.evaluate((d) => d.open)), "Escape did not close the dialog");
  await page.locator(".finding img").first().click();
  same(await text(box.locator(".pos")), "1 / 2", "position among finding screenshots");
  await page.keyboard.press("Escape");
});

await check("sidebar: the ••• menu switches light, dark and auto; the choice is kept", async () => {
  await page.evaluate(() => scrollTo(0, 0));
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const menu = page.locator("#menu");
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator("#side-more").click();
  expect(await menu.isVisible(), "menu did not open");
  same(await menu.locator('[aria-checked="true"]').textContent(), "Auto", "preference at first");
  same(await theme(), "light", "auto, under a light system");
  const light = await bg();
  await menu.locator('[data-theme="dark"]').click();
  same(await theme(), "dark", "after Dark");
  expect((await bg()) !== light, "the page did not change color");
  await page.waitForTimeout(300); // the steps' color eases over .15s
  await shot(page, "14-theme-dark");
  await page.keyboard.press("Escape");
  expect(!(await menu.isVisible()), "Escape did not close the menu");
  await page.reload();
  same(await theme(), "dark", "after a reload");
  await page.locator("#side-more").click();
  await menu.locator('[data-theme="auto"]').click();
  same(await theme(), "light", "Auto, under a light system");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 2000 })
    .catch(() => { throw new Error("Auto did not follow the system to dark"); });
  await page.mouse.click(900, 20);
  expect(!(await menu.isVisible()), "a click outside did not close the menu");
  await page.emulateMedia({ colorScheme: null });
  await page.evaluate(() => localStorage.removeItem("browser-test-theme"));
});
await check("sidebar: drag, arrow keys and double-click resize it; the width is kept", async () => {
  await page.evaluate(() => scrollTo(0, 0));
  const side = page.locator("#side-wrap"), h = page.locator("#side-resize");
  const w = () => side.evaluate((e) => Math.round(e.getBoundingClientRect().width));
  const start = await w();
  const box = await h.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  const dragged = await w();
  expect(Math.abs(dragged - (start + 80)) <= 8, `drag by 80px: ${start} -> ${dragged}`);
  same(await page.evaluate(() => localStorage.getItem("browser-test-side-w")), String(dragged), "kept width");
  await h.focus();
  await page.keyboard.press("ArrowLeft");
  same(await w(), dragged - 16, "ArrowLeft");
  await page.keyboard.press("Shift+ArrowRight");
  same(await w(), dragged + 32, "Shift+ArrowRight");
  await page.mouse.move(0, 0);
  await page.reload();
  same(await w(), dragged + 32, "width after a reload");
  await page.locator("#side-resize").dblclick();
  same(await w(), start, "width after a double-click");
  same(await page.evaluate(() => localStorage.getItem("browser-test-side-w")), null, "kept width after a double-click");
});

// --- narrow ----------------------------------------------------------------------------------------------------
const phone = await open("run/report.html", { width: 375, height: 800 });
await check("375px wide: the page doesn't scroll sideways; clip and steps stack", async () => {
  await loadClips(phone);
  const over = await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await shot(phone, "40-phone-full-page", { fullPage: true });
  expect(over <= 0, `page is ${over}px wider than the viewport`);
  const cols = await phone.locator("article.card .watch").first().evaluate((w) => getComputedStyle(w).gridTemplateColumns.split(" ").length);
  same(cols, 1, "columns in a card");
});
await phone.close();

// --- the minimal report ----------------------------------------------------------------------------------------
const min = await open("run-min/report.html");
await check("report-min: all passed, no Needs attention, no findings, nav with the one feature", async () => {
  await shot(min, "50-min-full-page", { fullPage: true });
  same(await min.title(), "Browser test — all passed", "title");
  same((await tallyOf(min)).join("/"), "2 passed", "tally (no segment for a count of zero)");
  for (const sel of ["section.attention", "section.findings"]) expect(!(await min.locator(sel).isVisible()), `${sel} is showing`);
  same((await min.locator("nav.fnav .ghead .label").allTextContents()).join(","), "Sign in", "sidebar groups");
  same(await min.locator(".fhead .count").evaluate((e) => e.style.getPropertyValue("--v")), "var(--passed)", "pass count color");
});
await min.close();

await check("no page errors or console errors, in any report", async () => {
  expect(!errors.length, errors.join(" || "));
});
await browser.close();

const wide = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`${r.ok === null ? "NOTE" : r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(wide)}  ${r.note}`);
const failed = results.filter((r) => r.ok === false).length;
console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed} failed · screenshots in ${SHOTS}`);
process.exit(failed ? 1 : 0);
