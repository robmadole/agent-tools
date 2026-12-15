// Preloads the step helpers onto every Playwright MCP page, so the Claude runner settles a step by running the
// SAME function jev-run.js runs rather than a transcription of it.
//
// Wired up in the plugin's .mcp.json:
//   --init-page=${CLAUDE_PLUGIN_ROOT}/skills/browser-test/scripts/init-page.cjs
//
// The MCP server requires this file in its own Node process, once per tab, and calls the default export with the
// live page object (playwright-core: `const { default: func } = require(initPage); await func({ page })`). That
// object is the same one browser_run_code_unsafe is handed, so a property set here is there later:
//
//   async (page) => page.__runStep('When I click the "Save" button', { base, values })
//     -> true  the step is done, no snapshot and no exploring
//     -> false nothing matched or it didn't resolve; drive the step the normal way
//
// CommonJS on purpose: the server calls require() on this path, and require() of an ES module only works on newer
// Node. The real (ESM) helpers come in through a dynamic import below, which works everywhere.
//
// NOTHING HERE MAY THROW. The server wraps this call and re-throws as "Failed to load init page", which fails tab
// initialization — a dead browser for the whole session, on every tool call, with an error that points at this
// file and not at the project config that actually broke. A bridge that fails to load must degrade to "no
// bridge", never to "no browser".

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

// The project root is normally the server's cwd, the same place an explicit screenshot filename resolves
// against. Reading the project's own config from it is what lets one .mcp.json line serve every project without
// knowing anything about them. A session started somewhere else (a home directory, a notes folder) has a cwd with
// no .browser-tests.json, so callers can also pass `root` in the ctx of a __runStep call and the bridge reloads
// the config and helpers from there.
function projectConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, ".browser-tests.json"), "utf8"));
  } catch {
    return {};
  }
}

async function loadProject(helpers, root) {
  const cfg = projectConfig(root);
  const routes = cfg.jev?.routes ?? {};
  // Re-read per tab, so helpers written mid-session (a subagent gets a fresh tab) are picked up without
  // restarting the session.
  const file = path.resolve(root, cfg.directory ?? "browser-tests", "playwright-helpers.js");
  const project = await helpers.loadHelpers(file);
  // A file that is present but contributed nothing is a typo, not a choice, and it fails silently otherwise:
  // every step keeps working, just slowly, and nobody finds out for a whole run.
  const broken = project.length === 0 && fs.existsSync(file)
    ? `${file} loaded no helpers — check it for a syntax error or a missing default export`
    : null;
  return { root, config: fs.existsSync(path.join(root, ".browser-tests.json")), routes, project, broken };
}

// Acceptance video for the Claude runner, the same recording jev-run.js --video makes. The runner calls
//   async (page) => page.__startVideo({ run, feature, scenario, actor })   before a scenario's first step
//   async (page) => page.__stopVideo()                                    after its last
// and, for a Then whose subject may be off screen,
//   async (page) => page.__lookAt('aria-ref=e12')
// The recording lands in <run>/video/<feature>--<scenario>[--<actor>].webm beside a .video.json holding when it
// started and stopped, which video-cut.js lines up against the step records in <run>/run.db. A two-actor scenario
// has one recording per actor's browser, so `actor` goes in the name. Each returns a string saying what happened
// instead of throwing, so a failed recording never fails a test.
//
// A recording is only written when it is stopped: close the page or browser first and the file is never made. A
// runner that dies mid-scenario is exactly when a clip is worth having, so a recording is also saved when the
// next __startVideo comes in on the same tab, and when the page, its context or its browser closes (browser_close
// does one of the last two). Those are marked `ended` in the .video.json.

// Save any recording on the way out. Patched on the prototypes once per process, since the MCP server closes
// pages and contexts itself.
function saveBeforeClose(page) {
  const wrap = (proto, pages) => {
    if (proto.__savesVideo) return;
    proto.__savesVideo = true;
    const close = proto.close;
    proto.close = async function (...args) {
      for (const p of pages(this)) await p.__finishVideo?.("closed").catch(() => {});
      return close.apply(this, args);
    };
  };
  wrap(Object.getPrototypeOf(page), (p) => [p]);
  wrap(Object.getPrototypeOf(page.context()), (c) => c.pages());
  const browser = page.context().browser();
  if (browser) wrap(Object.getPrototypeOf(browser), (b) => b.contexts().flatMap((c) => c.pages()));
}

async function showQuoted(page, raw) {
  const { smoothIntoView } = await import(pathToFileURL(path.join(__dirname, "human.js")).href);
  for (const [, text] of raw.matchAll(/"([^"]+)"/g)) {
    const loc = page.getByText(text).filter({ visible: true }).first();
    if (!(await loc.count().catch(() => 0))) continue;
    // Glide while recording, so the viewer keeps their place; jump otherwise, since only a screenshot sees it.
    return (page.__human ? smoothIntoView(loc) : loc.scrollIntoViewIfNeeded({ timeout: 1000 })).catch(() => {});
  }
}

