// Reads Claude Code's session logs (~/.claude/projects) and prints the numbers the
// Observability panel draws, as JSON. Runs on its own (`node collect.mjs`), so the
// panel never parses logs on the window's thread.
//
// Incremental: ~/.cache/herdr-observability/state.json remembers how far each log was
// read, so only the first run reads everything from the last 14 days. It stores counts,
// costs, session names and subagent titles; never prompts, replies or tool output.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir(), ROOT = path.join(HOME, ".claude/projects");
const DIR = path.join(HOME, ".cache/herdr-observability"), STATE = path.join(DIR, "state.json");
const VERSION = 2, DAYS = 14, MIN = 60e3, SLOT = 10 * MIN, KEEP = 19 * 60 * MIN;
const now = Date.now();

const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const days = Array.from({ length: DAYS }, (_, i) => { const d = new Date(now); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - (DAYS - 1 - i)); return dayOf(d.getTime()); });

// List API prices, $ per million tokens: [input, output, cache read]. Cache writes are
// 1.25x input (5 min) and 2x input (1 h). First match wins.
const PRICES = [
  [/(fable|mythos)-5-2/, [8, 40, 0.2]], [/fable|mythos/, [10, 50, 1]],
  [/opus-5-[56]/, [4, 20, 0.2]], [/opus/, [5, 25, 0.5]],
  [/sonnet-5-[56]/, [2, 10, 0.1]], [/sonnet-5/, [2, 10, 0.2]], [/sonnet/, [3, 15, 0.3]],
  [/haiku-5/, [0.1, 0.5, 0.01]], [/haiku/, [1, 5, 0.1]],
];
const family = (m) => /opus/.test(m) ? "Opus" : /sonnet/.test(m) ? "Sonnet" : /haiku/.test(m) ? "Haiku" : /fable|mythos/.test(m) ? "Fable" : "Other";
const windowOf = (m) => /haiku-4|(opus|sonnet)-4-[0-5]\b|claude-3/.test(m) ? 200e3 : 1e6;

function costOf(model, u) {
  const p = PRICES.find(([re]) => re.test(model))?.[1];
  if (!p) return 0;
  const w1 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5 = Math.max(0, (u.cache_creation_input_tokens ?? 0) - w1);
  return ((u.input_tokens ?? 0) * p[0] + (u.output_tokens ?? 0) * p[1] + (u.cache_read_input_tokens ?? 0) * p[2] + w5 * p[0] * 1.25 + w1 * p[0] * 2) / 1e6;
}
const inputOf = (u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

// Rough size of a content block in characters; an image counts as about 1,500 tokens.
function chars(c) {
  if (c == null) return 0;
  if (typeof c === "string") return c.length;
  if (Array.isArray(c)) return c.reduce((n, x) => n + chars(x), 0);
  if (c.type === "image" || c.type === "document") return 6000;
  if (c.type === "tool_result") return chars(c.content);
  if (c.type === "tool_use") return JSON.stringify(c.input ?? {}).length;
  return (c.text ?? c.thinking ?? "").length;
}

// "mcp__plugin_figma_figma__use_figma" -> "use_figma"
const toolName = (n) => String(n ?? "tool").split("__").pop();
const total = (s) => { let cost = 0, tokens = 0; for (const f of Object.values(s.days)) for (const [a, b] of Object.values(f)) { cost += a; tokens += b; } return { cost, tokens }; };

const fresh = () => ({ offset: 0, days: {}, slots: {}, minutes: [], ids: [], first: null, last: null, base: 0, used: 0, model: null, tool: 0, chat: 0, tools: {}, calls: 0, bad: 0, now: null });

function add(s, day, fam, cost, tokens) {
  const d = (s.days[day] ??= {}), f = (d[fam] ??= [0, 0]);
  f[0] += cost; f[1] += tokens;
}

function take(s, o) {
  const at = Date.parse(o.timestamp ?? "");
  if (!at) return;
  if (o.type === "system" && o.subtype === "compact_boundary") { s.tool = s.chat = 0; return; }
  if (o.type !== "assistant" && o.type !== "user") return;
  s.first ??= at; s.last = Math.max(s.last ?? 0, at);
  if (now - at < 70 * MIN) { const m = Math.floor(at / MIN); if (s.minutes.at(-1) !== m) s.minutes.push(m); }
  const msg = o.message ?? {}, blocks = Array.isArray(msg.content) ? msg.content : [];

  if (o.type === "user") {
    for (const b of blocks) {
      if (b?.type !== "tool_result") { s.chat += chars(b); continue; }
      s.tool += chars(b); s.now = null; if (b.is_error) s.bad++;
      if (now - at < KEEP) { const c = (s.slots[Math.floor(at / SLOT)] ??= [0, 0]); c[0]++; if (b.is_error) c[1]++; }
    }
    if (!blocks.length) s.chat += chars(msg.content);
    return;
  }

  for (const b of blocks) { if (b?.type === "tool_use") { s.tool += chars(b); s.calls++; s.now = toolName(b.name); s.tools[s.now] = (s.tools[s.now] ?? 0) + 1; } else s.chat += chars(b); }
  const u = msg.usage, model = msg.model ?? "";
  if (!u || !model.startsWith("claude")) return;
  // One reply is logged once per content block with the same id: count it once, at its latest usage.
  const day = dayOf(at), fam = family(model), cost = costOf(model, u), tokens = inputOf(u) + (u.output_tokens ?? 0);
  const seen = s.ids.find((x) => x[0] === msg.id);
  if (seen) { add(s, seen[1], seen[2], -seen[3], -seen[4]); s.ids.splice(s.ids.indexOf(seen), 1); }
  add(s, day, fam, cost, tokens);
  s.ids.push([msg.id, day, fam, cost, tokens]);
  if (s.ids.length > 8) s.ids.shift();
  if (!s.base) s.base = inputOf(u);
  s.used = tokens; s.model = model;
}

async function read(file, size, s) {
  let tail = [], pos = s.offset;
  const line = (buf) => {
    if (buf.length < 40 || buf.subarray(0, 21).toString("latin1") === '{"type":"api-request-') return;
    if (!buf.includes('"timestamp"')) return;
    try { take(s, JSON.parse(buf.toString("utf8"))); } catch {}
  };
  for await (const chunk of fs.createReadStream(file, { start: s.offset, end: size - 1, highWaterMark: 1 << 20 })) {
    let from = 0, nl;
    while ((nl = chunk.indexOf(10, from)) !== -1) {
      const part = chunk.subarray(from, nl);
      line(tail.length ? Buffer.concat([...tail, part]) : part);
      tail = []; from = nl + 1; s.offset = pos + from; // only whole lines count as read
    }
    if (from < chunk.length) tail.push(chunk.subarray(from));
    pos += chunk.length;
  }
}

// Every log touched in the window: projects/<p>/<session>.jsonl and .../<session>/subagents/**/agent-*.jsonl.
function logs(dir = ROOT, out = []) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) logs(p, out);
    else if (e.name.endsWith(".jsonl")) {
      try { const st = fs.statSync(p); if (now - st.mtimeMs < (DAYS + 1) * 864e5) out.push([p, st.size]); } catch {}
    }
  }
  return out;
}

