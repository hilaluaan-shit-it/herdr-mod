// Finds the Figma files and frames each herdr agent is working on.
//
// Claude Code agents: herdr-core gives the agent's process id, Claude Code's
// ~/.claude/sessions/<pid>.json names its session, and the session log
// (~/.claude/projects/*/<session>.jsonl) records every Figma MCP call with its
// fileKey and nodeId. New log lines are read incrementally.
// Other agents (Codex, OpenCode, ...): figma.com links in their recent screen text.

import { agents, exec, hc, home, readTextFile } from "herdr";

// Figma MCP tools that change the file; everything else only reads it.
const EDIT_TOOLS = new Set([
  "use_figma", "generate_figma_design", "send_code_to_figma", "html_to_figma", "upload_assets",
  "generate_image", "generate_vector_illustration", "create_shader", "update_shader",
]);
const LINK_RE = /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]{22,})(?:\/branch\/([A-Za-z0-9]{22,}))?(?:\/([^/?#\s"'\\)]+))?[^\s"'\\)]*?(?:node-id=([0-9]+[-:][0-9]+))?(?=[\s"'\\)&]|$)/g;
const CALL_RE = /"name":"mcp__[^"]*figma[^"]*__([a-z_]+)","input":\{([^{}]{0,600})/;

// "Academy-LP---Q1" -> "Academy LP Q1" (the name in a Figma link, as a fallback until Figma gives the real one).
function slugName(slug) {
  if (!slug || slug === "branch") return null;
  try { return decodeURIComponent(slug).replace(/-+/g, " ").trim() || null; } catch { return null; }
}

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
        // Screen text: at most every 20 s per agent, and only while it works.
        if (a.status === "working" && (Date.now() - (this.lastScreen[a.address] ?? 0)) > 20000) {
          this.lastScreen[a.address] = Date.now();
          events.push(...(await this.readScreen(a.address, who)));
        }
      } catch {}
    }
    return events;
  }

  async logFor(a) {
    let p = this.pids[a.address];
    if (!p || p.turn !== a.turn) {
      const r = await hc(["get", a.address, "--json"]);
      if (r.code !== 0) return null;
      const t = JSON.parse(r.stdout);
      p = this.pids[a.address] = { pid: t.foreground?.pid ?? null, turn: a.turn };
    }
    if (!p.pid) return null;
    let s = this.sessions[p.pid];
    if (!s) {
      const info = JSON.parse(await readTextFile(`${home()}/.claude/sessions/${p.pid}.json`));
      const found = await exec("/bin/sh", ["-c", 'ls "$1"/.claude/projects/*/"$2".jsonl 2>/dev/null | head -1', "sh", home(), info.sessionId]);
      const log = found.stdout.trim();
      if (!log) return null;
      s = this.sessions[p.pid] = { log, offset: 0, sessionId: info.sessionId };
    }
    return s;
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
      const ts = Date.parse(line.match(/"timestamp":"([^"]+)"/)?.[1] ?? "") || Date.now();
      // Results of Figma calls we saw: screenshots (as images) and metadata (frame names).
      if (line.includes('"tool_use_id"')) {
        const ids = [...line.matchAll(/"tool_use_id":"([^"]+)"/g)].map((m) => m[1]).filter((id) => s.pending[id]);
        if (ids.length) {
          let msg = null;
          try { msg = JSON.parse(line); } catch {}
          for (const part of msg?.message?.content ?? []) {
            const call = part?.type === "tool_result" && s.pending[part.tool_use_id];
            if (!call) continue;
            delete s.pending[part.tool_use_id];
            const items = Array.isArray(part.content) ? part.content : [{ type: "text", text: String(part.content ?? "") }];
            for (const it of items) {
              if (it.type === "image" && it.source?.data && call.tool === "get_screenshot") {
                out.push({ kind: "shot", fileKey: call.fileKey, nodeId: call.nodeId, png: it.source.data, at: ts, agent: who });
              } else if (it.type === "text" && call.tool === "get_screenshot" && /"image_url":"https:\/\/[^"]+"/.test(it.text)) {
                // Default reply: a short-lived link to the PNG. Fetch it right away.
                const url = it.text.match(/"image_url":"(https:\/\/[^"]+)"/)[1];
                if (/^https:\/\/(www\.)?figma\.com\//.test(url)) out.push({ kind: "shot", fileKey: call.fileKey, nodeId: call.nodeId, url, at: ts, agent: who });
              } else if (it.type === "text" && call.nodeId) {
                const esc = call.nodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const name = it.text.match(new RegExp(`id="${esc}"[^>]*?name="([^"]+)"`))?.[1]
                  ?? it.text.match(new RegExp(`name="([^"]+)"[^>]*?id="${esc}"`))?.[1];
                if (name) out.push({ kind: "name", fileKey: call.fileKey, nodeId: call.nodeId, name, at: ts, agent: who });
              }
            }
          }
        }
      }
      // Tool calls: one line can hold several.
      for (const chunk of line.split('{"type":"tool_use"').slice(1)) {
        const m = chunk.match(CALL_RE);
        if (!m) continue;
        const fileKey = m[2].match(/"fileKey":"([A-Za-z0-9]+)"/)?.[1];
        if (!fileKey) continue;
        const nodeId = m[2].match(/"nodeId":"([0-9]+[:-][0-9]+)/)?.[1]?.replace("-", ":") ?? null;
        const id = chunk.match(/^,"id":"([^"]+)"/)?.[1];
        if (id && (m[1] === "get_screenshot" || m[1] === "get_metadata")) s.pending[id] = { tool: m[1], fileKey, nodeId };
        out.push({ fileKey, nodeId, edit: EDIT_TOOLS.has(m[1]), tool: m[1], at: ts, agent: who, old: first });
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
