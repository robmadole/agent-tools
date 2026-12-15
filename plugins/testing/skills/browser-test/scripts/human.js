// Makes a recorded page look like a person is using it, for both runners: jev-run.js --video and the
// Claude runner's page.__startVideo (init-page.cjs).
//
// Playwright scrolls an action's target into view instantly, so in a recording the page jumps and the viewer
// loses their place. fill and selectOption aren't pointer actions, so the cursor never goes to the field. Here
// every action first glides its target to the middle of the viewport, a fill clicks into the field and types,
// and a select is hovered first.
//
// installHuman patches Locator.prototype once per process. The person-like parts only act on a page with
// `page.__human` set (one that is recording). Every page gets one thing: a field being filled, a select being set or
// a key being pressed is scrolled into view first, as a click already is, so screenshots show the step.

import fs from "fs";
import os from "os";
import path from "path";

// Glide the element into view unless it is fully on screen already, and wait until no scroll position (window or
// nested scrollers) has moved for a few frames.
export function smoothIntoView(loc) {
  return loc.evaluate((el) => new Promise((done) => {
    const r = el.getBoundingClientRect();
    if (r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth) return done();
    el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    let last = "", still = 0;
    const pos = () => [...document.querySelectorAll("*")].filter((n) => n.scrollTop || n.scrollLeft)
      .map((n) => n.scrollTop + "," + n.scrollLeft).join("|") + "|" + scrollX + "," + scrollY;
    const tick = () => {
      const p = pos();
      still = p === last ? still + 1 : 0;
      last = p;
      if (still >= 4) done(); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), undefined, { timeout: 3000 });
}

// Click into the field, select what's there if anything, then type. An empty value just clears the field the
// way a person would. The text goes in as ONE pressSequentially: showActions paces every action, keystrokes
// included, so typing it key by key costs ~600ms a character.
async function typeLikeAPerson(loc, value, options, originals) {
  const timeout = options?.timeout;
  await originals.click.call(loc, { timeout });
  const page = loc.page();
  if (await loc.inputValue({ timeout }).catch(() => "")) {
    await page.keyboard.press("ControlOrMeta+A");
    if (!value) return page.keyboard.press("Backspace");
  }
  if (value) await loc.pressSequentially(value, { delay: 60, timeout });
}

// A click leaves no mark of its own in a recording: the pointer arrives and the page changes. Screen recorders
// answer that with a ripple, a ring that spreads from the click point and fades, so do the same. It is drawn on
// every real pointerdown, which puts it exactly where and when Playwright's mouse pressed, and nothing is drawn
// for hovers or typing. Runs in the page, so it goes in as an init script and survives navigation.
function rippleScript() {
  if (window.__ripple) return;
  window.__ripple = (x, y) => {
    const ring = document.createElement("div");
    ring.setAttribute("aria-hidden", "true");
    ring.setAttribute("data-browser-test-ripple", "");
    // Dark ring and tint with a white halo, so it reads on a light page and on a blue button alike. It grows to
    // full size, holds there briefly, then fades: the hold is what makes it visible at 25fps. Never above 60%
    // opacity, so it marks the click without hiding what was clicked.
    ring.style.cssText = `position:fixed; left:${x - 22}px; top:${y - 22}px; width:44px; height:44px;
      border-radius:50%; border:3px solid rgba(31,35,40,.85); background:rgba(31,35,40,.12);
      box-shadow:0 0 0 4px rgba(255,255,255,.9); pointer-events:none; z-index:2147483647; box-sizing:border-box;`;
    document.documentElement.appendChild(ring);
    ring.animate([
      { transform: "scale(.4)", opacity: 0.6 },
      { transform: "scale(1)", opacity: 0.6, offset: 0.35 },
      { transform: "scale(1.25)", opacity: 0 },
    ], { duration: 650, easing: "ease-out" }).onfinish = () => ring.remove();
  };
  addEventListener("pointerdown", (e) => { if (e.isTrusted) window.__ripple(e.clientX, e.clientY); }, true);
}

export async function installRipple(page) {
  await page.addInitScript(rippleScript);
  await page.evaluate(rippleScript).catch(() => {});
}

const ACTIONS = ["click", "dblclick", "check", "uncheck", "setChecked", "hover", "selectOption", "press", "fill"];
const QUIET = new Set(["fill", "selectOption", "press"]); // actions Playwright doesn't scroll into view
const INSTALLED = Symbol.for("browser-test.human");

// `anyLocator` is any Locator object; its prototype is what gets patched.
// A screenshot is a record of the page, not of the recording: leave out the animated pointer (Playwright's
// <x-pw-glass> overlay) and any click ripple still fading. Playwright applies `style` only for the capture.
const NO_OVERLAY = "x-pw-glass, [data-browser-test-ripple] { display: none !important; }";
function cleanScreenshots(proto) {
  const original = proto.screenshot;
  proto.screenshot = function (options = {}) {
    return original.call(this, { ...options, style: [options.style, NO_OVERLAY].filter(Boolean).join("\n") });
  };
}

export function installHuman(anyLocator) {
  const Locator = Object.getPrototypeOf(anyLocator);
  if (Locator[INSTALLED]) return;
  Locator[INSTALLED] = true;
  cleanScreenshots(Locator);
  cleanScreenshots(Object.getPrototypeOf(anyLocator.page()));
  const originals = {};
  for (const name of ACTIONS) {
    const original = (originals[name] = Locator[name]);
    Locator[name] = async function (...args) {
      const human = this.page().__human;
      if (!human) {
        // Playwright scrolls to what it clicks, checks or hovers, but not to a field it fills, a select it sets or
        // a key it presses. The step's screenshot then shows the page above the field, and nobody can see the
        // step happen. Bring those into view too.
        if (QUIET.has(name)) await this.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
        return original.apply(this, args);
      }
      // The Claude runner's recording starts on the scenario's first navigation or action (init-page.cjs).
      await this.page().__beginVideo?.();
      await smoothIntoView(this).catch(() => {});
      if (name === "selectOption") {
        // selectOption sets the value without pressing anything, so a person's click on the dropdown is drawn here.
        await originals.hover.call(this, { timeout: args[1]?.timeout }).catch(() => {});
        await this.evaluate((el) => {
          const r = el.getBoundingClientRect();
          window.__ripple?.(r.left + r.width / 2, r.top + r.height / 2);
        }).catch(() => {});
      }
      if (name === "fill" && human.typing !== false) return typeLikeAPerson(this, args[0] ?? "", args[1], originals);
      return original.apply(this, args);
    };
  }
}

// What a person does before starting: an animated pointer that travels to each action. Nothing else is drawn;
// a working page has its own focus rings and hover states.
export const SHOW_ACTIONS = { cursor: "pointer", duration: 600, style: { title: "display:none" } };
export const VIDEO_SIZE = { width: 1280, height: 720 };

// One name for a scenario's recording in both runners, so a Claude re-run of a scenario Jev recorded replaces
// Jev's clip and the report shows the latest attempt. A two-actor scenario has one recording per actor, and the
// responsive replay one per width.
const slug = (s) => String(s).replace(/\.feature$/, "").split("/").pop().toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const videoName = (feature, scenario, actor, width) =>
  `${slug(feature)}--${slug(scenario)}${actor ? `--${slug(actor)}` : ""}${width ? `--w${width}` : ""}`;

// Where Playwright looks for its ffmpeg: the revision comes from the browsers.json of the playwright-core this
// skill uses. The MCP servers bring their own playwright-core, which has asked for the same revision so far.
export function playwrightFfmpegPath() {
  try {
    const dir = path.dirname(Bun.resolveSync("playwright-core", import.meta.dir));
    const rev = JSON.parse(fs.readFileSync(path.join(dir, "browsers.json"), "utf8")).browsers.find((b) => b.name === "ffmpeg").revision;
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH || (
      process.platform === "darwin" ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
      : process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright")
      : path.join(os.homedir(), ".cache", "ms-playwright"));
    const exe = { darwin: "ffmpeg-mac", win32: "ffmpeg-win64.exe" }[process.platform] ?? "ffmpeg-linux";
    return path.join(root, `ffmpeg-${rev}`, exe);
  } catch {
    return null;
  }
}
export function playwrightFfmpeg() {
  const p = playwrightFfmpegPath();
  return p && fs.existsSync(p) ? p : null;
}