const json = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

const old = json(STATE), state = old?.version === VERSION ? old.files : {}, files = {};
for (const [file, size] of logs()) {
  let s = state[file];
  if (!s || size < s.offset) s = fresh();
  if (size > s.offset) await read(file, size, s);
  for (const k of Object.keys(s.slots)) if (now - k * SLOT > KEEP) delete s.slots[k];
  for (const d of Object.keys(s.days)) if (d < days[0]) delete s.days[d];
  s.minutes = s.minutes.filter((m) => now - m * MIN < 70 * MIN);
  files[file] = s;
}
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const tmp = `${STATE}.${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, files }), { mode: 0o600 });
fs.renameSync(tmp, STATE);

// ---- what the panel draws

const spend = days.map((day) => ({ day, models: {}, tokens: 0 })), byDay = Object.fromEntries(spend.map((d) => [d.day, d]));
const slots = {}, sessions = {};
for (const [file, s] of Object.entries(files)) {
  for (const [day, fams] of Object.entries(s.days)) for (const [fam, [cost, tokens]] of Object.entries(fams)) {
    const d = byDay[day];
    if (d) { d.models[fam] = (d.models[fam] ?? 0) + cost; d.tokens += tokens; }
  }
  for (const [k, [n, bad]] of Object.entries(s.slots)) { const c = (slots[k] ??= [0, 0]); c[0] += n; c[1] += bad; }
}

// Live sessions: ~/.claude/sessions/<pid>.json names each running Claude Code.
const LIVE = path.join(HOME, ".claude/sessions");
let live = [];
try { live = fs.readdirSync(LIVE).filter((f) => /^\d+\.json$/.test(f)).map((f) => json(path.join(LIVE, f))).filter((x) => x?.sessionId); } catch {}
for (const x of live) {
  try { process.kill(x.pid, 0); } catch { continue; }
  const main = Object.keys(files).find((f) => path.basename(f) === `${x.sessionId}.jsonl`);
  const s = main && files[main];
  if (!s) continue;
  const kidsDir = path.join(main.slice(0, -6), "subagents") + path.sep, own = {}, minutes = new Set(s.minutes), kids = [];
  const mix = (f) => { for (const [k, [n, bad]] of Object.entries(f.slots)) { const c = (own[k] ??= [0, 0]); c[0] += n; c[1] += bad; } };
  mix(s);
  for (const [f, k] of Object.entries(files)) {
    if (!f.startsWith(kidsDir)) continue;
    mix(k);
    for (const m of k.minutes) minutes.add(m);
    const meta = json(f.replace(/\.jsonl$/, ".meta.json"));
    if (meta && k.first) kids.push({ id: path.basename(f, ".jsonl"), model: k.model, calls: k.calls, bad: k.bad, now: k.now, ...total(k),
      tools: Object.entries(k.tools).sort((a, b) => b[1] - a[1]).slice(0, 5), title: meta.description || meta.agentType || "Subagent", type: meta.agentType ?? null, done: meta.finished === true, start: k.first, end: k.last });
  }
  kids.sort((a, b) => a.start - b.start);
  const model = s.model ?? "", limit = windowOf(model), used = Math.min(s.used, limit), base = Math.min(s.base, used);
  const rest = used - base, toolShare = s.tool + s.chat ? s.tool / (s.tool + s.chat) : 0;
  sessions[x.pid] = {
    id: x.sessionId, name: x.name ?? path.basename(x.cwd ?? ""), status: x.status ?? null, model, last: s.last,
    context: { used, limit, system: base, tools: Math.round(rest * toolShare), chat: Math.round(rest * (1 - toolShare)) },
    slots: own, minutes: [...minutes].sort((a, b) => a - b), kids: kids.slice(-40), kidCount: kids.length,
  };
}

// Plan limits, when the status line saves them here (Claude Code only gives them to it).
const limits = json(path.join(DIR, "limits.json"));
console.log(JSON.stringify({ at: now, spend, slots, sessions, limits }));
