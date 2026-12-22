import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { checkSliceOutDir, insideDir, resolveOutDir, safeFileName, workDir, writeFileAtomic } from "../local-files.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager, PrinterConnection } from "../fleet-manager.js";
import { capturePreview } from "../camera-preview.js";
import { inspectionProfile } from "../bed-inspection-models.js";
import { curlRequest, privateCwd, toolPath } from "../child-env.js";
import { envPath, resolveStudio, slicerCommand } from "../studio.js";
import { isBambuStartGcode } from "../start-gcode.js";
import { zipEntries } from "../zip.js";
import { bedCentre, multiPart3mf, readStl } from "../multipart.js";
import { pythonBin } from "../python.js";
import { insecureTls, printerCaFiles } from "../printer-ca.js";
import { describeAlerts } from "../hms.js";
import { CloudAgentStartupError, getCloudAgent } from "../cloud-agent.js";
import { describePrintResult, jobStarted, type PrintOutcome } from "../print-result.js";
import { modelPrintsWithoutSd, printRoute } from "../print-route.js";
import { assessFilament, slotLabel, type SliceInfo } from "../print-preflight.js";
import { fileSha256, PrintRecipes, recipeName } from "../print-recipes.js";
import { amsMappingInput, mappingArrays, mappingObject, resolveMapping, selectionKey, type AmsMapping, type AmsMappingInput } from "../ams-mapping.js";

const ROOT = path.resolve(__dirname, "..", "..");
const PRESET_DIR = envPath("BAMBU_PRESET_DIR") || path.join(os.homedir(), ".bambu-mcp", "presets");
const MW = "https://makerworld.com/api/v1";

/**
 * Print settings that are valid overrides but are usually absent from an exported process preset, because
 * the slicer fills them from its own defaults (prime tower position, first-layer filament order, brim type).
 * Multi-colour plates need them; none of them runs a command or edits G-code.
 */
const EXTRA_OVERRIDE_KEYS = new Set(["wipe_tower_x", "wipe_tower_y", "first_layer_print_sequence", "other_layers_print_sequence", "brim_type"]);

/** Override keys must exist in the process preset (or EXTRA_OVERRIDE_KEYS) and may not be machine, printer or G-code keys. Null when all are allowed. */
export function checkOverrides(processPreset: Record<string, unknown>, overrides: Record<string, string>): string | null {
  const bad = Object.keys(overrides).filter((k) => !(Object.hasOwn(processPreset, k) || EXTRA_OVERRIDE_KEYS.has(k)) || /(^machine_|^printer_|_gcode$|^(post_process|gcode_substitutions|filename_format)$)/.test(k));
  return bad.length ? `Unknown or disallowed override keys: ${bad.join(", ")}. Only settings already in the exported process preset (${path.join(PRESET_DIR, "process.json")}) can be overridden.` : null;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] as Content[] });

// cmd may be a thunk so a missing program (toolPath throws) comes back as a failed run, not a rejection
function run(cmd: string | (() => string), args: string[], timeoutMs: number, env = process.env): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    let bin: string;
    try { bin = typeof cmd === "function" ? cmd() : cmd; } catch (e) { return resolve({ code: 127, out: "", err: (e as Error).message }); }
    execFile(bin, args, { env, cwd: privateCwd(), timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as any).code === "number" ? (e as any).code : 1) : 0;
      resolve({ code, out: stdout || "", err: stderr || "" });
    });
  });
}

/**
 * Runs a Python camera helper that starts ffmpeg itself, with the ffmpeg the server would start in BAMBU_FFMPEG.
 * On Windows without ffmpeg.exe on PATH the helper is not started (Windows looks a bare name up in the current
 * folder first): the run fails with that message, in the helpers' JSON shape.
 */
export async function runFfmpegHelper(script: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): Promise<{ code: number; out: string; err: string }> {
  let ffmpeg: string;
  try { ffmpeg = toolPath("ffmpeg", env, platform); } catch (e) {
    const error = (e as Error).message;
    return { code: 127, out: JSON.stringify({ ok: false, error }), err: error };
  }
  return run(pythonBin(), [path.join(ROOT, "scripts", script), ...args], timeoutMs, { ...env, BAMBU_FFMPEG: ffmpeg });
}

function imageFile(p: string): Content {
  const ext = path.extname(p).toLowerCase();
  return { type: "image", data: fs.readFileSync(p).toString("base64"), mimeType: ext === ".png" ? "image/png" : "image/jpeg" };
}

// MakerWorld sits behind Cloudflare, which rejects Node's built-in fetch TLS fingerprint; curl is accepted.
// Headers (including bearer tokens) go to curl on stdin as a config file, so they never show in the process list.
export const curlArgs = (url: string): string[] => ["-s", "-L", "-m", "60", "-A", "Mozilla/5.0", "-w", "\n%{http_code} %{content_type}", "--config", "-", url];
export function curlConfig(headers: Record<string, string>): string {
  let out = "";
  for (const [k, v] of Object.entries(headers)) {
    if (/[\r\n\0]/.test(k + v)) throw new Error("HTTP header contains CR, LF or NUL");
    out += `header = "${`${k}: ${v}`.replace(/[\\"]/g, "\\$&")}"\n`;
  }
  return out;
}
export async function curl(url: string, headers: Record<string, string> = {}, maxBytes = 50_000_000): Promise<{ status: number; body: Buffer; type: string }> {
  // the config is built before curl starts, so bad headers never leave curl waiting on stdin
  return curlRequest(curlArgs(url), maxBytes, curlConfig(headers));
}
async function curlJson(url: string, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const r = await curl(url, { Accept: "application/json", ...headers });
  let json: any = {};
  try { json = JSON.parse(r.body.toString()); } catch {}
  return { status: r.status, json };
}

// Fetch an image and shrink it to <= 640 px wide JPEG (MakerWorld serves multi-MB PNGs as octet-stream)
async function imageUrl(url: string): Promise<Content | null> {
  const r = await curl(url);
  if (r.status !== 200 || r.body.length < 100) return null;
  const tmp = path.join(os.tmpdir(), `bambu_img_${process.pid}_${Date.now()}`);
  fs.writeFileSync(tmp, r.body);
  const out = `${tmp}.jpg`;
  const f = await run(() => toolPath("ffmpeg"), ["-loglevel", "error", "-y", "-i", tmp, "-vf", "scale='min(640,iw)':-2", "-q:v", "4", out], 30000);
  fs.rmSync(tmp, { force: true });
  if (f.code !== 0 || !fs.existsSync(out)) return null;
  const img = imageFile(out);
  fs.rmSync(out, { force: true });
  return img;
}

function one(fleet: FleetManager, printer?: string): PrinterConnection {
  const p = fleet.resolvePrinters(printer);
  if (p.length !== 1) throw new Error("Choose one printer for this tool.");
  return p[0];
}

function makerworldToken(): string | undefined {
  if (process.env.MAKERWORLD_TOKEN) return process.env.MAKERWORLD_TOKEN;
  const f = path.join(os.homedir(), ".bambu-mcp", "makerworld_token");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : undefined;
}

/** Operations for edit_model, in the fixed order the tool applies them. */
export function editModelOps(a: {
  scale_percent?: number | [number, number, number];
  scale_to_mm?: Record<string, number>;
  rotate_deg?: [number, number, number];
  lay_flat?: string;
  mirror?: string;
  extend_base_mm?: number;
}): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  if (a.scale_percent !== undefined) ops.push({ scale_percent: a.scale_percent });
  if (a.scale_to_mm !== undefined) ops.push({ scale_to_mm: a.scale_to_mm });
  if (a.rotate_deg !== undefined) ops.push({ rotate_deg: a.rotate_deg });
  if (a.lay_flat !== undefined) ops.push({ lay_flat: a.lay_flat });
  if (a.mirror !== undefined) ops.push({ mirror: a.mirror });
  if (a.extend_base_mm !== undefined) ops.push({ extend_base_mm: a.extend_base_mm });
  return ops;
}

const taken = (p: string): boolean => { try { fs.lstatSync(p); return true; } catch { return false; } };

/** File name for a MakerWorld download: the server's name with .3mf, or makerworld_<id>.3mf when it is empty or unsafe. */
export function makerworldFileName(name: unknown, instanceId: number): string {
  const fallback = `makerworld_${instanceId}.3mf`;
  const raw = (typeof name === "string" ? name : "").replace(/[\/\\]/g, "_").trim();
  if (!raw || raw.toLowerCase() === ".3mf") return fallback;
  try { return safeFileName(raw.toLowerCase().endsWith(".3mf") ? raw : `${raw}.3mf`); } catch { return fallback; }
}

/** Output folder of slice_for_print. Absolute: Studio starts in a private folder, so a relative one would land there. */
export function sliceOutDir(outDir: string | undefined, base: string): string {
  return path.resolve(outDir || path.join(workDir(), base));
}

/** analyze_model's script arguments (without --sliced). The model path is made absolute because the script runs from a private folder. */
export function analyzeModelArgs(file: string, png: string, thresholdDeg = 45, orientations = true): string[] {
  const args = [path.join(ROOT, "scripts", "analyze_model.py"), path.resolve(file), png, "--threshold", String(thresholdDeg)];
  if (orientations) args.push("--orientations");
  return args;
}

/** STL output path for edit_model: a new .stl next to the input (default `_edited`, numbered if taken) or under the work folder. */
export function editModelOutputPath(input: string, output?: string): string {
  const abs = path.resolve(input);
  if (!output) {
    const ext = path.extname(abs).toLowerCase();
    const stem = ext === ".stl" || ext === ".3mf" ? abs.slice(0, -ext.length) : abs;
    for (let i = 1; i < 100; i++) {
      const p = `${stem}_edited${i === 1 ? "" : `-${i}`}.stl`;
      if (!taken(p)) return p;
    }
    throw new Error(`Too many ${stem}_edited*.stl files; pass an output name`);
  }
  const p = path.resolve(output);
  if (path.extname(p).toLowerCase() !== ".stl") throw new Error("output must be an .stl file");
  safeFileName(path.basename(p));
  if (path.dirname(p) !== path.dirname(abs) && !insideDir(workDir(), p)) throw new Error(`output must be next to the input or under ${workDir()}`);
  if (taken(p)) throw new Error(`${p} already exists`);
  return p;
}

async function inspectSlice(file: string, plate: number): Promise<SliceInfo> {
  const checked = await run(pythonBin(), [path.join(ROOT, "scripts", "check_print.py"), file, String(plate)], 15000);
  if (checked.code !== 0) throw new Error(checked.err.trim() || "Could not validate the sliced file.");
  return JSON.parse(checked.out);
}

/** Filament numbers the plate uses, from the slice metadata. */
const usedFilaments = (info: SliceInfo) => (info.filaments ?? []).map((f) => f.id);

