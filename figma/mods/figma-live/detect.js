// Finds the Figma files and frames each herdr agent is working on.
//
// Claude Code agents: herdr-core gives the agent's process id, Claude Code's
// ~/.claude/sessions/<pid>.json names its session, and the session log
// (~/.claude/projects/*/<session>.jsonl) records every Figma MCP call with its
// fileKey and nodeId. New log lines are read incrementally.
// For every agent, use_figma scripts count too: the node the script looks up
// (or screenshots) is the frame it worked on, an image in its reply becomes a
// version, and node names in replies ({"id":"1:2","name":"Hero"}) name the frames.
// Codex agents: ~/.codex/state_*.sqlite maps each thread to its live rollout log
// (~/.codex/sessions/.../rollout-*.jsonl); its McpToolCall items carry the Figma
// call, arguments and result (screenshots come back as image data).
// Antigravity (agy) agents: the agent keeps its conversation database
// (~/.gemini/antigravity-cli/conversations/<id>.db) open; its steps hold each
// call_mcp_tool with ServerName, ToolName and the JSON arguments.
// Other agents (OpenCode, ...): figma.com links in their recent screen text.

import { agents, panes, exec, hc, home, readTextFile } from "herdr";

// Figma MCP tools that change the file; everything else only reads it.
const EDIT_TOOLS = new Set([
  "use_figma", "generate_figma_design", "send_code_to_figma", "html_to_figma", "upload_assets",
  "generate_image", "generate_vector_illustration", "create_shader", "update_shader",
]);
const LINK_RE = /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]{22,})(?:\/branch\/([A-Za-z0-9]{22,}))?(?:\/([^/?#\s"'\\)]+))?[^\s"'\\)]*?(?:node-id=([0-9]+[-:][0-9]+))?(?=[\s"'\\)&]|$)/g;

// "Academy-LP---Q1" -> "Academy LP Q1" (the name in a Figma link, as a fallback until Figma gives the real one).
function slugName(slug) {
  if (!slug || slug === "branch") return null;
  try { return decodeURIComponent(slug).replace(/-+/g, " ").trim() || null; } catch { return null; }
}

const isCodex = (a) => /^codex/i.test(a.app ?? "") || a.program?.key === "codex" || /^codex$/i.test(a.program?.name ?? "");
const isAgy = (a) => [a.app, a.program?.key, a.program?.name].some((s) => /antigravity|^agy$/i.test(s ?? ""));
const nodeOf = (id) => (typeof id === "string" && /^[0-9]+[:-][0-9]+/.test(id) ? id.match(/^[0-9]+[:-][0-9]+/)[0].replace("-", ":") : null);
const sq = (s) => `'${String(s).replace(/'/g, "''")}'`;
// "figma" / "figma-dev-mode-mcp-server" servers, or Codex's apps server with a "figma." tool.
function figmaTool(server, tool) {
  if (!tool) return null;
  if (/figma/i.test(server ?? "")) return tool.replace(/^figma[._]/, "");
  if (/^figma[._]/.test(tool)) return tool.replace(/^figma[._]/, "");
  return null;
}
// The node a use_figma script works on: the one it screenshots, else the last node it
// looks up that isn't the page it switches to. Works on raw code and on JSON-escaped code.
export function scriptTarget(code) {
  if (typeof code !== "string") return null;
  const vars = {}, ids = [];
  for (const m of code.matchAll(/(?:(?:const|let|var)\s+(\w+)\s*=\s*)?await\s+figma\.getNodeByIdAsync\(\s*\\?["'`]([0-9]+[:-][0-9]+)\\?["'`]\s*\)/g)) {
    ids.push(m[2]);
    if (m[1]) vars[m[1]] = m[2];
  }
  const pages = new Set([...code.matchAll(/setCurrentPageAsync\(\s*(\w+)\s*\)/g)].map((m) => vars[m[1]]).filter(Boolean));
  const shot = code.match(/(\w+)\.(?:screenshot|exportAsync)\(/)?.[1];
  return nodeOf((shot && vars[shot]) || ids.filter((i) => !pages.has(i)).pop() || null);
}
// Node names in a reply: {"id":"1:2","name":"Hero"}, 1:2 FRAME "Hero", or id="1:2" name="Hero".
export function namesIn(text) {
  const out = {};
  for (const m of text.matchAll(/"id":"([0-9]+:[0-9]+)","name":"([^"]+)"/g)) out[m[1]] ??= m[2];
  for (const m of text.matchAll(/\b([0-9]+:[0-9]+) [A-Z_]+ \\?"([^"\\]+)\\?"/g)) out[m[1]] ??= m[2];
  for (const m of text.matchAll(/id="([0-9]+:[0-9]+)"[^>]*?name="([^"]+)"/g)) out[m[1]] ??= m[2];
  for (const m of text.matchAll(/name="([^"]+)"[^>]*?id="([0-9]+:[0-9]+)"/g)) out[m[2]] ??= m[1];
  return out;
}
// The frame a call is about: its nodeId argument, else what its script works on.
const callNode = (args) => nodeOf(args?.nodeId) ?? scriptTarget(args?.code);

export function agentLabel(a) {
  // Your pane name, else the terminal title (Claude Code sets it to the task), else a named tab.
  const title = (a.title ?? "").replace(/^[^\w]+/, "").trim().slice(0, 28);
  const tab = a.tab_name && !/^\d+$/.test(a.tab_name) ? a.tab_name : "";
  return a.pane_name || title || tab || a.app || a.address;
}

export class Detector {
  constructor() {
    this.pids = {};      // address -> { pid, turn }
    this.sessions = {};  // pid -> { log, offset }
    this.lastScreen = {}; // address -> last screen-scan time
    this.codex = {};     // pid -> { log, checked }
    this.agy = {};       // pid -> { db, checked }
    this.reads = {};     // log or db path -> { offset | idx, pending, seen }
  }

  // Returns [{ fileKey, nodeId|null, edit, at, agent: {address, name, status} }] seen since the last call.
  async scan() {
    const events = [];
    const list = agents().filter((a) => !a.address.includes("/")); // this computer only
    for (const a of list) {
      const who = { address: a.address, name: agentLabel(a), status: a.status };
      try {
        if (a.app === "claude-code" || a.program?.name === "Claude Code") {
          const log = await this.logFor(a);
          if (log) { events.push(...(await this.readLog(log, who))); continue; }
        }
        if (isCodex(a)) {
          const log = await this.codexLogFor(a);
          if (log) { events.push(...(await this.readCodexLog(log, who))); continue; }
        }
        if (isAgy(a)) {
          const db = await this.agyDbFor(a);
          if (db) { events.push(...(await this.readAgyDb(db, who))); continue; }
        }
        // Screen text: at most every 20 s per agent, and only while it works.
        if (a.status === "working" && (Date.now() - (this.lastScreen[a.address] ?? 0)) > 20000) {
          this.lastScreen[a.address] = Date.now();
          events.push(...(await this.readScreen(a.address, who)));
        }
      } catch {}
    }
    return events;
  }

  // The agent's foreground process id, re-read when its turn changes.
  async pidFor(a) {
    let p = this.pids[a.address];
    if (!p || p.turn !== a.turn) {
      const r = await hc(["get", a.address, "--json"]);
      if (r.code !== 0) return null;
      const t = JSON.parse(r.stdout);
      p = this.pids[a.address] = { pid: t.foreground?.pid ?? null, turn: a.turn };
    }
    return p.pid;
  }

  async logFor(a) {
    const pid = await this.pidFor(a);
    if (!pid) return null;
    let s = this.sessions[pid];
    if (!s) {
      const info = JSON.parse(await readTextFile(`${home()}/.claude/sessions/${pid}.json`));
      const found = await exec("/bin/sh", ["-c", 'ls "$1"/.claude/projects/*/"$2".jsonl 2>/dev/null | head -1', "sh", home(), info.sessionId]);
      const log = found.stdout.trim();
      if (!log) return null;
      s = this.sessions[pid] = { log, offset: 0, sessionId: info.sessionId };
    }
    return s;
  }

  // A frame a call worked on: remember it, and name it if a reply already did.
  touched(s, fileKey, nodeId, at, who) {
    if (!nodeId) return [];
    (s.targets ??= new Set()).add(`${fileKey} ${nodeId}`);
    const name = s.names?.[nodeId];
    if (!name || (s.named ??= new Set()).has(nodeId)) return [];
    s.named.add(nodeId);
    return [{ kind: "name", fileKey, nodeId, name, at, agent: who }];
  }

  // A finished call. parts: [{type:"text", text} | {type:"image", data}].
  // Screenshots (get_screenshot, or an image a use_figma script returned) become versions;
  // node names in the reply name the frames this session worked on.
  resultEvents(s, call, parts, at, who) {
    const out = [];
    const text = parts.filter((p) => p.type === "text").map((p) => String(p.text ?? "")).join("\n").replace(/\\"/g, '"');
    Object.assign(s.names ??= {}, namesIn(text));
    // The agent read the frame's design (get_design_context): the panel diffs these between
    // versions for its Changes tab, with no Figma call of its own.
    if (call.nodeId && call.tool === "get_design_context") {
      const code = parts.filter((p) => p.type === "text").map((p) => p.text).find((x) => /className=/.test(x ?? ""));
      if (code) out.push({ kind: "context", fileKey: call.fileKey, nodeId: call.nodeId, code, at, agent: who });
    }
    if (call.tool === "get_screenshot" || call.tool === "use_figma") {
      // A script that returns {"id": ...} with its image names the node it captured.
      const nodeId = (call.tool === "use_figma" && nodeOf(text.match(/^\s*\{"id":"([0-9]+:[0-9]+)"/)?.[1])) || call.nodeId;
      const img = parts.find((p) => p.type === "image" && p.data);
      const url = call.tool === "get_screenshot" && text.match(/"image_url":"(https:\/\/(?:www\.)?figma\.com\/[^"]+)"/)?.[1];
      if (nodeId && (img || url)) {
        out.push({ kind: "shot", fileKey: call.fileKey, nodeId, ...(img ? { png: img.data } : { url }), at, agent: who });
        out.push(...this.touched(s, call.fileKey, nodeId, at, who));
      }
    }
    for (const key of s.targets ?? []) {
      const [fileKey, nodeId] = key.split(" ");
      if (fileKey === call.fileKey) out.push(...this.touched(s, fileKey, nodeId, at, who));
    }
    return out;
  }

  async readLog(s, who) {
    const size = Number((await exec("stat", ["-f", "%z", s.log])).stdout.trim());
    if (!size || size <= s.offset) { if (size < s.offset) s.offset = 0; return []; }
    // Lines that mention Figma, plus tool results (a screenshot's result doesn't say "figma").
    const r = await exec("/bin/sh", ["-c", 'tail -c +"$1" "$2" | grep -a -E "figma|\"tool_use_id\"" || true', "sh", String(s.offset + 1), s.log], { timeout: 30000 });
    const first = s.offset === 0;
    s.offset = size;
    s.pending ??= {};   // tool_use id -> { tool, fileKey, nodeId }
    const out = [];
    for (const line of r.stdout.split("\n")) {
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(msg.timestamp ?? "") || Date.now();
      for (const part of Array.isArray(msg.message?.content) ? msg.message.content : []) {
        // Results of Figma calls we saw.
        const call = part?.type === "tool_result" && s.pending[part.tool_use_id];
        if (call) {
          delete s.pending[part.tool_use_id];
          const items = Array.isArray(part.content) ? part.content : [{ type: "text", text: String(part.content ?? "") }];
          const parts = items.map((it) => (it.type === "image" ? { type: "image", data: it.source?.data } : { type: "text", text: it.text }));
          out.push(...this.resultEvents(s, call, parts, ts, who));
          continue;
        }
        // Figma calls: mcp__<server>__<tool>, e.g. mcp__plugin_figma_figma__use_figma.
        if (part?.type !== "tool_use" || !/^mcp__/.test(part.name ?? "")) continue;
        const bits = part.name.split("__");
        const tool = figmaTool(bits.slice(1, -1).join("__"), bits.at(-1));
        const fileKey = part.input?.fileKey;
        if (!tool || typeof fileKey !== "string") continue;
        const nodeId = callNode(part.input);
        s.pending[part.id] = { tool, fileKey, nodeId };
        out.push({ fileKey, nodeId, edit: EDIT_TOOLS.has(tool), tool, at: ts, agent: who, old: first });
        out.push(...this.touched(s, fileKey, nodeId, ts, who));
      }
      // Links typed by you or the agent (only in your messages and its text, not tool results).
      if (/"type":"user"|"type":"assistant"/.test(line) && !line.includes('"tool_result"')) {
        for (const m of line.matchAll(LINK_RE)) {
          out.push({ fileKey: m[2] ?? m[1], nodeId: m[4]?.replace("-", ":") ?? null, fileName: slugName(m[3]),
            edit: false, tool: "link", at: ts, agent: who, old: first });
        }
      }
    }
    return out;
  }

  // Codex: the newest live thread in this pane's folder, updated since the process started
  // and not already taken by another Codex. Re-checked every 15 s (/new starts a new thread).
  async codexLogFor(a) {
    const pid = await this.pidFor(a);
    if (!pid) return null;
    const c = this.codex[pid];
    if (c && Date.now() - c.checked < 15000) return c.log;
    const [st, db] = await Promise.all([
      exec("ps", ["-o", "lstart=", "-p", String(pid)]),
      exec("/bin/sh", ["-c", 'ls -t "$1"/.codex/state_*.sqlite 2>/dev/null | head -1', "sh", home()]),
    ]);
    const started = Date.parse(st.stdout.trim()) || 0, state = db.stdout.trim();
    if (!state) return null;
    const cwd = panes().find((p) => p.pane === a.pane)?.cwd;
    const taken = new Set(Object.entries(this.codex).filter(([p]) => p !== String(pid)).map(([, v]) => v.log));
    const pick = async (where) => {
      const q = `select rollout_path from threads where archived = 0 and updated_at_ms >= ${started - 5000}${where} order by updated_at_ms desc limit 8;`;
      const r = await exec("sqlite3", [state, q]);
      return r.stdout.split("\n").map((s) => s.trim()).find((s) => s.endsWith(".jsonl") && !taken.has(s)) ?? null;
    };
    // Same folder first; Codex may record a different spelling of it (symlinks), so then any.
    const log = (cwd && await pick(` and cwd = ${sq(cwd)}`)) || await pick("");
    this.codex[pid] = { log, checked: Date.now() };
    return log;
  }

  async readCodexLog(log, who) {
    const s = this.reads[log] ??= { offset: 0 };
    const size = Number((await exec("stat", ["-f", "%z", log])).stdout.trim());
    if (!size || size <= s.offset) { if (size < s.offset) s.offset = 0; return []; }
    const r = await exec("/bin/sh", ["-c", 'tail -c +"$1" "$2" | grep -a figma || true', "sh", String(s.offset + 1), log], { timeout: 30000 });
    const first = s.offset === 0;
    s.offset = size;
    const out = [];
    for (const line of r.stdout.split("\n")) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const it = o.type === "event_msg" && o.payload?.type === "item_completed" ? o.payload.item : null;
      if (!it) continue;
      const at = Date.parse(o.timestamp ?? "") || Date.now();
      if (it.type === "McpToolCall") {
        const tool = figmaTool(it.server, it.tool);
        const fileKey = it.arguments?.fileKey;
        if (!tool || typeof fileKey !== "string") continue;
        const nodeId = callNode(it.arguments);
        out.push({ fileKey, nodeId, edit: EDIT_TOOLS.has(tool), tool, at, agent: who, old: first });
        out.push(...this.touched(s, fileKey, nodeId, at, who));
        if (it.status === "completed") out.push(...this.resultEvents(s, { tool, fileKey, nodeId }, it.result?.content ?? [], at, who));
      } else if (it.type === "UserMessage" || it.type === "AgentMessage") {
        for (const m of JSON.stringify(it).matchAll(LINK_RE)) {
          out.push({ fileKey: m[2] ?? m[1], nodeId: m[4]?.replace("-", ":") ?? null, fileName: slugName(m[3]),
            edit: false, tool: "link", at, agent: who, old: first });
        }
      }
    }
    return out;
  }

  // Antigravity: the conversation database the agent process has open. Re-checked every 15 s.
  async agyDbFor(a) {
    const pid = await this.pidFor(a);
    if (!pid) return null;
    const c = this.agy[pid];
    if (c && Date.now() - c.checked < 15000) return c.db;
    const r = await exec("lsof", ["-p", String(pid), "-Fn"]);
    const db = r.stdout.split("\n").map((l) => l.slice(1)).find((n) => /\/antigravity[^/]*\/conversations\/[^/]+\.db$/.test(n)) ?? null;
    this.agy[pid] = { db, checked: Date.now() };
    return db;
  }

  async readAgyDb(db, who) {
    const s = this.reads[db] ??= { idx: -1, seen: new Set(), shot: null };
    // Only steps that mention Figma, plus the newest index so the next read starts after it.
    const q = `select max(idx), '' from steps; select idx, hex(step_payload) from steps where idx > ${s.idx} and instr(lower(step_payload), 'figma') > 0 order by idx;`;
    const r = await exec("sqlite3", ["-separator", "|", db, q], { timeout: 30000 });
    if (r.code !== 0) return [];
    const first = s.idx < 0, at = Date.now();
    const out = [];
    const [head, ...rows] = r.stdout.split("\n");
    const newest = Number(head.split("|")[0]);
    for (const row of rows) {
      const bar = row.indexOf("|");
      if (bar < 0) continue;
      const hex = row.slice(bar + 1);
      let text = "";
      for (let i = 0; i + 1 < hex.length; i += 2) text += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      if (!/figma/i.test(text)) continue;
      // Calls: <id> call_mcp_tool {"Arguments":{...},"ServerName":"figma...","ToolName":"use_figma"}
      for (const m of text.matchAll(/([\w-]{6,})[\s\S]{1,2}call_mcp_tool[\s\S]{1,3}(\{"Arguments":)/g)) {
        const id = m[1], body = text.slice(m.index + m[0].length - 12, m.index + m[0].length + 6000);
        const server = body.match(/"ServerName":"([^"]+)"/)?.[1];
        const tool = figmaTool(server, body.match(/"ToolName":"([^"]+)"/)?.[1]);
        const fileKey = body.match(/"fileKey":"([A-Za-z0-9]{10,})"/)?.[1];
        if (!tool || !fileKey || s.seen.has(id)) continue;
        s.seen.add(id);
        const nodeId = nodeOf(body.match(/"nodeId":"([^"]+)"/)?.[1]) ?? scriptTarget(body.match(/"code":"((?:[^"\\]|\\.)*)"/)?.[1]);
        out.push({ fileKey, nodeId, edit: EDIT_TOOLS.has(tool), tool, at, agent: who, old: first });
        if (tool === "get_screenshot" && nodeId) s.shot = { fileKey, nodeId };
      }
      // A screenshot reply that carries Figma's image link.
      const url = s.shot && !first && text.match(/https:\/\/(?:www\.)?figma\.com\/api\/mcp\/asset\/[A-Za-z0-9-]+\.png/)?.[0];
      if (url) { out.push({ kind: "shot", ...s.shot, url, at, agent: who }); s.shot = null; }
      // Links typed by you or the agent.
      if (!/call_mcp_tool/.test(text)) {
        for (const m of text.matchAll(LINK_RE)) {
          out.push({ fileKey: m[2] ?? m[1], nodeId: m[4]?.replace("-", ":") ?? null, fileName: slugName(m[3]),
            edit: false, tool: "link", at, agent: who, old: first });
        }
      }
    }
    if (Number.isFinite(newest)) s.idx = Math.max(s.idx, newest);
    return out;
  }

  async readScreen(address, who) {
    const r = await hc(["read", address, "--lines", "200"]);
    if (r.code !== 0) return [];
    const out = [];
    for (const m of r.stdout.matchAll(LINK_RE)) {
      out.push({ fileKey: m[2] ?? m[1], nodeId: m[4]?.replace("-", ":") ?? null, fileName: slugName(m[3]), edit: false, tool: "screen", at: Date.now(), agent: who });
    }
    return out;
  }
}
