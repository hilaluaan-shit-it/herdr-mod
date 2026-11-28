// The Figma desktop app, without a token.
//
// Names: Figma desktop keeps every open and recently closed tab, with the file's
// real title, in ~/Library/Application Support/Figma/settings.json. It rewrites
// the file as you switch tabs, so it also says which file is in front.
//
// Live frames: Figma desktop's Dev Mode MCP server (Preferences → Enable Dev Mode
// MCP Server) listens on 127.0.0.1:3845. Its get_screenshot and get_metadata act on
// the file in the front tab, so they're only used while that tab is the file we want.

import { exec, home, readTextFile } from "herdr";

const MCP = "http://127.0.0.1:3845/mcp";
const keyOf = (path) => String(path ?? "").match(/\/(?:file|design|board|slides|proto)\/([A-Za-z0-9]{10,})/)?.[1] ?? null;

// Figma limits MCP tool calls per account and day ("Rate limit exceeded, please try again
// tomorrow"), and agents (agy) may share this server. The panel keeps to a small budget of its
// own, and stops until the next day once Figma says the limit is reached.
const DAILY = 120;
const today = () => new Date().toDateString();

export class Desktop {
  constructor() {
    this.session = null;   // MCP session id
    this.down = 0;         // when the MCP server last failed (retry after 30 s)
    this.state = null;     // { titles, active, at }
    try { this.usage = JSON.parse(localStorage.getItem("desktop-usage") ?? "null"); } catch {}
    if (this.usage?.day !== today()) this.usage = { day: today(), calls: 0, limited: false };
  }

  // Why the panel isn't calling Figma desktop now, or null.
  blocked() {
    if (this.usage.day !== today()) this.usage = { day: today(), calls: 0, limited: false };
    if (this.usage.limited) return "Figma desktop's daily MCP limit is used up. It resets tomorrow.";
    if (this.usage.calls >= DAILY) return `The panel used its ${DAILY} Figma desktop calls for today.`;
    return null;
  }
  count(limited) {
    this.usage.calls++;
    if (limited) this.usage.limited = true;
    try { localStorage.setItem("desktop-usage", JSON.stringify(this.usage)); } catch {}
  }

  // { titles: {fileKey: title}, active: Set<fileKey> }, re-read at most every 2 s.
  async read() {
    if (this.state && Date.now() - this.state.at < 2000) return this.state;
    const titles = {}, active = new Set();
    try {
      const s = JSON.parse(await readTextFile(`${home()}/Library/Application Support/Figma/settings.json`));
      for (const t of s.sharedRecentlyClosedHistory ?? []) { const k = keyOf(t.path); if (k && t.title) titles[k] = t.title; }
      for (const w of s.windows ?? []) {
        for (const t of w.tabs ?? []) { const k = keyOf(t.path); if (k && t.title) titles[k] = t.title; }
        const k = keyOf(w.activeTabPath);
        if (k) active.add(k);
      }
    } catch {}
    this.state = { titles, active, at: Date.now() };
    return this.state;
  }

  async isActive(fileKey) { return (await this.read()).active.has(fileKey); }

  // One MCP tool call. Returns the result's content array, or null.
  async call(name, args) {
    if (Date.now() - this.down < 30000 || this.blocked()) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.session && !(await this.connect())) { this.down = Date.now(); return null; }
      const r = await this.post({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } });
      if (!r || r.status === 404 || r.status === 400) { this.session = null; continue; }   // session expired
      const msg = this.message(r.body);
      const err = msg?.result?.isError ? (msg.result.content ?? []).map((c) => c.text).join(" ") : "";
      this.count(/rate limit/i.test(err));
      if (msg?.error || msg?.result?.isError) return null;
      return msg?.result?.content ?? null;
    }
    return null;
  }

  async connect() {
    const r = await this.post({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "herdr-figma-live", version: "1" } } });
    if (!r || r.status !== 200) return false;
    this.session = r.headers["mcp-session-id"] ?? null;
    if (!this.session) return false;
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    return true;
  }

  // Through curl: Herdr's fetch doesn't expose response headers, and the session id is one.
  // Returns { status, headers, body }, or null when the server isn't there.
  async post(body) {
    const args = ["-s", "-i", "--max-time", "90", "-X", "POST", MCP,
      "-H", "Content-Type: application/json", "-H", "Accept: application/json, text/event-stream"];
    if (this.session) args.push("-H", `mcp-session-id: ${this.session}`);
    args.push("--data-binary", JSON.stringify(body));
    const r = await exec("curl", args, { timeout: 95000 });
    if (r.code !== 0 || !r.stdout) return null;
    const cut = r.stdout.search(/\r?\n\r?\n/);
    const head = cut < 0 ? r.stdout : r.stdout.slice(0, cut), rest = cut < 0 ? "" : r.stdout.slice(cut).replace(/^\r?\n\r?\n/, "");
    const headers = {};
    for (const line of head.split(/\r?\n/).slice(1)) { const i = line.indexOf(":"); if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
    return { status: Number(head.match(/^HTTP\/[\d.]+ (\d+)/)?.[1] ?? 0), headers, body: rest };
  }

  // The reply is JSON or a short event stream ("data: {...}" lines).
  message(text) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() ?? text;
    try { return JSON.parse(data); } catch { return null; }
  }

  // The frame as base64 PNG, from the file in Figma desktop's front tab.
  async screenshot(fileKey, nodeId) {
    if (!(await this.isActive(fileKey))) return null;
    const content = await this.call("get_screenshot", { nodeId });
    return content?.find((c) => c.type === "image" && c.data)?.data ?? null;
  }

  // A node's name, from the file in the front tab.
  async nodeName(fileKey, nodeId) {
    if (!(await this.isActive(fileKey))) return null;
    const content = await this.call("get_metadata", { nodeId });
    const xml = content?.filter((c) => c.type === "text").map((c) => c.text).join("\n") ?? "";
    const esc = nodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return xml.match(new RegExp(`id="${esc}"[^>]*?name="([^"]+)"`))?.[1]
      ?? xml.match(new RegExp(`name="([^"]+)"[^>]*?id="${esc}"`))?.[1] ?? null;
  }
}