function installVideo(page) {
  let current = null;
  const human = () => import(pathToFileURL(path.join(__dirname, "human.js")).href);
  const responsive = () => import(pathToFileURL(path.join(__dirname, "responsive.js")).href);
  // The screencast starts on the scenario's first navigation or first action, not when __startVideo is called.
  // Until then the tab still shows wherever the previous scenario left it, and a clip that opens on that page
  // (and makes it the first frame GitHub shows) looks like a different test.
  const begin = async () => {
    if (!current || current.started) return current?.started;
    current.started = (async () => {
      const h = await human();
      await page.screencast.start({ path: current.file, size: current.size });
      await page.screencast.showActions(h.SHOW_ACTIONS);
      current.meta.startedAt = Date.now();
    })().catch((e) => { current.error = String(e && e.message).split("\n")[0]; });
    return current.started;
  };
  page.__beginVideo = begin;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) begin(); });

  // Stop and save whatever is recording. `ended` says why: "stopped" when the runner asked, anything else when
  // the bridge had to step in.
  const finish = async (ended) => {
    if (!current) return "not recording";
    const { file, meta, started } = current;
    current = null;
    page.__human = null;
    if (!started) return "nothing recorded: the scenario never navigated or acted";
    try {
      await started;
      if (!meta.startedAt) return "not saved: the recording never started";
      Object.assign(meta, { stoppedAt: Date.now(), ended });
      await page.screencast.hideActions().catch(() => {});
      await page.screencast.stop();
      fs.writeFileSync(file.replace(/\.webm$/, ".video.json"), JSON.stringify(meta, null, 2));
      // A Jev attempt at this scenario left a timeline for its own recording, which this one replaced.
      fs.rmSync(file.replace(/\.webm$/, ".timeline.json"), { force: true });
      return `saved ${file}`;
    } catch (e) {
      return `not saved: ${String(e && e.message).split("\n")[0]}`;
    }
  };
  page.__finishVideo = finish;
  saveBeforeClose(page);

  page.__startVideo = async ({ run, feature, scenario, actor, width }) => {
    try {
      // A recording still running means the last scenario on this tab never stopped it: save it rather than
      // refuse, or this scenario goes unrecorded too.
      const leftover = current ? await finish("next scenario started") : null;
      const h = await human();
      const dir = path.join(path.resolve(run), "video");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${h.videoName(feature, scenario, actor, width)}.webm`);
      // A responsive replay records at its own width, the same size it is played and screenshotted at.
      const size = width ? { width, height: (await responsive()).HEIGHT } : h.VIDEO_SIZE;
      await page.setViewportSize(size);
      h.installHuman(page.locator("html"));
      await h.installRipple(page);
      page.__human = { typing: true };
      current = { file, size, meta: { feature, scenario, ...(actor && { actor }), ...(width && { width }), calledAt: Date.now() } };
      return `recording ${file}` + (leftover ? ` (the previous recording was never stopped: ${leftover})` : "");
    } catch (e) {
      return `not recording: ${String(e && e.message).split("\n")[0]}`;
    }
  };
  page.__stopVideo = () => finish("stopped");
  // The responsive replay. __setWidth puts the page at the width this runner plays every scenario at (with video,
  // __startVideo does it too). __measure checks the state the page is in for that width's mechanical problems and
  // writes them, as report.js findings, to `file`, for `report.js finding --from`.
  page.__setWidth = async (width) => {
    try {
      await page.setViewportSize({ width, height: (await responsive()).HEIGHT });
      return `width ${width}`;
    } catch (e) {
      return `not set: ${String(e && e.message).split("\n")[0]}`;
    }
  };
  page.__measure = async ({ file, width } = {}) => {
    try {
      const r = await responsive();
      const w = width ?? page.viewportSize()?.width;
      const findings = r.measurementFindings(await page.evaluate(r.measurePage), w);
      if (file) {
        fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
        fs.writeFileSync(path.resolve(file), JSON.stringify(findings, null, 2));
      }
      return { width: w, findings: findings.length, rules: [...new Set(findings.map((f) => f.rule))], file: file ? path.resolve(file) : null };
    } catch (e) {
      return { error: String(e && e.message).split("\n")[0] };
    }
  };
  page.__lookAt = async (selector) => {
    try {
      await (await human()).smoothIntoView(page.locator(selector).first());
      return true;
    } catch {
      return false;
    }
  };
}

module.exports = {
  default: async ({ page }) => {
    // A bridge that isn't there is a normal state, not an error: it means every step takes the route it took
    // before this existed. Set the stub first so an exception below still leaves a callable function.
    page.__runStep = async () => false;
    page.__helpers = { loaded: false, project: 0, reason: null };
    installVideo(page);
    // Screenshots need fields and selects in view (see human.js), so the Locator patch goes in for every page.
    await import(pathToFileURL(path.join(__dirname, "human.js")).href)
      .then((h) => h.installHuman(page.locator("html"))).catch(() => {});
    try {
      const helpers = await import(pathToFileURL(path.join(__dirname, "helpers.js")).href);
      let state = await loadProject(helpers, path.resolve("."));
      const report = () => {
        page.__helpers = { loaded: true, root: state.root, config: state.config, project: state.project.length,
          generic: helpers.GENERIC.length, reason: state.broken };
      };

      page.__runStep = async (raw, ctx = {}) => {
        try {
          const { root, ...rest } = ctx;
          if (root && path.resolve(root) !== state.root) {
            state = await loadProject(helpers, path.resolve(root));
            report();
          }
          // An empty step only (re)loads the project, so a caller can point the bridge at a root and read
          // page.__helpers without running anything.
          if (!raw) return false;
          // Per-call ctx carries the values this run's testdata: directives actually produced — the Claude
          // fallback runs after a fresh testdata pass, so they are not the ones the Jev pass used. Routes come
          // from the project config and a caller can still override them.
          const done = await helpers.runStep(page, raw, { routes: state.routes, ...rest }, state.project);
          // An assertion reads the page without scrolling, so its text can sit below the fold, out of the step's
          // screenshot and the video, and the runner has no ref to hand __lookAt. Bring the step's quoted text into
          // view, as jev-run.js does.
          if (done && /^\s*Then\b|\bshould\b/.test(raw)) await showQuoted(page, raw);
          return done;
        } catch {
          return false;
        }
      };
      report();
    } catch (e) {
      page.__helpers = { loaded: false, project: 0, reason: String(e && e.message).split("\n")[0] };
    }
  },
};
