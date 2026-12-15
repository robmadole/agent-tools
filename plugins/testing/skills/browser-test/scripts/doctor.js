#!/usr/bin/env bun
// Checks what this skill needs on this machine and says, for each thing missing, whether the run stops, falls back
// to something that still works, or carries on with a hint for next time.
//
//   bun doctor.js [--config .browser-tests.json] [--runner claude|jev] [--video]
//
// --runner is the runner the operator picked (default: the config's). --video means the operator asked for video,
// so a missing ffmpeg stops the run instead of quietly dropping it.
// Prints JSON:
//   stop       messages to show before stopping; empty when the run can go ahead
//   runner     the runner to use: "jev" only when it was asked for AND it can run here, else "claude"
//   available  { jev, video }: true or the reason it can't, for the setup question to say before anyone picks
//   hints      one line each, for the operator at the end of the run: what was skipped and how to get it back
//   checks     every check, for anyone debugging
// Always exits 0 when it could run the checks: the caller decides from `stop`. Cheap enough to run twice (at
// Prerequisites, and again at the end for the hints) rather than carrying its output through a long run.

import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { parseArgs } from "util";
import { playwrightFfmpeg, playwrightFfmpegPath } from "./human.js";

const { values: opts } = parseArgs({
  options: {
    config: { type: "string", default: ".browser-tests.json" },
    runner: { type: "string" },
    video: { type: "boolean", default: false },
  },
});
const cfgPath = path.resolve(opts.config);
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
const wantsJev = (opts.runner ?? cfg.runner) === "jev";

const checks = [];
// on_missing: "stop" ends the run, "fallback" runs without it (the hint says what was lost), "hint" only informs
// (nothing uses it today; it is for a check whose absence costs nothing but a convenience).
const check = (name, ok, { neededFor, onMissing, fix, detail }) =>
  checks.push({ name, ok, needed_for: neededFor, on_missing: onMissing, fix, ...(detail && { detail }) });
const runs = (cmd, args = ["-version"]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

// npm packages. There is no package.json on purpose: Bun downloads what an import asks for into its global cache
// the first time. That needs the network once, and report.js can't parse a spec without it.
for (const pkg of ["@cucumber/gherkin", "playwright-core"]) {
  let detail = null;
  try { await import(pkg); } catch (e) { detail = String(e.message).split("\n")[0]; }
  check(pkg, !detail, {
    neededFor: "reading specs and writing the report", onMissing: "stop", detail,
    fix: "Bun downloads it on first use. Check the network connection and that `bun` can reach the npm registry.",
  });
}

// The Jev runner. Checked whatever was asked for, so the setup question can say up front that Jev can't run. When
// Jev was asked for, either missing piece sends every scenario to the Claude runner instead: slower and it costs
// tokens, but the run still happens.
{
  let chrome = null;
  try {
    const { chromium } = await import("playwright-core");
    await (await chromium.launch({ channel: "chrome", headless: true })).close();
  } catch (e) {
    chrome = String(e.message).split("\n")[0];
  }
  check("Google Chrome", !chrome, {
    neededFor: "the Jev runner", onMissing: wantsJev ? "fallback" : "unused", detail: chrome,
    fix: "Install Google Chrome from https://www.google.com/chrome",
  });

  const envFile = cfg.jev?.envFile ? path.resolve(path.dirname(cfgPath), cfg.jev.envFile) : null;
  const inFile = envFile && fs.existsSync(envFile) && /^\s*(export\s+)?TYPESAFE_API_KEY\s*=\s*\S/m.test(fs.readFileSync(envFile, "utf8"));
  check("TypeSafe API key", Boolean(process.env.TYPESAFE_API_KEY || inFile), {
    neededFor: "the Jev runner", onMissing: wantsJev ? "fallback" : "unused",
    fix: "Set TYPESAFE_API_KEY, or point `jev.envFile` in .browser-tests.json at a file that sets it.",
  });
}

// Video. Two different ffmpegs: Playwright records with its own build, and video-cut.js edits with the system one.
// Checked whatever was asked for, like Jev; they only stop the run when video was asked for.
{
  check("Playwright's ffmpeg", Boolean(playwrightFfmpeg()), {
    neededFor: "recording video", onMissing: opts.video ? "stop" : "unused", detail: playwrightFfmpeg() ? null : `not at ${playwrightFfmpegPath()}`,
    fix: "Run `npx playwright install ffmpeg`.",
  });
  check("ffmpeg and ffprobe", runs("ffmpeg") && runs("ffprobe"), {
    neededFor: "cutting the recordings into clips", onMissing: opts.video ? "stop" : "unused",
    fix: process.platform === "darwin" ? "Run `brew install ffmpeg`." : "Install ffmpeg (it includes ffprobe) from https://ffmpeg.org/download.html",
  });
}

const missing = checks.filter((c) => !c.ok);
const stop = missing.filter((c) => c.on_missing === "stop")
  .map((c) => `Missing ${c.name}, needed for ${c.needed_for}. ${c.fix}`);
const jevGaps = missing.filter((c) => c.needed_for === "the Jev runner");
const jevMissing = wantsJev ? jevGaps : [];
const videoGaps = missing.filter((c) => /video|clips/.test(c.needed_for));
const why = (gaps) => gaps.length ? `missing ${gaps.map((c) => c.name).join(" and ")}. ${gaps.map((c) => c.fix).join(" ")}` : true;
const hints = [
  ...(jevMissing.length ? [`Ran on Claude instead of Jev because ${jevMissing.map((c) => c.name).join(" and ")} ${jevMissing.length > 1 ? "are" : "is"} missing. ${jevMissing.map((c) => c.fix).join(" ")}`] : []),
  ...missing.filter((c) => c.on_missing === "hint").map((c) => `There was no ${c.needed_for} because ${c.name} is missing. ${c.fix}`),
];
console.log(JSON.stringify({ stop, runner: wantsJev && !jevMissing.length ? "jev" : "claude",
  available: { jev: why(jevGaps), video: why(videoGaps) }, hints, checks }, null, 2));