/** ams_slot alone maps filament 1 only, as before; any other plate needs ams_mapping. */
const onlyFilamentOne = (used: number[]) => used.length === 0 || (used.length === 1 && used[0] === 1);
function requireSingleFilament(info: SliceInfo) {
  const used = usedFilaments(info);
  if (!onlyFilamentOne(used)) {
    throw new Error(`This plate uses filament ${used.join(", ")}. Pass ams_mapping with a tray for each, e.g. ${
      JSON.stringify(Object.fromEntries(used.map((id) => [id, "<tray>"])))}, instead of ams_slot.`);
  }
}

/** The mapping print_file sends, or undefined for the legacy single-tray path. */
function plateMapping(info: SliceInfo, ams_slot?: number, ams_mapping?: AmsMappingInput): AmsMapping | undefined {
  if (ams_mapping && ams_slot !== undefined) throw new Error("Use ams_slot for a single-filament plate or ams_mapping for several, not both.");
  if (!ams_mapping) { requireSingleFilament(info); return undefined; }
  return resolveMapping(ams_mapping, usedFilaments(info), info.filament_count ?? 0);
}

/** The job name print_file sends: no quotes, backslashes or control characters (refused if the user gave them). */
const UNSAFE_NAME = /["\\\x00-\x1f\x7f]/;
export function jobName(name: string | undefined, file: string): string {
  if (name !== undefined && UNSAFE_NAME.test(name)) throw new Error("Job name cannot contain quotes, backslashes or control characters");
  return name?.trim() || path.basename(file).replace(/(\.gcode)?\.3mf$/i, "").replace(new RegExp(UNSAFE_NAME, "g"), "_") || "print";
}

/** A live H.264 keyframe from Bambu's own camera tunnel, read by the native agent (no Bambu Studio app). */
async function nativeAgentFrame(config: PrinterConnection["config"], out: string, timeoutMs: number): Promise<boolean> {
  const agent = getCloudAgent();
  if (!agent || !config.serialNumber) return false;
  // The agent runs inside the Studio flatpak sandbox, where /tmp is private: hand it a path under $HOME.
  const raw = path.join(path.dirname(out), "frame.h264");
  const r = await agent.call("camera_frame", { dev: config.serialNumber, out: raw }, timeoutMs).catch(() => null);
  if (!r?.ok || !fs.existsSync(raw)) return false;
  if (r.format === "jpeg") { fs.copyFileSync(raw, out); return true; }
  const decoded = await run(() => toolPath("ffmpeg"), ["-loglevel", "error", "-f", "h264", "-i", raw, "-frames:v", "1", "-q:v", "3", "-y", out], 10000);
  return decoded.code === 0;
}

/**
 * Lower a CoreXY bed (Z+, away from the nozzle) the way Studio's jog does (DevAxisCtrl.cpp): soft limits on,
 * one relative move, previous mode restored. Sent through Bambu's plugin, which encrypts the G-code to the
 * printer's certificate (param_enc) and signs it, as cloud-mode firmware requires. True only on the printer's SUCCESS.
 */
type MotionAgent = { call(cmd: string, args: Record<string, unknown>, timeoutMs?: number): Promise<any>; stop?(): void };

// ---------------------------------------------------------------- empty-plate references
// A frame of the empty plate at a given bed height, per printer. A live frame at the same height is compared
// with it by scripts/plate_diff.py (blocks over the plate that changed, boxed on the frame). Advisory only.
const plateRefDir = () => process.env.BAMBU_PLATE_REF_DIR || path.join(os.homedir(), ".bambu-mcp", "plate_refs");
const MAX_PLATE_REFS = 4;
/** Saved empty-plate frames for a printer and bed height, oldest first. */
export function plateRefs(printerId: string, heightMm: number): string[] {
  const dir = plateRefDir(), stem = `${printerId.replace(/[^\w.-]/g, "_")}_${Math.round(heightMm)}`;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f === `${stem}.jpg` || new RegExp(`^${stem}_\\d+\\.jpg$`).test(f))
    .map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
}
function savePlateRef(printerId: string, heightMm: number, jpeg: Buffer): number {
  const dir = plateRefDir();
  fs.mkdirSync(dir, { recursive: true });
  const existing = plateRefs(printerId, heightMm);
  // keep the newest few: references taken at different times teach the comparison what varies anyway
  for (const old of existing.slice(0, Math.max(0, existing.length - (MAX_PLATE_REFS - 1)))) fs.rmSync(old, { force: true });
  const stem = `${printerId.replace(/[^\w.-]/g, "_")}_${Math.round(heightMm)}`;
  fs.writeFileSync(path.join(dir, `${stem}_${Date.now()}.jpg`), jpeg);
  return plateRefs(printerId, heightMm).length;
}
async function compareWithReference(printerId: string, heightMm: number | undefined, image: Content | null):
  Promise<{ content: Content[]; note: string; check: Record<string, unknown> } | null> {
  if (heightMm === undefined || image?.type !== "image") return null;
  const refs = plateRefs(printerId, heightMm);
  if (!refs.length) {
    return { content: [], note: ` No empty-plate reference at ${Math.round(heightMm)} mm yet: once you have judged the plate empty here, save_plate_reference stores this view for future comparisons.`,
      check: { reference: "none" } };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plate-"));
  try {
    const live = path.join(tmp, "live.jpg"), out = path.join(tmp, "diff.png");
    fs.writeFileSync(live, Buffer.from(image.data, "base64"));
    const r = await run(pythonBin(), [path.join(ROOT, "scripts", "plate_diff.py"), refs.join(","), live, out], 60000);
    const res = JSON.parse(r.out.trim().split("\n").pop() || "{}");
    if (r.code !== 0 || !res.ok) return null;
    const n = (res.changed ?? []).length;
    const note = (n
      ? ` Compared with the empty-plate reference at ${Math.round(heightMm)} mm: ${n} block(s) of the plate differ (red boxes on the second image). Look at each one: a part, debris or a missing plate, or a reflection or the toolhead parked elsewhere.`
      : ` Compared with the empty-plate reference at ${Math.round(heightMm)} mm: no plate block differs beyond the frame's noise. Still look yourself: a part the colour of the plate can hide.`) +
      (refs.length < 2 ? " With one reference, rods and reflections can show up as changes: save another empty-plate reference at a different time to calibrate." : "");
    return { content: [{ type: "image", mimeType: "image/png", data: fs.readFileSync(out).toString("base64") }], note,
      check: { reference: "compared", references: refs.length, changed_blocks: n, regions: res.changed, compared_blocks: res.compared_blocks } };
  } catch { return null; } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * Filament settings for what a tray says it holds. Your saved preset is kept when its material matches the
 * tray. Otherwise scripts/export-presets.py picks one for the tray's material and the filament id set in the
 * AMS slot (no RFID needed): your own presets of that id first, then Bambu's, then Bambu's Generic preset.
 */
async function filamentForTray(tray: any, saved: any, dir: string, label: string): Promise<{ fil: any; note: string }> {
  const savedType = String([].concat(saved.filament_type ?? [])[0] ?? "").toUpperCase();
  const trayType = String(tray?.tray_type ?? "").toUpperCase();
  if (!trayType || !savedType || trayType === savedType) return { fil: { ...saved }, note: "" };
  let machineName = "";
  try { machineName = JSON.parse(fs.readFileSync(path.join(PRESET_DIR, "machine.json"), "utf8")).name ?? ""; } catch {}
  const out = path.join(dir, `matched_${label}.json`);
  const r = machineName ? await run(pythonBin(), [path.join(ROOT, "scripts", "export-presets.py"), "--match-type", trayType,
    "--match-idx", String(tray?.tray_info_idx ?? ""), "--machine", machineName, "--filament-out", out], 60000).catch(() => ({ code: 1, out: "" } as any)) : { code: 1, out: "" } as any;
  let name = "";
  try { name = JSON.parse(String(r.out ?? r.stdout ?? "").trim().split("\n").pop() || "{}").name ?? ""; } catch {}
  if (r.code === 0 && name && fs.existsSync(out)) {
    return { fil: JSON.parse(fs.readFileSync(out, "utf8")), note: ` (${trayType} settings from "${name}", not the saved ${savedType} preset)` };
  }
  return { fil: { ...saved }, note: ` (no ${trayType} preset found for this printer: sliced with the saved ${savedType} preset, check before printing)` };
}

let bedMoveRetryMs = 5000;
let startPollMs = 10000;
export function setStartPollMs(ms: number): void { startPollMs = ms; }
let bedMoveBudgetMs = 150000;
export function setBedMoveRetryMs(ms: number, budgetMs = 150000): void { bedMoveRetryMs = ms; bedMoveBudgetMs = budgetMs; }

async function lowerBed(agent: MotionAgent, serial: string, mm: number, uid: string): Promise<boolean> {
  if (!Number.isFinite(mm) || mm <= 0 || mm > 60) return false;
  return bedMove(agent, serial, `G91 \nG1 Z${mm.toFixed(1)} F900`, uid);
}

// Absolute Z (nozzle-to-plate gap) with firmware soft limits on; used to bring a fully lowered bed up into view.
async function bedToHeight(agent: MotionAgent, serial: string, z: number, uid: string): Promise<boolean> {
  if (!Number.isFinite(z) || z < 40 || z > 240) return false;
  // An absolute move is idempotent, so an unacknowledged one can be resent safely (the plugin's channel and
  // the 6 s reply window are flaky right after the agent starts).
  // Bounded so the tool answers well inside an MCP client's timeout (Hermes: 300 s).
  const deadline = Date.now() + bedMoveBudgetMs;
  while (Date.now() < deadline) {
    if (await bedMove(agent, serial, `G90 \nG1 Z${z.toFixed(1)} F900`, uid, deadline)) return true;
    await new Promise((res) => setTimeout(res, bedMoveRetryMs));
  }
  return false;
}

async function bedMove(agent: MotionAgent, serial: string, move: string, uid: string, deadline = Date.now() + bedMoveBudgetMs): Promise<boolean> {
  const gcode = `M211 S \nM211 X1 Y1 Z1\nM1002 push_ref_mode\n${move}\nM1002 pop_ref_mode\nM211 R\n`;
  const json = JSON.stringify({ print: { command: "gcode_line", param: gcode, sequence_id: String(20000 + Math.floor(Math.random() * 9000)), user_id: uid } });
  let r: any = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    // The first command after the agent starts also primes the plugin (subscribe, device cert, full status),
    // which can take ~60 s: give it room instead of timing out and queueing more sends behind it.
    const left = deadline - Date.now();
    if (left < 5000) break;
    r = await agent.call("send", { dev: serial, json }, Math.min(100000, left)).catch(() => null);
    // -2 = the plugin had no printer channel and published nothing, so a retry can't double the move.
    // Right after a print ends the channel can stay down for a minute: re-prime and wait before retrying.
    if (r?.send_rc !== -2) break;
    // Once the plugin's cloud channel to a printer comes up broken it stays broken for that process
    // (seen on the X1: every resend fails for minutes, while a fresh agent sends first time). After two
    // -2s restart the agent so the next attempt starts a new connection. Safe: -2 published nothing.
    if (attempt >= 1 && agent.stop) { agent.stop(); continue; }
    await agent.call("status", { dev: serial }, 30000).catch(() => null);
    await new Promise((res) => setTimeout(res, bedMoveRetryMs));
  }
  const p = r?.reply?.print;
  return r?.send_rc === 0 && String(p?.result ?? "").toUpperCase() === "SUCCESS" && Number(p?.err_code ?? 0) === 0;
}


// Where each live frame came from, so tools can say it (a LAN fallback is not the same as native cloud video).
const frameSources = new WeakMap<object, string>();
export function frameSource(image: Content | null | undefined): string | undefined {
  return image ? frameSources.get(image) : undefined;
}

// Why the last live frame attempt for a printer failed, when the reply should say so (a refused certificate).
const liveFrameNotes = new Map<string, string>();

/** Tool state that must outlive one McpServer: over HTTP every request gets its own server, and a preview
 * issued in one request must still be accepted by print_file in the next. */
export type CloudState = {
  previews: Map<string, { file: string; sha256: string; printer: string; plate: number; selection: string; expires: number }>;
  viewHeights: Map<string, number>;  // last bed height commanded by view_height_mm, per printer
  uncertainHome: Set<string>;
  lastWatch: Map<string, { job: string; at: number; layer: number; image: Content }>;  // last watch_print frame per printer
};
export function newCloudState(): CloudState {
  return { previews: new Map(), viewHeights: new Map(), uncertainHome: new Set(), lastWatch: new Map() };
}
function takeLiveFrameNote(printerId: string): string {
  const note = liveFrameNotes.get(printerId);
  liveFrameNotes.delete(printerId);
  return note ? ` ${note}` : "";
}

async function captureLiveFrame(config: PrinterConnection["config"], timeoutMs = 30000): Promise<Content | null> {
  const base = path.join(os.homedir(), ".bambu-mcp", "tmp");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(base, "live-"));
  const out = path.join(dir, "frame.jpg");
  liveFrameNotes.delete(config.id);
  try {
    const external = process.env.BAMBU_STUDIO_CAMERA_CAPTURE;
    let ok = false;
    let source = "";
    if (external && config.id === process.env.BAMBU_STUDIO_CAMERA_PRINTER) {
      // optional operator override: a trusted local capture command for this printer
      if (!path.isAbsolute(external)) return null;
      const capture = await run(external, [out], 12000, {
        ...process.env, BAMBU_CAMERA_HOST: config.host, BAMBU_CAMERA_EXPECTED_SERIAL: config.serialNumber ?? "",
      });
      ok = capture.code === 0;
      source = "your capture command";
    } else {
      ok = await nativeAgentFrame(config, out, timeoutMs);
      if (ok) source = "native cloud video";
      if (!ok) {
        // only answers when the printer has LAN Only Liveview enabled; verifies the printer before sending the access code
        const lan = await runFfmpegHelper("lan_camera.py", [out], 20000, {
          ...process.env, BAMBU_CAMERA_HOST: config.host, BAMBU_CAMERA_EXPECTED_SERIAL: config.serialNumber,
          BAMBU_ACCESS_CODE: config.accessCode, BAMBU_PRINTER_CA: printerCaFiles().join(path.delimiter),
        });
        ok = lan.code === 0;
        if (ok) source = "LAN Only Liveview stream";
        const refused = /Printer certificate refused: ([^\r\n]*)/.exec(lan.err);
        if (refused) liveFrameNotes.set(config.id, `LAN Only Liveview refused the printer's certificate (${refused[1].slice(0, 200)}); BAMBU_TLS_INSECURE=1 skips verification, only on a network you trust.`);
      }
    }
    if (!ok || !fs.existsSync(out)) return null;
    const frame = fs.lstatSync(out);
    if (!frame.isFile() || frame.size < 100 || frame.size > 8 * 1024 * 1024) return null;
    const bytes = fs.readFileSync(out);
    if (bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return null;
    const image: Content = { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" };
    if (source) frameSources.set(image, source);
    return image;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


// The printer's own build-plate check (xcam.buildplate_marker_detector) stops a print when no plate is fitted.
// Its report can't say whether a plate is there (device.plate reads the same with and without one, #66).
export function plateCheckState(status: any): "on" | "off" | "unknown" {
  const v = status?.xcam?.buildplate_marker_detector;
  return v === true ? "on" : v === false ? "off" : "unknown";
}
const plateCheckOff = "The printer's own build-plate check is off, so nothing stops a print on a bare bed: confirm in a live frame that a build plate is fitted.";
const plateLook = "Also check a build plate is fitted: a bare heatbed can look like a smooth black plate, but shows printed calibration markers and warning text that a plate covers. If you can see them, the plate is missing.";

export function registerCloudTools(server: McpServer, fleet: FleetManager, recipes = new PrintRecipes(), liveFrame = captureLiveFrame,
    motionAgent: () => MotionAgent | undefined = getCloudAgent,
    printAgent: () => (MotionAgent & { setAccessCode(code: string): void }) | undefined = getCloudAgent,
    previewFrame = capturePreview, state: CloudState = newCloudState()): void {
  const { previews, viewHeights, uncertainHome, lastWatch } = state;
  const remainingGrams = z.number().finite().nonnegative().optional().describe("Measured or estimated net filament grams remaining on the explicitly selected spool (exclude spool weight)");
  const trayIndex = z.number().int().min(0).max(15);
  const mappingParam = amsMappingInput.describe("Multi-colour plates: project filament number (1-based, as in Bambu Studio) -> AMS tray index (0 = A1, 4 = B1 ... 15 = D4), one entry per filament the plate uses, e.g. {\"2\": 9, \"5\": 3}. Omit on preflight_print for suggestions.");
  const plateIndex = z.number().int().min(1).safe();
  const errorResult = (error: unknown) => ({ ...text(error instanceof Error ? error.message : "Could not prepare print."), isError: true });
  // print_file results carry structuredContent.print_outcome (see PrintOutcome); clients branch on that
  const outcomeResult = (print_outcome: PrintOutcome, message: string, isError: boolean) =>
    ({ ...text(message), structuredContent: { print_outcome }, isError });

  // print_file only accepts a preview_id that preflight_print/prepare_reprint issued for this exact file,
  // printer, plate and trays, within PREVIEW_TTL_MS, once. Nothing prints that was not sliced and shown first,
  // whatever the client's approval settings.
  const PREVIEW_TTL_MS = 10 * 60 * 1000;
  const issuePreview = async (file: string, printer: string, plate: number, selection: string) => {
    const now = Date.now();
    for (const [k, v] of previews) if (v.expires <= now) previews.delete(k);
    const id = randomUUID();
    previews.set(id, { file, sha256: await fileSha256(file), printer, plate, selection, expires: now + PREVIEW_TTL_MS });
    return id;
  };

  async function withPlateImage(summary: string, abs: string, plate: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bambu-preflight-"));
    try {
      const png = path.join(dir, "plate.png");
      // no Python only costs the preview, not the summary
      const rendered = await Promise.resolve().then(() => run(pythonBin(), [path.join(ROOT, "scripts", "render_plate.py"), abs, png, "--plate", String(plate)], 120000)).catch(() => ({ code: 1 }));
      if (rendered.code !== 0 || !fs.existsSync(png)) return text(`${summary}\nPreview image unavailable. Verify the plate visually in Bambu Studio.`);
      return { content: [...text(summary).content, imageFile(png)] };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function preflight(args: { file: string; printer?: string; plate?: number; ams_slot?: number; ams_mapping?: AmsMappingInput; remaining_g?: number },
    saved?: { name: string; original: string; sha256: string; ams_slot: number }) {
    const { file, printer, plate = 1, ams_slot, ams_mapping, remaining_g } = args;
    if (ams_mapping && ams_slot !== undefined) throw new Error("Use ams_slot for a single-filament plate or ams_mapping for several, not both.");
    if (ams_mapping && remaining_g !== undefined) throw new Error("remaining_g compares one spool. Omit it with ams_mapping.");
    if (remaining_g !== undefined && ams_slot === undefined) throw new Error("Select an explicit AMS tray before entering spool weight.");
    const abs = path.resolve(file);
    const info = await inspectSlice(abs, plate);
    const used = usedFilaments(info);
    if (ams_mapping || !onlyFilamentOne(used)) {
      if (ams_slot !== undefined) requireSingleFilament(info);
      return multiPreflight(abs, plate, info, printer, ams_mapping);
    }
    const conn = one(fleet, printer);
    const status = await conn.mqtt.requestStatus().catch(() => undefined);
    const check = assessFilament(info, status, ams_slot, remaining_g);
    const weight = check.estimate === undefined ? "Slicer weight estimate unavailable."
      : `Estimated filament: ${check.estimate} g.`;
    const supply = check.estimate === undefined || remaining_g === undefined ? "Enough filament: unknown."
      : check.shortage ? `Estimated shortage: ${remaining_g} g available. Swap or refill the spool before sending.`
      : `${remaining_g} g available by your estimate. Allow extra for waste and measurement error.`;
    const reviewable = !(check.slot === undefined || check.shortage || check.mismatch);
    // a tray the user picked explicitly can still be sent after they have checked the warning shown here
    const preview_id = check.slot !== undefined && (reviewable || ams_slot !== undefined)
      ? await issuePreview(abs, conn.config.id, plate, selectionKey(check.slot, undefined)) : undefined;
    const summary = [
      ...(saved ? [`Recipe: ${saved.name} · previous tray: ${slotLabel(saved.ams_slot)} (rechecked below)`] : []),
      `File: ${saved?.original ?? path.basename(abs)} · plate ${plate}`,
      `Printer: ${conn.config.name} (${conn.config.id})`,
      `Slice: ${info.model_id || "model not declared"} · ${check.expected ?? "material unknown"} · ${check.expectedColor ?? "colour unknown"}`,
      ...(check.slot === undefined ? [] : [`${ams_slot === undefined ? "Suggested" : "Selected"} tray: ${slotLabel(check.slot)} (index ${check.slot}) · reported ${check.tray?.material ?? "unknown material"} · ${check.tray?.color ?? "unknown colour"}`]),
      check.guidance, weight, supply, ...(plateCheckState(status) === "off" ? [plateCheckOff] : []),
      "Nothing was uploaded or started. Confirm the tray, physical spool and clear bed before sending.",
      ...(!reviewable ? [] : [`Review these print options: ${JSON.stringify({ file: abs, printer: conn.config.id, plate, ams_slot: check.slot, preview_id, ...(saved ? { expected_sha256: saved.sha256, name: saved.name } : {}) })}`,
        "The preview_id works once, for these exact options, for 10 minutes."]),
      ...(reviewable || !preview_id ? [] : [`Only after checking the warning above with the user: preview_id ${preview_id} (once, these exact options, 10 minutes).`]),
    ].join("\n");
    return withPlateImage(summary, abs, plate);
  }

  /** A plate with several filaments (or one that is not filament 1): one tray per used filament. */
  async function multiPreflight(abs: string, plate: number, info: SliceInfo, printer?: string, ams_mapping?: AmsMappingInput) {
    const filaments = info.filaments ?? [];
    const count = info.filament_count ?? 0;
    const explicit = ams_mapping ? resolveMapping(ams_mapping, usedFilaments(info), count) : undefined;
    const conn = one(fleet, printer);
    const status = await conn.mqtt.requestStatus().catch(() => undefined);
    const checks = filaments.map((f) => ({ f, check: assessFilament(
      { filament_type: f.type, filament_color: f.color, estimated_g: f.used_g }, status, explicit?.get(f.id)) }));
    const complete = checks.every(({ check }) => check.slot !== undefined);
    const mapping: AmsMapping | undefined = complete ? new Map(checks.map(({ f, check }) => [f.id, check.slot!])) : undefined;
    const reviewable = complete && !checks.some(({ check }) => check.mismatch);
    const preview_id = mapping && (reviewable || explicit)
      ? await issuePreview(abs, conn.config.id, plate, selectionKey(undefined, mapping)) : undefined;
    const grams = checks.reduce((sum, { check }) => sum + (check.estimate ?? 0), 0);
    const shown = mapping && mappingObject(mapping);
    const summary = [
      `File: ${path.basename(abs)} · plate ${plate}`,
      `Printer: ${conn.config.name} (${conn.config.id})`,
      `Slice: ${info.model_id || "model not declared"} · uses filament ${filaments.map((f) => f.id).join(", ")} of ${count} in the project`,
      ...checks.map(({ f, check }) => `Filament ${f.id}: ${check.expected ?? "material unknown"} · ${check.expectedColor ?? "colour unknown"} · ${
        check.estimate === undefined ? "weight unknown" : `${check.estimate} g`} -> ${check.slot === undefined ? "no tray"
        : `${explicit ? "selected" : "suggested"} tray ${slotLabel(check.slot)} (index ${check.slot}) · reported ${check.tray?.material ?? "unknown material"} · ${check.tray?.color ?? "unknown colour"}`}. ${check.guidance}`),
      shown ? `AMS mapping (filament -> tray): ${Object.entries(shown).map(([id, tray]) => `${id} -> ${slotLabel(tray)}`).join(", ")}`
        : `Choose a tray for every filament with ams_mapping, e.g. ${JSON.stringify(Object.fromEntries(filaments.map((f) => [f.id, "<tray>"])))}.`,
      grams > 0 ? `Estimated filament: ${Math.round(grams * 100) / 100} g in total. Enough filament: unknown.` : "Slicer weight estimate unavailable.",
      ...(plateCheckState(status) === "off" ? [plateCheckOff] : []),
      "Nothing was uploaded or started. Confirm each tray, physical spool and clear bed before sending.",
      ...(!reviewable ? [] : [`Review these print options: ${JSON.stringify({ file: abs, printer: conn.config.id, plate, ams_mapping: shown, preview_id })}`,
        "The preview_id works once, for these exact options, for 10 minutes."]),
      ...(reviewable || !preview_id ? [] : [`Only after checking the warning above with the user: preview_id ${preview_id} (once, these exact options, 10 minutes).`]),
    ].join("\n");
    return withPlateImage(summary, abs, plate);
  }

  // ---------------------------------------------------------------- slicing & preview
  server.tool(
    "slice_for_print",
    "Slice STL/3MF/STEP models with the Bambu Studio command line using saved presets (machine.json, process.json, filament.json in ~/.bambu-mcp/presets). Parts are auto-arranged (if they don't fit, extra plates are made; say so before printing) unless arrange is false. Returns the sliced .3mf, print time, filament grams and a toolpath preview image.",
    {
      files: z.array(z.string()).optional().describe("Absolute paths of models (repeat a path for copies). Use this or parts."),
      parts: z.array(z.object({
        file: z.string().describe("Absolute path of an STL"),
        ams_slot: z.number().int().min(0).max(15).describe("AMS tray this part prints from (0 = A1 ... 15 = D4)"),
        object: z.string().optional().describe("Parts with the same object name print as one object, e.g. a lid and the " +
          "letters inlaid in it. Use it for parts that touch; separate touching objects fail the slicer's conflict check."),
      })).min(1).optional().describe("Multi-colour model: one STL per colour, exported in register (same origin), each " +
        "printed from its own AMS tray, e.g. a black body and its white inlay. List the body first: the first layer prints in parts order, so brims take its colour. Parts keep their positions relative to each " +
        "other and are centred on the bed as one model. Returns the ams_mapping to pass to preflight_print and print_file."),
      name: z.string().optional().describe("Output name, e.g. bracket.3mf (default: first file's name)"),
      out_dir: z.string().optional().describe("Output folder (default ~/.bambu-mcp/work/<name>)"),
      brim_width_mm: z.number().min(0).max(20).optional().describe("Outer brim width in mm, 0 = none (default: preset)"),
      overrides: z.record(z.string(), z.string()).optional().describe("Extra process settings to override, e.g. {\"sparse_infill_density\":\"25%\",\"wall_loops\":\"4\"}. Only keys already in the process preset."),
      ams_slot: z.number().int().min(0).max(15).optional().describe("Slice with the colour of this AMS tray (0 = A1 ... 15 = D4), " +
        "read live from the printer, so the preview and preflight match the spool. Default: the filament preset's colour."),
      printer: z.string().optional().describe("Printer to read ams_slot from (omit if only one)"),
      arrange: z.boolean().optional().describe("Default true: auto-arrange every part (may spill onto a second plate). " +
        "false keeps a hand-made layout: pass one STL/3MF with all parts already placed; the group is centred on the bed."),
    },
    async ({ files = [], parts, name, out_dir, brim_width_mm, overrides, arrange, ams_slot, printer }) => {
      for (const f of ["machine.json", "process.json", "filament.json"]) {
        if (!fs.existsSync(path.join(PRESET_DIR, f))) return text(`Missing preset ${path.join(PRESET_DIR, f)}. See README: Presets.`);
      }
      try {
        const m = JSON.parse(fs.readFileSync(path.join(PRESET_DIR, "machine.json"), "utf8"));
        const g = String(m.machine_start_gcode || "");
        if (String(m.printer_model || "").startsWith("Bambu Lab") && !isBambuStartGcode(g)) {
          return text("machine.json has no Bambu start G-code (exported by an older export-presets.py). Without it the " +
            "printer never loads filament and can fail Z homing. Re-run scripts/export-presets.py and slice again.");
        }
      } catch {
        return text(`Could not read ${path.join(PRESET_DIR, "machine.json")}. Re-run scripts/export-presets.py.`);
      }
      if (parts && files.length) return text("Use files or parts, not both.");
      if (!parts && !files.length) return text("Give files (models to arrange) or parts (one STL per colour).");
      if (parts && ams_slot !== undefined) return text("With parts, each part names its own ams_slot.");
      const base = (name || path.basename(parts ? parts[0].file : files[0])).replace(/\.(stl|3mf|step|stp|obj)$/i, "");
      let dir: string;
      try { dir = checkSliceOutDir(sliceOutDir(out_dir, base), PRESET_DIR); } catch (e: any) { return text(e.message); }
      fs.mkdirSync(dir, { recursive: true });
      let proc = path.join(PRESET_DIR, "process.json");
      if ((brim_width_mm !== undefined) || overrides || parts) {
        const p = JSON.parse(fs.readFileSync(proc, "utf8"));
        if (brim_width_mm !== undefined) {
          p.brim_type = brim_width_mm > 0 ? "outer_only" : "no_brim";
          p.brim_width = String(brim_width_mm);
        }
        if (parts) {
          // Lay the first layer down in parts order (filament 1 = the first part's tray). Otherwise the slicer may
          // start an object with its inlay colour and print that object's brim in it.
          p.first_layer_sequence_choice = "Customize";
          p.first_layer_print_sequence = [...new Set(parts.map((x) => x.ams_slot))].map((_, i) => String(i + 1));
        }
        const problem = overrides && checkOverrides(p, overrides);
        if (problem) return { content: [{ type: "text" as const, text: problem }] };
        Object.assign(p, overrides || {});
        proc = path.join(dir, "process.json");
        fs.writeFileSync(proc, JSON.stringify(p, null, 1));
      }
      let mappingNote = "";
      let partFilaments: string[] | undefined;
      if (parts) {
        const lost = parts.filter((p) => !fs.existsSync(p.file));
        if (lost.length) return text(`File not found: ${lost.map((p) => p.file).join(", ")}`);
        if (parts.some((p) => !/\.stl$/i.test(p.file))) return text("parts takes STL files (one per colour).");
        let conn: PrinterConnection;
        try { conn = one(fleet, printer); } catch (e: any) { return text(e.message); }
        const st: any = await conn.mqtt.requestStatus().catch(() => undefined);
        const slots = [...new Set(parts.map((p) => p.ams_slot))];
        const preset = JSON.parse(fs.readFileSync(path.join(PRESET_DIR, "filament.json"), "utf8"));
        const presetType = String([].concat(preset.filament_type ?? [])[0] ?? "").toUpperCase();
        const notes: string[] = [];
        partFilaments = [];
        for (const [i, slot] of slots.entries()) {
          const tray = (st?.ams?.ams ?? []).find((u: any) => Number(u.id) === Math.floor(slot / 4))
            ?.tray?.find((t: any) => Number(t.id) === slot % 4);
          const rgb = String(tray?.tray_color ?? "").match(/^([0-9a-f]{6})/i)?.[1];
          const trayType = String(tray?.tray_type ?? "").toUpperCase();
          const matched = await filamentForTray(tray, preset, dir, String(i + 1));
          const fil = { ...matched.fil, ...(rgb ? { filament_colour: [`#${rgb.toUpperCase()}`] } : {}) };
          const f = path.join(dir, `filament_${i + 1}.json`);
          fs.writeFileSync(f, JSON.stringify(fil, null, 1));
          notes.push(`Filament ${i + 1}: tray ${slotLabel(slot)} ${trayType || "unknown material"} ${rgb ? "#" + rgb.toUpperCase() : "(no colour reported)"}${matched.note}`);
          partFilaments.push(f);
        }
        let machine: any = {};
        try { machine = JSON.parse(fs.readFileSync(path.join(PRESET_DIR, "machine.json"), "utf8")); } catch {}
        let model: Buffer;
        try {
          model = multiPart3mf(parts.map((p) => ({ name: path.basename(p.file).replace(/\.stl$/i, ""), mesh: readStl(p.file),
            filament: slots.indexOf(p.ams_slot) + 1, object: p.object })), bedCentre(machine));
        } catch (e: any) { return text(e.message); }
        const input = path.join(dir, `${base}_parts.3mf`);
        fs.writeFileSync(input, model);
        files = [input];
        arrange = false;
        const mapping = Object.fromEntries(slots.map((slot, i) => [String(i + 1), slot]));
        mappingNote = `\n${notes.join("\n")}\nParts kept in register and centred on the bed. Print with ams_mapping ${JSON.stringify(mapping)}.`;
      }
      const missing = files.filter((f) => !fs.existsSync(f));
      if (missing.length) return text(`File not found: ${missing.join(", ")}`);
      // With the Flatpak slicer (a native one doesn't need this), the sandbox only sees the home folder. Copy
      // models from anywhere else (another drive, /tmp, the Flatpak's own sample models) next to the output first.
      const home = os.homedir() + path.sep;
      const staged = files.map((f) => {
        const abs = path.resolve(f);
        // ~/.local/share/flatpak (user-installed Flatpaks) is hidden from the sandbox even though it is in home
        if (abs.startsWith(home) && !abs.startsWith(path.join(home, ".local", "share", "flatpak") + path.sep)) return abs;
        const inDir = path.join(dir, "inputs");
        fs.mkdirSync(inDir, { recursive: true });
        const copy = path.join(inDir, path.basename(abs));
        fs.copyFileSync(abs, copy);
        return copy;
      });
      // Colour the slice like the chosen tray so previews and preflight compare like with like.
      let filamentFile = path.join(PRESET_DIR, "filament.json");
      let trayNote = "";
      if (ams_slot !== undefined) {
        let conn: PrinterConnection;
        try { conn = one(fleet, printer); } catch (e: any) { return text(e.message); }
        const st: any = await conn.mqtt.requestStatus().catch(() => undefined);
        const tray = (st?.ams?.ams ?? []).find((u: any) => Number(u.id) === Math.floor(ams_slot / 4))
          ?.tray?.find((t: any) => Number(t.id) === ams_slot % 4);
        const rgb = String(tray?.tray_color ?? "").match(/^([0-9a-f]{6})/i)?.[1];
        if (!rgb) return text(`Tray ${slotLabel(ams_slot)} reports no filament colour. Check the AMS or slice without ams_slot.`);
        const matched = await filamentForTray(tray, JSON.parse(fs.readFileSync(filamentFile, "utf8")), dir, "1");
        const fil = matched.fil;
        fil.filament_colour = [`#${rgb.toUpperCase()}`];
        filamentFile = path.join(dir, "filament.json");
        fs.writeFileSync(filamentFile, JSON.stringify(fil, null, 1));
        const trayType = String(tray?.tray_type ?? "").toUpperCase();
        trayNote = `\nColour from tray ${slotLabel(ams_slot)}: ${trayType || "unknown material"} #${rgb.toUpperCase()}${matched.note}.`;
      }
      const out3mf = `${base}.3mf`;
      try { fs.unlinkSync(path.join(dir, "result.json")); } catch {}
      const [slicerBin, slicerArgs] = slicerCommand(resolveStudio(), [
        "--load-settings", `${path.join(PRESET_DIR, "machine.json")};${proc}`,
        "--load-filaments", partFilaments ? partFilaments.join(";") : filamentFile,
        "--arrange", arrange === false ? "0" : "1", "--orient", "0", "--slice", "0",
        "--export-3mf", out3mf, "--outputdir", dir, ...staged,
      ]);
      const r = await run(slicerBin, slicerArgs, 20 * 60 * 1000);
      let summary: string;
      try {
        const res = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
        const plates = (res.sliced_plates || []).map((pl: any) =>
          `plate ${pl.id}: ${Math.round(pl.main_predication / 60)} min, ${(pl.filaments ?? []).reduce((g: number, f: any) => g + (f.total_used_g ?? 0), 0).toFixed(1)} g` +
          ((pl.filaments ?? []).length > 1 ? ` (${pl.filaments.map((f: any) => `filament ${f.id}: ${(f.total_used_g ?? 0).toFixed(1)} g`).join(", ")})` : ""));
        summary = `${res.error_string}\n${plates.join("\n")}`;
        if (plates.length > 1) summary += `\nThe parts did not fit on one plate (${plates.length} plates). To keep them together, lay them out yourself in one STL/3MF and slice with arrange: false.`;
        if (res.return_code !== 0) return text(`Slicing failed: ${res.error_string}`);
      } catch {
        return text(`Slicing failed (exit ${r.code}).\n${(r.err || r.out).slice(-1500)}`);
      }
      const file = path.join(dir, out3mf);
      const png = path.join(dir, `${base}_preview.png`);
      // no Python only costs the preview, not the finished slice
      const pr = await Promise.resolve().then(() => run(pythonBin(), [path.join(ROOT, "scripts", "render_plate.py"), file, png], 120000)).catch(() => ({ code: 1 }));
      const content: Content[] = [{ type: "text", text: `Sliced: ${file}\n${summary}${trayNote}${mappingNote}` }];
      if (pr.code === 0 && fs.existsSync(png)) content.push(imageFile(png));
      return { content };
    },
  );

  server.tool(
    "preview_plate",
    "Render the toolpaths of a sliced .3mf plate as an image (isometric or top view, coloured by height) so the plate layout, orientation and brim can be checked before printing.",
    {
      file: z.string().describe("Absolute path of a sliced .3mf"),
      plate: z.number().int().min(1).optional(),
      view: z.enum(["iso", "top"]).optional(),
    },
    async ({ file, plate, view }) => {
      const png = path.join(os.tmpdir(), `bambu_preview_${Date.now()}.png`);
      const r = await run(pythonBin(), [path.join(ROOT, "scripts", "render_plate.py"), path.resolve(file), png,
        "--plate", String(plate || 1), "--view", view || "iso"], 120000);
      if (r.code !== 0) return text(`Preview failed: ${r.out || r.err}`);
      return { content: [{ type: "text", text: r.out.trim() }, imageFile(png)] as Content[] };
    },
  );

  server.tool(
    "preflight_print",
    "Read-only preview of a sliced 3MF plate. For each filament the plate uses, suggest an AMS tray only when material and colour match uniquely, or check the trays you chose (ams_slot for a plate that uses filament 1 only, ams_mapping for any other plate). Optionally compare slicer grams to your spool estimate (single tray only). No upload or print.",
    {
      file: z.string().describe("Path to a sliced 3MF"),
      printer: z.string().optional().describe("Printer ID (omit if only one)"),
      plate: plateIndex.optional(),
      ams_slot: trayIndex.optional().describe("Choose an explicit tray or omit for a suggestion (0 = A1, 1 = A2)"),
      ams_mapping: mappingParam.optional(),
      remaining_g: remainingGrams,
    },
    (args) => preflight(args).catch(errorResult),
  );

  server.tool("save_print_recipe", "Save a private local copy of one sliced 3MF with its embedded slice settings, plate, printer ID and previously selected tray. Does not print or replace an existing recipe.", {
    name: recipeName.describe("Unique name, e.g. hooks-v1"), file: z.string(), printer: z.string().optional(),
    plate: plateIndex.optional(), ams_slot: trayIndex,
  }, async ({ name, file, printer, plate = 1, ams_slot }) => {
    try {
      await recipes.save(name, path.resolve(file), { printer: one(fleet, printer).config.id, plate, ams_slot }, async (saved, p) => {
        if (!onlyFilamentOne(usedFilaments(await inspectSlice(saved, p)))) throw new Error("Recipes support plates that use filament 1 only.");
      });
      return text(`Saved ${name} locally. Use prepare_reprint to check the file and current spool. Nothing was sent to print.`);
    } catch (error) { return errorResult(error); }
  });

  server.tool("list_print_recipes", "List names of locally saved print recipes.", {}, async () => {
    try {
      const names = await recipes.list();
      return text(names.length ? names.join("\n") : "No print recipes saved yet.");
    } catch (error) { return errorResult(error); }
  });

  server.tool("prepare_reprint", "Verify the saved 3MF, preview the saved plate and recheck the current spool. Does not automatically reuse the old tray or send a print.", {
    name: recipeName, ams_slot: trayIndex.optional(), remaining_g: remainingGrams,
  }, async ({ name, ams_slot, remaining_g }) => {
    try {
      const saved = await recipes.load(name);
      return await preflight({ file: saved.file, plate: saved.plate, printer: saved.printer, ams_slot, remaining_g }, { ...saved, name });
    } catch (error) { return errorResult(error); }
  });

  // ---------------------------------------------------------------- printing (cloud mode)
  server.tool(
    "print_file",
    "Submit one sliced .3mf plate to a Bambu printer in cloud mode: ams_slot for a plate that uses filament 1 only, ams_mapping (a tray for every filament the plate uses) for multi-colour plates. Requires the preview_id from preflight_print (or prepare_reprint) for the same file, printer, plate and trays; it works once and expires after 10 minutes. Confirm the selection and a clear bed with the user first. Returns structuredContent.print_outcome: not_sent (nothing reached the printer, safe to fix and retry), rejected (Bambu refused it, retrying the same way won't help), submitted (sent, start not seen yet), started (a fresh report shows the job preparing or running) or unknown (it may have reached the printer: check get_status before sending again). Branch on print_outcome, not on the message. Stop via Handy or the printer screen.",
    {
      file: z.string().describe("Absolute path of a sliced .3mf (from slice_for_print)"),
      printer: z.string().optional().describe("Printer ID (omit if only one)"),
      ams_slot: z.number().int().min(0).max(15).optional().describe("AMS tray index for filament 1: 0 = A1, 1 = A2 ... (default 0)"),
      ams_mapping: mappingParam.optional(),
      plate: z.number().int().min(1).optional(),
      bed_leveling: z.boolean().optional().describe("Default true"),
      timelapse: z.boolean().optional().describe("Default false"),
      name: z.string().optional().describe("Job name in the app/history (default: file name); no quotes, backslashes or control characters"),
      expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Use the fingerprint returned by prepare_reprint"),
      preview_id: z.string().describe("preview_id returned by preflight_print or prepare_reprint for these exact options"),
    },
    async ({ file, printer, ams_slot, ams_mapping, plate, bed_leveling, timelapse, name, expected_sha256, preview_id }) => {
      const abs = path.resolve(file);
      let arrays: ReturnType<typeof mappingArrays> | undefined;
      let job: string;
      try {
        job = jobName(name, abs);
        const info = await inspectSlice(abs, plate ?? 1);
        const mapping = plateMapping(info, ams_slot, ams_mapping);
        if (expected_sha256 && await fileSha256(abs) !== expected_sha256) throw new Error("The print file changed after the recipe preview. Nothing was submitted.");
        const shown = typeof preview_id === "string" ? previews.get(preview_id) : undefined;
        if (shown) previews.delete(preview_id);  // single use, even if the checks below fail
        if (!shown || shown.expires <= Date.now()) {
          throw new Error("Run preflight_print first and pass its preview_id (it works once and expires after 10 minutes). Nothing was submitted.");
        }
        const target = one(fleet, printer).config.id;
        if (shown.file !== abs || shown.printer !== target || shown.plate !== (plate ?? 1) || shown.selection !== selectionKey(ams_slot, mapping)) {
          throw new Error("These options differ from the preview (file, printer, plate or trays). Run preflight_print again. Nothing was submitted.");
        }
        if (await fileSha256(abs) !== shown.sha256) throw new Error("The print file changed after the preview. Run preflight_print again. Nothing was submitted.");
        arrays = mapping && mappingArrays(mapping, info.filament_count ?? 0);
      } catch (error) { return outcomeResult("not_sent", error instanceof Error ? error.message : "Could not prepare print.", true); }
      const agent = printAgent();
      if (!agent) return outcomeResult("not_sent", "Cloud agent unavailable. Check the agent build, Studio networking plugin and platform setup in the README. Nothing was submitted.", true);
      const conn = one(fleet, printer);
      // Fresh state decides the route (see print-route.ts).
      const state = await conn.mqtt.requestStatus().catch(() => undefined);
      if (!state?.gcode_state) return outcomeResult("not_sent", "Could not read the printer's current state. Check get_status and try again. Nothing was submitted.", true);
      const route = printRoute(state, conn.mqtt.viaCloud,
        modelPrintsWithoutSd(inspectionProfile(conn.config.serialNumber).model_id, envPath("BAMBU_STUDIO_RESOURCES")));
      if ("error" in route) return outcomeResult("not_sent", route.error, true);
      agent.setAccessCode(conn.config.accessCode);
      let r;
      try {
        r = await agent.call("print", {
          dev: conn.config.serialNumber, ip: conn.config.host, file: abs, emmc: route.emmc, cloud: route.cloud,
          slot: ams_slot ?? 0, plate: plate ?? 1, level: bed_leveling !== false, timelapse: !!timelapse,
          // multi-colour: the agent passes these to the plugin as PrintParams.ams_mapping / ams_mapping2
          ...(arrays ? { ams_mapping: JSON.stringify(arrays.ams_mapping), ams_mapping2: JSON.stringify(arrays.ams_mapping2) } : {}),
          name: job,  // the only free text, sent last
        }, 15 * 60 * 1000);
      } catch (error) {
        if (error instanceof CloudAgentStartupError) return outcomeResult("not_sent", `${error.message} No print was submitted by this call.`, true);
        r = { ok: false };
      }
      const result = describePrintResult(job, r);
      if (result.outcome !== "submitted") return outcomeResult(result.outcome, result.message, result.failed);
      // Watch fresh reports for up to ~90 s so the client learns whether the job actually started.
      for (let i = 0; i < 9; i++) {
        await new Promise((res) => setTimeout(res, startPollMs));
        const s = await conn.mqtt?.requestStatus?.().catch(() => undefined);
        if (s && jobStarted(s, job)) {
          return outcomeResult("started", `Print job '${job}' started: the printer reports ${String((s as any).gcode_state).toLowerCase()}.`, false);
        }
      }
      return outcomeResult("submitted", result.message, false);
    },
  );

  server.tool(
    "print_history",
    "List recent print jobs for a printer from Bambu Cloud (name, status, time, weight) with plate thumbnails.",
    {
      printer: z.string().optional(),
      limit: z.number().int().min(1).max(30).optional().describe("Default 5"),
      images: z.boolean().optional().describe("Include plate thumbnails (default true)"),
    },
    async ({ printer, limit, images }) => {
      const agent = getCloudAgent();
      if (!agent) return text("Cloud agent unavailable.");
      const conn = one(fleet, printer);
      const r = await agent.call("tasks", { dev: conn.config.serialNumber, limit: limit ?? 5 });
      if (!r.ok) return text(`Could not read history: ${r.error || r.rc}`);
      const body = JSON.parse(r.body || "{}");
      // Observed on an X1 (cloud mode): 4 while a job runs (it becomes 2 when it finishes), 3 for jobs stopped
      // from the printer, the app or this server. 1 has not been seen.
      const status: Record<number, string> = { 1: "status 1", 2: "finished", 3: "failed or stopped", 4: "in progress" };
      const content: Content[] = [];
      const lines = (body.hits || []).map((h: any, i: number) =>
        `${i + 1}. ${h.title}: ${status[h.status] || "status " + h.status}, ${h.startTime || ""}, ` +
        `${Math.round((h.costTime || 0) / 60)} min, ${h.weight ?? "?"} g` + (h.mode ? `, ${h.mode}` : ""));
      content.push({ type: "text", text: `${body.total ?? lines.length} jobs in history. Latest:\n${lines.join("\n")}` });
      if (images !== false) {
        for (const h of (body.hits || []).slice(0, 4)) {
          const img = h.cover ? await imageUrl(h.cover) : null;
          if (img) content.push(img);
        }
      }
      return { content };
    },
  );

  // ---------------------------------------------------------------- camera
const inspectionInProgress = new Set<string>();
  server.registerTool("bed_inspection_capabilities", {
    description: "Read-only model and bed-inspection capabilities. A candidate axis describes mechanics, not permission to move. Camera setup is not proof that a live feed is available.",
    inputSchema: { printer: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ printer }) => {
    const { config, mqtt } = one(fleet, printer);
    const { supervised_home_candidate, ...profile } = inspectionProfile(config.serialNumber);
    const externalCamera = path.isAbsolute(process.env.BAMBU_STUDIO_CAMERA_CAPTURE ?? "") && process.env.BAMBU_STUDIO_CAMERA_PRINTER === config.id;
    // "native": Bambu's camera tunnel through the bundled agent (no Studio app); availability is only known per capture
    const capabilities = { ...profile, camera_source: externalCamera ? "external_adapter" : getCloudAgent() ? "native" : "lan_liveview_only",
      supervised_home: !supervised_home_candidate ? "unsupported" : !motionAgent() ? "not_available"
        : mqtt.supportsMqttHoming(await mqtt.requestInspectionStatus().catch(() => null)) ? "native" : "not_available" };
    return { ...text(JSON.stringify(capabilities)), structuredContent: capabilities };
  });
  server.registerTool("home_and_inspect_bed", {
    description: "Supervised bed inspection on a CoreXY printer with a validated profile (X1 so far). With the operator confirming the chamber and travel path are clear NOW, homes the axes if needed (Bambu's own signed homing command, verified from fresh telemetry), lowers the bed so the toolhead no longer hides the plate (or, after a print has dropped the bed to the bottom, steps it up with view_height_mm so you can watch for tall objects), then returns a live frame. Never moves the bed closer than that, never starts a print, and never declares the bed clear. Use check_bed_clear for read-only inspection.",
    inputSchema: {
      printer: z.string().optional(),
      operator_confirmed_safe_to_home: z.literal(true),
      lower_bed_mm: z.number().min(0).max(60).default(30).describe("Lower the bed this far after homing (away from the nozzle) so the toolhead stops hiding the plate. 0 = no move."),
      view_height_mm: z.number().min(40).max(240).optional().describe("Instead of lower_bed_mm: move the bed up to this gap below the nozzle, for when a finished print has dropped the bed " +
        "to the bottom and the camera can't see the plate. Step it: start at 150, then at most 50 mm closer per call (150, 100, 60 on an X1). " +
        "Look at every frame: if anything on the plate could reach the nozzle at the next step, stop there."),
    },
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
  }, async ({ printer, operator_confirmed_safe_to_home, lower_bed_mm, view_height_mm }) => {
    const { config, mqtt } = one(fleet, printer);
    const result = (home: string, message: string, image: Content | null = null, bed = "not_moved") => ({
      structuredContent: { home, bed, bed_clearance: "unknown", evidence: image?.type === "image" ? "live_frame" : "unavailable" },
      content: image?.type === "image" ? [...text(message).content, image] : text(message).content,
    });
    if (!inspectionProfile(config.serialNumber).supervised_home_candidate) {
      return result("not_requested", "No validated homing profile for this printer model. Use check_bed_clear for live, read-only inspection. No motion requested.");
    }
    const agent = motionAgent();
    if (!operator_confirmed_safe_to_home || !agent) {
      return result("not_requested", "This printer does not advertise Bambu's MQTT homing, or the cloud agent is unavailable. No motion requested.");
    }
    if (inspectionInProgress.has(config.id) || uncertainHome.has(config.id)) {
      return result("blocked", "An inspection is running or a previous move was not verified. Check the printer physically before restarting the server. No motion requested.");
    }
    inspectionInProgress.add(config.id);
    try {
      const safeState = async () => {
        const since = Date.now();
        const s = await mqtt.requestInspectionStatus().catch(() => null);
        if (!s || !s._cached_at) return null;
        const at = Date.parse(s._cached_at);
        if (!Number.isFinite(at) || at < since || at > Date.now() || Date.now() - at > 5000 ||
            !["IDLE", "FINISH"].includes(s.gcode_state ?? "") || s.print_error !== 0 ||
            s.nozzle_target_temper !== 0 || s.bed_target_temper !== 0 ||
            !Number.isInteger(s.home_flag)) return null;
        return s;
      };
      const allHomed = (s: any) => (Number(s.home_flag) & 7) === 7;
      const before = await safeState();
      if (!before) return result("not_requested", "No fresh idle status with heaters off. No motion requested.");
      if (!mqtt.supportsMqttHoming(before)) return result("not_requested", "This printer does not advertise Bambu's MQTT homing. No motion requested.");
      const wasHomed = allHomed(before);
      if (!wasHomed) {
        // slow preparation first, so the last safety check sits right before the command
        await (mqtt as any).installSigningTrust?.().catch(() => undefined);
        const dispatch = await safeState();
        if (!dispatch || allHomed(dispatch)) return result("not_requested", "Printer state changed before dispatch. No motion requested.");
        uncertainHome.add(config.id);
        const reply = await mqtt.homeAxes().catch(() => null);
        if (String(reply?.result ?? "").toLowerCase() !== "success") {
          return result("unverified", "The printer did not accept the home command; it may still have moved. Check the printer; do not retry automatically.");
        }
        let verified = false;
        const deadline = Date.now() + 60000;  // an X1 reported X/Y after ~8 s and Z after ~22 s
        while (!verified && Date.now() < deadline) {
          const s = await safeState();
          if (s && allHomed(s)) verified = true;
          else await new Promise((r) => setTimeout(r, 1500));
        }
        if (!verified) return result("unverified", "Fresh telemetry did not confirm X, Y and Z homed within 60 s. Check the printer physically; do not retry automatically.");
        uncertainHome.delete(config.id);
      }
      let bed = "not_moved";
      if (view_height_mm !== undefined) {
        const s0 = await safeState();
        if (!s0 || !allHomed(s0)) return result(wasHomed ? "already_homed" : "verified", "Printer state changed after homing; the bed was not moved.");
        // Step down from the top: each call may bring the bed at most 50 mm closer than the last commanded height
        // (first call: 150 mm or more), so the agent sees every stage and stops if anything tall is on the plate.
        const last = viewHeights.get(config.id) ?? 200;
        if (view_height_mm < last - 50) {
          return result(wasHomed ? "already_homed" : "verified", `Step the bed up gradually: next view_height_mm must be at least ${last - 50} mm. Inspect each frame and stop if anything on the plate could reach the nozzle. The bed was not moved.`);
        }
        const uid = await agent.call("user_id", {}, 20000).then((r: any) => String(r?.user_id ?? "")).catch(() => "");
        uncertainHome.add(config.id);
        if (!await bedToHeight(agent, config.serialNumber!, view_height_mm, uid)) {
          return result(wasHomed ? "already_homed" : "verified", "The printer did not acknowledge the bed move; it may still have moved. Check the printer; do not retry automatically.", null, "unverified");
        }
        uncertainHome.delete(config.id);
        viewHeights.set(config.id, view_height_mm);
        bed = "at_view_height";
        await new Promise((r) => setTimeout(r, 15000));  // up to ~200 mm at F900
      } else if (lower_bed_mm > 0) {
        viewHeights.delete(config.id);
        const uid = await agent.call("user_id", {}, 20000).then((r: any) => String(r?.user_id ?? "")).catch(() => "");
        const s = await safeState();
        if (!s || !allHomed(s)) return result(wasHomed ? "already_homed" : "verified", "Printer state changed after homing; the bed was not lowered.");
        uncertainHome.add(config.id);
        const lowered = await lowerBed(agent, config.serialNumber!, lower_bed_mm, uid);
        if (!lowered) return result(wasHomed ? "already_homed" : "verified", "The printer did not acknowledge the bed move; it may still have moved. Check the printer; do not retry automatically.", null, "unverified");
        uncertainHome.delete(config.id);
        bed = "lowered";
        await new Promise((r) => setTimeout(r, Math.min(15000, 2000 + lower_bed_mm * 150)));  // F900 = 15 mm/s
      }
      const image = await liveFrame(config).catch(() => null);
      const summary = (wasHomed ? "Axes already reported homed." : "Fresh telemetry confirmed X, Y and Z homed.") +
        (bed === "lowered" ? ` The printer acknowledged lowering the bed ${lower_bed_mm} mm.` : "") +
        (bed === "at_view_height" ? ` The printer acknowledged moving the bed to ${view_height_mm} mm below the nozzle.` : "");
      const cmp = bed === "at_view_height" ? await compareWithReference(config.id, view_height_mm, image) : null;
      const out = result(wasHomed ? "already_homed" : "verified", image?.type === "image"
        ? `${summary} Inspect the live frame. If any usable area is hidden, bed clearance remains unknown. This is not permission to print.${cmp?.note ?? ""}`
        : `${summary} No fresh frame is available; bed clearance remains unknown.`, image, bed);
      if (cmp) { out.content.push(...cmp.content); (out.structuredContent as any).reference_check = cmp.check; }
      return out;
    } finally {
      inspectionInProgress.delete(config.id);
    }
  });

  server.registerTool("check_bed_clear", {
    description: "Read-only pre-print camera check. Returns a live frame, never a recording or permission to print, plus whether the printer's own build-plate check is on. Look for a missing build plate as well as objects. Does not move the bed, change settings, or start a print.",
    inputSchema: {
      printer: z.string().optional(),
      view_height_mm: z.number().min(40).max(240).optional().describe("Bed height (gap below the nozzle) to compare against a saved empty-plate reference. Default: the last view_height_mm this server moved the bed to."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ printer, view_height_mm }) => {
    const { config, mqtt } = one(fleet, printer);
    const image = await liveFrame(config).catch(() => null);
    const printer_plate_check = plateCheckState(await mqtt?.requestStatus?.().catch(() => undefined));
    const evidence = image?.type === "image" ? "live_frame" : "unavailable";
    const message = (evidence === "live_frame"
      ? "Bed clearance is not confirmed. Inspect the whole plate. If any part is hidden, leave clearance unknown and check in person. A clear-looking frame is advisory, not authorization to print. " + plateLook
      : "Bed clearance unknown: no live camera frame available. Previous recordings are not used. Ask for physical confirmation.") +
      (printer_plate_check === "off" ? " " + plateCheckOff : "");
    const cmp = await compareWithReference(config.id, view_height_mm ?? viewHeights.get(config.id), image);
    return {
      // plate is only ever "unknown" here: a frame can show a plate is missing, never prove one is fitted
      structuredContent: { bed_clearance: "unknown", evidence, plate: "unknown", printer_plate_check, ...(frameSource(image) ? { frame_source: frameSource(image) } : {}), ...(cmp ? { reference_check: cmp.check } : {}) },
      content: image?.type === "image" ? [...text(message + (cmp?.note ?? "")).content, image, ...(cmp?.content ?? [])] : text(message).content,
    };
  });

  server.registerTool("save_plate_reference", {
    description: "Save a live frame of the EMPTY plate at the current bed height as the reference that home_and_inspect_bed and check_bed_clear compare against. Only call it after you have judged the plate empty at this height (or the user told you it is), with the chamber light as it normally is. Keeps the newest 4 per printer and height; save one at different times (e.g. after each cleared print) so the comparison learns what varies anyway.",
    inputSchema: {
      printer: z.string().optional(),
      confirmed_empty: z.literal(true),
      view_height_mm: z.number().min(40).max(240).optional().describe("Bed height the frame is taken at. Default: the last view_height_mm this server moved the bed to."),
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async ({ printer, view_height_mm }) => {
    const { config } = one(fleet, printer);
    const height = view_height_mm ?? viewHeights.get(config.id);
    if (height === undefined) return { ...text("Give view_height_mm (the bed height this view is at), or move the bed with home_and_inspect_bed view_height_mm first."), isError: true };
    const image = await liveFrame(config).catch(() => null);
    if (image?.type !== "image") return { ...text("No live frame available; nothing was saved."), isError: true };
    const count = savePlateRef(config.id, height, Buffer.from(image.data, "base64"));
    return { ...text(`Saved an empty-plate reference for ${config.id} at ${Math.round(height)} mm (${count} kept). Two or more, taken at different times, let the comparison ignore what changes anyway (rods, reflections, where the toolhead parks).`),
      structuredContent: { saved: true, view_height_mm: Math.round(height), references: count } };
  });

  server.registerTool("watch_print", {
    description: "Check on a running print in one call: state, progress, layer, time left and local finish time, printer alerts in plain words, and a live chamber frame next to the frame from the previous watch_print call for the same job. Look for spaghetti or blobs, parts knocked loose, a layer shift, or (first layers) lines not sticking. If something is wrong, pause_print and tell the user. Read-only.",
    inputSchema: { printer: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ printer }) => {
    const conn = one(fleet, printer);
    const s: any = await conn.mqtt?.requestStatus?.().catch(() => undefined);
    if (!s) return { ...text("No fresh status from the printer."), isError: true };
    const state = String(s.gcode_state ?? "unknown");
    const job = String(s.subtask_name ?? "");
    const layer = Number(s.layer_num ?? 0), total = Number(s.total_layer_num ?? 0);
    const remaining = Number(s.mc_remaining_time ?? NaN);
    const finish = Number.isFinite(remaining) && ["RUNNING", "PREPARE", "PAUSE"].includes(state)
      ? new Date(Date.now() + remaining * 60000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : undefined;
    const alerts = await describeAlerts(s).catch(() => [] as string[]);
    const image = await liveFrame(conn.config, 20000).catch(() => null);
    const prev = lastWatch.get(conn.config.id);
    const showPrev = prev && prev.job === job && image?.type === "image";
    const lines = [
      `${job || "No job name"}: ${state.toLowerCase()}, ${s.mc_percent ?? "?"}%` + (total ? `, layer ${layer}/${total}` : "") +
        (Number.isFinite(remaining) ? `, ${remaining} min left` : "") + (finish ? ` (about ${finish} local, printer estimate)` : "") + ".",
      alerts.length ? `Alerts: ${alerts.join("; ")}` : "No printer alerts.",
      image?.type === "image" ? (showPrev
        ? `Live frame, then the frame from ${Math.round((Date.now() - prev!.at) / 60000)} min ago (layer ${prev!.layer}). Compare them for growing spaghetti, moved parts or a layer shift.`
        : "Live frame attached.") : "No live frame available.",
      state === "RUNNING" && layer > 0 && layer <= 3 ? "First layers: check the lines are flat and stuck, not curling or dragged." : "",
    ].filter(Boolean);
    const content: Content[] = [...text(lines.join("\n")).content];
    if (image?.type === "image") content.push(image);
    if (showPrev) content.push(prev!.image);
    if (image?.type === "image" && job) lastWatch.set(conn.config.id, { job, at: Date.now(), layer, image });
    return {
      content,
      structuredContent: { state, job, percent: s.mc_percent ?? null, layer, total_layers: total, remaining_min: Number.isFinite(remaining) ? remaining : null,
        finish_local: finish ?? null, alerts, frame: image?.type === "image" ? "live" : "none", previous_frame: showPrev ? "attached" : "none" },
    };
  });

  server.tool(
    "camera_snapshot",
    "Take a chamber still. By default try live video then an SD recording, which can be old when idle. On X2D, source=preview gets a photo directly over LAN even with LAN Only Liveview off. Capture time unknown. Never use previews for bed clearance.",
    { printer: z.string().optional(), source: z.enum(["auto", "preview"]).optional() },
    async ({ printer, source }) => {
      const conn = one(fleet, printer);
      if (source === "preview") {
        const bytes = await previewFrame(conn.config).catch(() => null);
        if (!bytes) return { ...text("X2D preview unavailable. Check the preview helper, Studio plugin, printer certificate and LAN settings."), isError: true };
        return { content: [
          { type: "text", text: `Chamber preview from ${conn.config.name || conn.config.id}. Age unknown. Do not use for bed clearance.` },
          { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
        ] as Content[] };
      }
      const out = path.join(os.tmpdir(), `bambu_cam_${Date.now()}.jpg`);
      const name = conn.config.name || conn.config.id;
      const live = await liveFrame(conn.config, 20000).catch(() => null);
      const note = takeLiveFrameNote(conn.config.id);
      if (live?.type === "image") {
        const via = frameSource(live);
        return { content: [{ type: "text", text: `Live frame from ${name}${via ? ` (${via})` : ""}.` }, live] as Content[] };
      }
      // SD-card recordings are useful for monitoring, never for a pre-print clearance check.
      insecureTls(); // camera_frame.py warns too, but its stderr is only shown when it fails
      const r = await runFfmpegHelper("camera_frame.py", [conn.config.host, out], 90000, { ...process.env, BAMBU_ACCESS_CODE: conn.config.accessCode,
        BAMBU_CAMERA_EXPECTED_SERIAL: conn.config.serialNumber, BAMBU_PRINTER_CA: printerCaFiles().join(path.delimiter) });
      let info: any = {};
      try { info = JSON.parse(r.out.trim().split("\n").pop() || "{}"); } catch {}
      if (!info.ok || !fs.existsSync(out)) {
        return text(`No camera image: ${info.error || r.err.slice(-300)}${note}`);
      }
      const age = info.recording_age_s;
      const when = info.live ? "current recording (a few seconds behind live)"
        : `last recording, ${age > 3600 ? Math.round(age / 3600) + " h" : Math.round(age / 60) + " min"} old: the printer only records while printing`;
      return { content: [{ type: "text", text: `Frame from ${name}, ${when} (SD recording).${note}` }, imageFile(out)] as Content[] };
    },
  );

  // ---------------------------------------------------------------- printability
  server.tool(
    "analyze_model",
    "Printability check for an STL or 3MF: size, bed contact area, overhang area by angle band (flat ceilings/bridges, 15-30 deg, 30-threshold deg) and where they are, with a two-view render (from above and from below) that colours the overhangs. Optionally scores the six axis-aligned orientations to find the one needing least support. For a sliced 3MF it also reports support, bridge and overhang toolpath lengths.",
    {
      file: z.string().describe("Absolute path of an STL, 3MF project or sliced 3MF"),
      threshold_deg: z.number().min(5).max(85).optional().describe("Faces flatter than this (from horizontal) count as overhangs. Default 45"),
      orientations: z.boolean().optional().describe("Also compare the 6 axis-aligned orientations (default true)"),
    },
    async ({ file, threshold_deg, orientations }) => {
      const png = path.join(os.tmpdir(), `bambu_analyze_${Date.now()}.png`);
      const args = analyzeModelArgs(file, png, threshold_deg, orientations);
      if (file.toLowerCase().endsWith(".3mf")) {
        if ((await zipEntries(path.resolve(file)).catch(() => [] as string[])).includes("Metadata/plate_1.gcode")) args.push("--sliced");
      }
      const r = await run(pythonBin(), args, 300000);
      if (r.code !== 0) return text(`Analysis failed: ${(r.out || r.err).slice(-500)}`);
      const rep = JSON.parse(r.out.trim().split("\n").pop() || "{}");
      delete rep.image;
      const content: Content[] = [{ type: "text", text: JSON.stringify(rep, null, 1) }];
      if (fs.existsSync(png)) content.push(imageFile(png));
      return { content };
    },
  );

  // ---------------------------------------------------------------- model editing
  server.tool(
    "edit_model",
    "Edit a single-object STL or 3MF and write a new STL: scale (scale_percent or scale_to_mm), rotate, lay the largest face flat on the bed, mirror, and thicken the base (extend_base_mm). Operations run in that fixed order, then the model is re-centred on X/Y and dropped to Z=0. Returns the new size, triangle count and a before/after preview image.",
    {
      file: z.string().describe("Absolute path of an STL or a single-object 3MF"),
      output: z.string().optional().describe("New .stl path, next to the input or under the work folder; never overwrites (default: next to the input with a _edited suffix)"),
      scale_percent: z.union([
        z.number().positive(),
        z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]),
      ]).optional().describe("Scale by a percentage: one number scales uniformly, [x,y,z] scales each axis"),
      scale_to_mm: z.record(z.enum(["x", "y", "z"]), z.number().positive()).optional().describe("Scale so the named axis reaches a target size in mm. One axis scales uniformly (keeps proportions); all three scale each axis independently"),
      rotate_deg: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Rotate [x, y, z] degrees, applied about X then Y then Z"),
      lay_flat: z.enum(["largest_face"]).optional().describe("Rotate the largest coplanar face group to face down on the bed"),
      mirror: z.enum(["x", "y", "z"]).optional().describe("Mirror across a plane through the origin (winding is kept, so the model stays printable)"),
      extend_base_mm: z.number().positive().optional().describe("Extrude the bottom footprint down by this many millimetres, adding a solid slab under the model"),
    },
    async (a) => {
      if (!fs.existsSync(a.file)) return text(`File not found: ${a.file}`);
      const ops = editModelOps(a);
      if (ops.length === 0) return text("No operations given. Set at least one of scale_percent, scale_to_mm, rotate_deg, lay_flat, mirror, extend_base_mm.");
      let out: string;
      try { out = editModelOutputPath(a.file, a.output); } catch (e: any) { return text(e.message); }
      const png = path.join(os.tmpdir(), `bambu_edit_${Date.now()}.png`);
      const r = await run(pythonBin(), [path.join(ROOT, "scripts", "edit_model.py"), path.resolve(a.file),
        "--ops", JSON.stringify(ops), "--out", out, "--preview", png], 300000);
      if (r.code !== 0) return text(`Edit failed: ${(r.out || r.err).slice(-500)}`);
      const rep = JSON.parse(r.out.trim().split("\n").pop() || "{}");
      if (!rep.ok) return text(rep.error || "Edit failed");
      const content: Content[] = [{ type: "text", text: JSON.stringify(rep, null, 1) }];
      if (fs.existsSync(png)) content.push(imageFile(png));
      return { content };
    },
  );

  // ---------------------------------------------------------------- MakerWorld
  server.tool(
    "makerworld_search",
    "Search MakerWorld models. Returns titles, ids, creators, likes/downloads/prints and cover images.",
    {
      query: z.string(),
      limit: z.number().int().min(1).max(20).optional().describe("Default 6"),
      images: z.boolean().optional().describe("Include cover images (default true)"),
    },
    async ({ query, limit, images }) => {
      const r = await curlJson(`${MW}/search-service/select/design2?keyword=${encodeURIComponent(query)}&limit=${limit ?? 6}&offset=0`);
      if (r.status !== 200) return text(`MakerWorld search failed: HTTP ${r.status}`);
      const body: any = r.json;
      const hits = body.hits || [];
      const content: Content[] = [{
        type: "text",
        text: `${body.total} results for "${query}":\n` + hits.map((h: any, i: number) =>
          `${i + 1}. ${h.titleTranslated || h.title} (id ${h.id}) by ${h.designCreator?.name}: ` +
          `${h.likeCount} likes, ${h.downloadCount} downloads, ${h.printCount} prints\n   https://makerworld.com/en/models/${h.id}`).join("\n"),
      }];
      if (images !== false) for (const h of hits) { const img = h.cover ? await imageUrl(h.cover) : null; if (img) content.push(img); }
      return { content };
    },
  );

  server.tool(
    "makerworld_model",
    "Show a MakerWorld model: description, license, tags and its print profiles (instances) with plate count, time and printers, plus pictures.",
    { id: z.number().int().describe("Design id from makerworld_search or a makerworld.com/models/<id> link"), images: z.boolean().optional() },
    async ({ id, images }) => {
      const r = await curlJson(`${MW}/design-service/design/${id}`);
      if (r.status !== 200) return text(`MakerWorld model ${id}: HTTP ${r.status}`);
      const d: any = r.json;
      const strip = (s: string) => (s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const inst = (d.instances || []).map((x: any) =>
        `- profile ${x.id}: ${x.title}` + (x.extention?.modelInfo?.plates ? `, ${x.extention.modelInfo.plates.length} plates` : "") +
        (x.prediction ? `, ~${Math.round(x.prediction / 3600 * 10) / 10} h` : "") + (x.weight ? `, ${x.weight} g` : "") +
        (x.isDefault || x.id === d.defaultInstanceId ? " (default)" : ""));
      const content: Content[] = [{
        type: "text",
        text: `${d.titleTranslated || d.title} (id ${d.id}) by ${d.designCreator?.name}\n` +
          `License: ${d.license}. ${d.likeCount} likes, ${d.downloadCount} downloads, ${d.printCount} prints.\n` +
          `Tags: ${(d.tagsTranslated || d.tags || []).join(", ")}\n\n${strip(d.summaryTranslated || d.summary).slice(0, 1500)}\n\n` +
          `Print profiles:\n${inst.join("\n")}\n\nhttps://makerworld.com/en/models/${d.id}`,
      }];
      if (images !== false) {
        const pics = [d.coverUrl, ...((d.designExtension?.design_pictures || []).map((p: any) => p.url))].filter(Boolean).slice(0, 4);
        for (const u of pics) { const img = await imageUrl(u); if (img) content.push(img); }
      }
      return { content };
    },
  );

  server.tool(
    "makerworld_download",
    "Download a MakerWorld print profile (instance) as a .3mf project to this computer, ready for slice_for_print or print_file. Needs a MakerWorld/Bambu account token (see README: MakerWorld login).",
    {
      instance_id: z.number().int().describe("Print profile id from makerworld_model"),
      out_dir: z.string().optional().describe("Must be under the work folder (~/.bambu-mcp/work, BAMBU_WORK_DIR). Default ~/.bambu-mcp/work/makerworld"),
    },
    async ({ instance_id, out_dir }) => {
      const token = makerworldToken();
      if (!token) return text("No MakerWorld token. Run `npm run login` once (see README: MakerWorld login).");
      const r = await curlJson(`${MW}/design-service/instance/${instance_id}/f3mf?type=download`,
        { Authorization: `Bearer ${token}` });
      const j: any = r.json;
      if (r.status !== 200 || !j.url) return text(`MakerWorld refused the download: HTTP ${r.status} ${j.error || j.message || ""}`);
      let dir: string, fname: string;
      try { dir = resolveOutDir(out_dir, "makerworld"); } catch (e: any) { return text(e.message); }
      fname = makerworldFileName(j.name, instance_id);
      fs.mkdirSync(dir, { recursive: true });
      const f = await curl(j.url, {}, 500_000_000);
      if (f.status !== 200) return text(`Download failed: HTTP ${f.status}`);
      const out = path.join(dir, fname);
      try { await writeFileAtomic(out, (tmp) => fs.promises.writeFile(tmp, f.body), { replace: true }); } catch (e: any) { return text(`Could not save ${fname}: ${e.message}`); }
      return text(`Downloaded ${out} (${Math.round(fs.statSync(out).size / 1024)} KB).`);
    },
  );
}
