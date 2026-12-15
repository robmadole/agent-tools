#!/usr/bin/env bun
// Turns a raw scenario recording into a watchable acceptance clip. Each step keeps its motion, has any still
// stretch cut down to a short pause, and lasts at least a minimum so a 4ms helper step is still on screen long
// enough to read. Writes an H.264 .mp4 plus a .steps.json whose start/end are times in the EDITED clip, for a
// player that highlights the step being shown.
//
//   bun video-cut.js <raw.webm> [--pause 0.8] [--min-step 1.2] [--crf 32] [--out <file.mp4>]
//
// `report.js build` calls cutClip() for every recording in <run>/video that has no up-to-date clip, so a run
// needs no separate step for this. Needs ffmpeg and ffprobe on PATH. Reads <raw>.timeline.json (same base name)
// from jev-run.js, or for the Claude runner <raw>.video.json plus the step records in the run's run.db.

import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "child_process";
import { parseArgs } from "util";

const FRAME = 1 / 25; // Playwright records at 25fps
const HEAD = 0.5; // a still that starts this close to the start of the recording is the head of the clip

// Throws with the fix when either tool is missing, so a caller can say so instead of crashing.
export function checkFfmpeg() {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    if (spawnSync(tool, ["-version"], { stdio: "ignore" }).status !== 0) {
      throw new Error(`${tool} not found. ` + (process.platform === "darwin" ? "Run `brew install ffmpeg`."
        : "Install ffmpeg (it includes ffprobe) from https://ffmpeg.org/download.html"));
    }
  }
}

// Cuts one recording. Returns what it wrote into the .steps.json, plus sizes for the caller to report.
export function cutClip(raw, { pause = 0.8, minStep = 1.2, crf = 32, out } = {}) {
  const base = raw.replace(/\.webm$/, "");
  out ??= base + ".mp4";
  const timeline = fs.existsSync(base + ".timeline.json")
    ? JSON.parse(fs.readFileSync(base + ".timeline.json", "utf8"))
    : fromRunDb(raw, base);
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration",
    "-of", "csv=p=0", raw], { encoding: "utf8" }));
  const frozen = stills(raw, duration);

  // Steps are back to back, so a step's window runs to the next step's start; what an action changed shows up
  // a few frames after its own end, and this keeps those frames with the step that caused them.
  const steps = timeline.steps.map((st, i) => ({
    ...st,
    window: [st.start / 1000, i + 1 < timeline.steps.length ? timeline.steps[i + 1].start / 1000 : duration],
  }));

  const filters = [];
  const labels = [];
  const edited = [];
  let t = 0;
  for (const st of steps) {
    // Snap to whole frames: a trim that falls between two frames comes out empty, and an empty piece can't be
    // held. A step shorter than a frame still gets one, the frame at its end, which shows its result.
    const snap = ([a, b]) => {
      const end = Math.min(Math.ceil(b / FRAME) * FRAME, duration);
      return [Math.max(0, Math.min(Math.floor(a / FRAME) * FRAME, end - FRAME)), end];
    };
    let pieces = keep(st.window, frozen, pause).map(snap);
    if (!pieces.length) pieces = [snap([st.window[1], st.window[1]])];
    const len = pieces.reduce((n, [a, b]) => n + (b - a), 0);
    const hold = Math.max(0, minStep - len);
    pieces.forEach(([a, b], k) => {
      const label = `v${labels.length}`;
      const pad = k === pieces.length - 1 && hold > 0 ? `,tpad=stop_mode=clone:stop_duration=${hold.toFixed(3)}` : "";
      filters.push(`[0:v]trim=start=${a.toFixed(3)}:end=${b.toFixed(3)},setpts=PTS-STARTPTS${pad}[${label}]`);
      labels.push(`[${label}]`);
    });
    const start = t;
    t += len + hold;
    edited.push({ step: st.step, status: st.status, start: +start.toFixed(3), end: +t.toFixed(3) });
  }
  filters.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,fps=25,format=yuv420p[out]`);

  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", raw,
    "-filter_complex", filters.join(";"), "-map", "[out]",
    "-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-movflags", "+faststart", out], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed on ${raw}: ${r.stderr.trim().split("\n").at(-1)}`);

  // Poster: what a viewer sees before pressing play. The first frame is usually a blank page mid-navigation, so
  // the player shows the frame the scenario ended on instead: the result for a pass, the failure for a fail
  // (steps after a failure aren't recorded). It's a time, not an image: the player seeks there, which costs no
  // extra bytes. A frame before the very end, since the last frame of an encode can come out short.
  const clip = {
    feature: timeline.feature ?? null, scenario: timeline.scenario, ...(timeline.actor && { actor: timeline.actor }),
    ...(timeline.width && { width: timeline.width }),
    ...(timeline.ended && timeline.ended !== "stopped" && { ended: timeline.ended }),
    video: path.basename(out), duration: +t.toFixed(3), poster: +Math.max(0, t - 2 * FRAME).toFixed(3), steps: edited,
  };
  fs.writeFileSync(out.replace(/\.mp4$/, "") + ".steps.json", JSON.stringify(clip, null, 2));
  return { ...clip, raw_seconds: duration, bytes: fs.statSync(out).size };
}

