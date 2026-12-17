import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxExcerpt = 4_000;

function isWithin(root, path) {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

function transcriptFor(input) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  const root = realpathSync(join(home, "sessions"));
  const suffix = "-" + input.session_id + ".jsonl";
  const matches = (entry) => entry.startsWith("rollout-") && entry.endsWith(suffix);
  if (typeof input.transcript_path === "string" && existsSync(input.transcript_path)) {
    const path = realpathSync(input.transcript_path);
    if (isWithin(root, path) && matches(path.split(sep).at(-1))) return path;
    return null;
  }
  // Some Desktop hooks omit the path. Only look for this exact session filename.
  for (const delta of [0, -1, 1]) {
    const day = new Date();
    day.setDate(day.getDate() + delta);
    const folder = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    if (!existsSync(folder)) continue;
    const entry = readdirSync(folder).find(matches);
    if (!entry) continue;
    const path = realpathSync(join(folder, entry));
    if (isWithin(root, path)) return path;
  }
  return null;
}

export async function collectFileChanges(transcript, sessionId, turnId, projectRoot, isPrivatePrompt) {
  const lines = createInterface({ input: createReadStream(transcript, { encoding: "utf8" }), crlfDelay: Infinity });
  const edits = new Map();
  const codeModeCalls = new Set();
  let verifiedSession = false;
  let inTurn = false;

  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const entry = row?.payload;
    if (!entry) continue;
    if (!verifiedSession) {
      if (row.type !== "session_meta" || (entry.id ?? entry.session_id) !== sessionId) return new Map();
      verifiedSession = true;
      continue;
    }
    if (row.type === "turn_context" || (row.type === "event_msg" && entry.type === "task_started")) {
      if (inTurn && entry.turn_id && entry.turn_id !== turnId) break;
      if (entry.turn_id === turnId) inTurn = true;
    }
    if (!inTurn) continue;

    if ((row.type === "response_item" && entry.type === "message" && entry.role === "user") ||
        (row.type === "event_msg" && entry.type === "user_message")) {
      if (isPrivatePrompt(JSON.stringify(entry.content ?? entry.message ?? ""))) return new Map();
    }
    if (row.type === "response_item" && entry.type === "custom_tool_call" && entry.name === "exec") {
      codeModeCalls.add(entry.call_id);
    }
    if (row.type === "response_item" && entry.type === "custom_tool_call_output") {
      codeModeCalls.delete(entry.call_id);
    }
    if (entry.type !== "item_completed" || entry.turn_id !== turnId || codeModeCalls.size === 0) continue;
    const item = entry.item;
    if (item?.type !== "FileChange" || item.status !== "completed") continue;
    for (const [file, change] of Object.entries(item.changes ?? {})) {
      if (!isAbsolute(file) || !isWithin(projectRoot, file)) continue;
      const path = relative(projectRoot, file).split(sep).join("/");
      const added = change.type === "update" && typeof change.unified_diff === "string"
        ? change.unified_diff.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n")
        : change.type === "add" ? change.content : undefined;
      const rawChange = change.unified_diff ?? change.content;
      if (typeof added !== "string" || (typeof rawChange === "string" && /<\/?private\b/i.test(rawChange))) continue;
      edits.set(path.toLowerCase(), { path, action: change.type, added: added.trim().slice(0, maxExcerpt) });
    }
  }
  return edits;
}

async function main() {
  const input = JSON.parse(await Bun.stdin.text());
  if (input.hook_event_name !== "Stop" || !uuid.test(input.session_id ?? "") ||
      !uuid.test(input.turn_id ?? "") || input.stop_hook_active === true || input.agent_id ||
      typeof input.cwd !== "string" || !isAbsolute(input.cwd)) return;
  const transcript = transcriptFor(input);
  if (!transcript) return;

  const source = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins", "marketplaces", "thedotmack", "src");
  const load = (file) => import(pathToFileURL(join(source, file)).href);
  const [
    { loadFromFileOnce }, { resolveRuntimeContext }, { getProjectContextWithRoot },
    { shouldTrackProject }, { isObserverCaptureEnabled }, { isToolHookDisabledByEnv },
    { isToolSkipped }, { isPrivatePrompt }, { redactJsonStrings }, { stripMemoryTagsFromJsonStrings },
  ] = await Promise.all([
    load("shared/hook-settings.ts"), load("services/hooks/runtime-selector.ts"), load("utils/project-name.ts"),
    load("shared/should-track-project.ts"), load("shared/observer-capture.ts"), load("shared/hook-constants.ts"),
    load("shared/is-tool-skipped.ts"), load("shared/deliverables-transcript.ts"),
    load("utils/redaction.ts"), load("utils/tag-stripping.ts"),
  ]);
  const settings = loadFromFileOnce();
  if (!shouldTrackProject(input.cwd) || !isObserverCaptureEnabled(settings) ||
      isToolHookDisabledByEnv("observation") || isToolSkipped("apply_patch", settings.CLAUDE_MEM_SKIP_TOOLS)) return;

  const { context, repoRoot } = getProjectContextWithRoot(input.cwd);
  const edits = await collectFileChanges(transcript, input.session_id, input.turn_id, repoRoot ?? input.cwd, isPrivatePrompt);
  if (process.argv.includes("--check")) {
    console.log(JSON.stringify([...edits.values()]));
    return;
  }
  if (edits.size === 0) return;
  const runtime = resolveRuntimeContext();
  if (runtime.runtime !== "server") return;
  const apiKey = [settings.CLAUDE_MEM_SERVER_API_KEY, settings.CLAUDE_MEM_SERVER_BETA_API_KEY].find((key) => key?.trim())?.trim();
  const url = new URL(runtime.serverBaseUrl);
  if (!apiKey || url.protocol !== "https:" || url.username || url.password) return;
  const endpoint = runtime.serverBaseUrl.replace(/\/+$/, "") + "/v1/memories";
  const timeout = AbortSignal.timeout(20_000);
  const pending = [...edits.values()];
  for (let index = 0; index < pending.length; index += 8) {
    const results = await Promise.allSettled(pending.slice(index, index + 8).map(async (edit) => {
      const firstLine = edit.added.split(/\r?\n/, 1)[0].trim();
      const action = edit.action === "add" ? "Created" : "Updated";
      const title = action + " " + edit.path + (firstLine ? ": " + firstLine.slice(0, 170) : "");
      const content = [title, edit.added].filter(Boolean).join("\n");
      const generationKey = "codex-windows-file:" + createHash("sha256")
        .update(JSON.stringify([input.session_id, input.turn_id, edit.path.toLowerCase()])).digest("hex");
      const body = redactJsonStrings(stripMemoryTagsFromJsonStrings({
        projectId: runtime.projectId,
        contentSessionId: input.session_id,
        platformSource: "codex",
        kind: "change",
        content,
        metadata: { title, project: context.primary, files_modified: [edit.path], concepts: ["what-changed"], source: "codex-windows-file-capture", turnId: input.turn_id },
      }));
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, generationKey }),
        redirect: "error",
        signal: timeout,
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("HTTP " + response.status);
    }));
    for (const failure of results.filter((result) => result.status === "rejected")) {
      const message = failure.reason?.message;
      console.error("Claude Mem file capture: " + (/^HTTP \d{3}$/.test(message) ? message : "request failed"));
    }
    if (timeout.aborted) break;
  }
}

if (import.meta.main) {
  try { await main(); }
  catch { console.error("Claude Mem file capture: failed to process the current turn"); }
}