// The Claude runner writes no timeline: its bridge (init-page.cjs __startVideo) leaves a .video.json with when the
// recording started and stopped, and each step's `report.js record` is a row in <run>/run.db stamped when the
// runner recorded it, which is right after the step finished. So a step runs from the previous record to its own.
// The model's thinking between steps is in there too, as still frames, and the still-cut takes it out.
function fromRunDb(raw, base) {
  const meta = JSON.parse(fs.readFileSync(base + ".video.json", "utf8"));
  const runDir = path.dirname(path.dirname(path.resolve(raw)));
  const db = new Database(path.join(runDir, "run.db"), { readonly: true });
  // A responsive recording takes only its own width's records: the four widths of one scenario can run at the same
  // time on different browsers.
  const rows = meta.width
    ? db.query(`SELECT step, status, ts FROM steps
         WHERE feature = ? AND scenario = ? AND ts BETWEEN ? AND ? AND pass = 'responsive' AND width = ?
         ORDER BY id`).all(meta.feature, meta.scenario, meta.calledAt ?? meta.startedAt, meta.stoppedAt, meta.width)
    : db.query(`SELECT step, status, ts FROM steps
         WHERE feature = ? AND scenario = ? AND ts BETWEEN ? AND ? AND COALESCE(pass, 'functional') = 'functional'
         ORDER BY id`).all(meta.feature, meta.scenario, meta.calledAt ?? meta.startedAt, meta.stoppedAt);
  db.close();
  if (!rows.length) throw new Error(`no step records for "${meta.scenario}" in ${runDir}/run.db while it was recording`);
  return {
    feature: meta.feature, scenario: meta.scenario, actor: meta.actor, width: meta.width, ended: meta.ended,
    steps: rows.map((r, i) => ({ step: r.step, status: r.status,
      // The screencast starts on the first navigation or action, so a step recorded before that (one that only
      // looked at the page) sits at the very start of the clip.
      start: i ? Math.max(0, rows[i - 1].ts - meta.startedAt) : 0, end: Math.max(0, r.ts - meta.startedAt) })),
  };
}

// Still stretches. The threshold is very low on purpose: a typed character or a checkbox tick is a tiny share
// of a 1280x720 frame, and a higher one calls the whole clip still.
function stills(raw, duration) {
  const log = spawnSync("ffmpeg", ["-hide_banner", "-i", raw, "-vf", "freezedetect=n=0.00005:d=0.3",
    "-map", "0:v", "-f", "null", "-"], { encoding: "utf8" }).stderr;
  const out = [];
  let start = null;
  for (const [, kind, t] of log.matchAll(/freeze_(start|end): ([\d.]+)/g)) {
    if (kind === "start") start = Number(t);
    else if (start !== null) { out.push([start, Number(t)]); start = null; }
  }
  if (start !== null) out.push([start, duration]); // still to the end of the clip
  // freezedetect reports one long still as back-to-back pieces (a screencast clip hiccups every 0.4s or so), and
  // each piece would keep its own pause. Join pieces that touch.
  return out.reduce((joined, [a, b]) => {
    const last = joined.at(-1);
    if (last && a - last[1] <= 2 * FRAME) last[1] = b; else joined.push([a, b]);
    return joined;
  }, []);
}

// One step's window minus the still time past `pause`: [[a, b], ...] in raw-clip seconds.
function keep([s, e], frozen, pause) {
  let pieces = [[s, e]];
  for (const [fs0, fe] of frozen) {
    // A still head is cut whole: a Jev recording opens on about:blank until the first step navigates.
    const cutFrom = fs0 <= HEAD ? 0 : fs0 + pause;
    if (fe <= cutFrom) continue;
    pieces = pieces.flatMap(([a, b]) => {
      if (fe <= a || cutFrom >= b) return [[a, b]];
      return [[a, Math.max(a, cutFrom)], [Math.min(b, fe), b]].filter(([x, y]) => y - x >= FRAME);
    });
  }
  return pieces;
}

if (import.meta.main) {
  const { values: opts, positionals: [raw] } = parseArgs({
    allowPositionals: true,
    options: {
      pause: { type: "string", default: "0.8" },      // the longest a still screen is held
      "min-step": { type: "string", default: "1.2" }, // the shortest a step is on screen
      crf: { type: "string", default: "32" },         // 28 is visibly cleaner on small text and ~40% larger
      out: { type: "string" },
    },
  });
  if (!raw) {
    console.error("Usage: bun video-cut.js <raw.webm> [--pause s] [--min-step s] [--crf n] [--out file.mp4]");
    process.exit(2);
  }
  try {
    checkFfmpeg();
    const c = cutClip(raw, { pause: Number(opts.pause), minStep: Number(opts["min-step"]), crf: opts.crf, out: opts.out });
    console.error(`${c.scenario}: ${c.raw_seconds.toFixed(1)}s raw -> ${c.duration.toFixed(1)}s, ${Math.round(c.bytes / 1024)} KB`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
