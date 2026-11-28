// Figma live preview for the right panel (the "figma" child of the panel stack).
// Shows the Figma files and frames your agents work on, with a version per change:
// agents' own screenshots, Figma desktop's screenshot after an agent edit (no token
// needed, while the file is the front tab there), or with a token, the REST API's
// render each time the file changes. Each version credits the herdr agents that
// were working. Agents can add a message with a line in
// ~/.herdr-design/ledger.jsonl: {"agent":"copy","msg":"hero headline"}.
//
// Token (optional): ~/.herdr-design/figma-token (or $FIGMA_TOKEN in your login shell).
// Data: ~/.config/herdr-app/mods/figma-live/.data/<fileKey>/ (hidden: no reloads).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { agents, exec, theme, settings, window, checking, notify, appHome, home, readTextFile } from "herdr";
import * as fs from "fs/promises";
import { Detector } from "./detect.js";
import { designLines, diffLines } from "./design.js";
import { Desktop } from "./desktop.js";

const API = "https://api.figma.com/v1";
const POLL_MS = 4000;
const SCAN_MS = 5000;
const ACTIVE_MS = 30 * 60 * 1000;   // a file counts as active this long after an agent touched it
const safe = (id) => String(id).replace(/[^0-9A-Za-z]+/g, "-");
// A version's message from its diff: the layers it changed.
function changeText(diff) {
  if (!diff || !(diff.add + diff.del)) return null;
  const layers = [...new Set(diff.rows.filter((r) => r.kind === "+" || r.kind === "-").map((r) => r.text.split(" · ")[0]))];
  return `changed ${layers.slice(0, 2).join(", ")}${layers.length > 2 ? ` +${layers.length - 2} more` : ""}`;
}
// A Figma link -> { fileKey, nodeId }, or null.
function parseLink(link) {
  const m = String(link ?? "").trim().match(/figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?[^?#]*(?:\?([^#]*))?/);
  if (!m) return null;
  const q = new URLSearchParams(m[3] ?? "");
  const node = q.get("node-id");
  return { fileKey: m[2] ?? m[1], nodeId: node ? node.replace(/-/g, ":") : null };
}
// A quick fingerprint of a screenshot, to tell whether it changed.
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + s.length; }
const MOD = "mods/figma-live";

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

function agentName(a) {
  return a.pane_name || a.app || (a.title ?? "agent").replace(/^[^\w]+/, "").slice(0, 24) || "agent";
}

export default class FigmaLive extends View {
  init(_props, cx) {
    this.t0 = Date.now();
    this.width = 360;
    this.tab = "preview";          // preview | changes | graph
    this.cur = null;               // history index shown; null = latest (live)
    this.filter = null;            // agent name filter in Graph
    this.graphScope = "file";      // file | frame: which versions the Graph shows
    this.changeSel = null;         // nodeId picked in Changes
    this.fileHist = {};            // fileKey -> { nodeId: history } for Changes and the Graph
    this.queue = [];               // frames waiting for a Figma desktop capture
    this.capturing = false;
    this.token = null;
    this.link = null; this.key = null;
    this.meta = null;              // { name, lastModified }
    this.history = [];
    this.status = "setup";         // setup | loading | live | error
    this.error = null;
    this.busy = false;
    this.backoff = 0;
    this.view = "files";           // files | frame
    this.group = "file";           // file | agent (files list grouping)
    this.files = {};               // fileKey -> { key, name, last, edited, pinned, hidden, agents: {}, frames: {} }
    this.follow = true;            // jump to the frame an agent just edited
    this.followedAt = Date.now();
    this.showHidden = false;
    this.detector = new Detector();
    this.desktop = new Desktop();
    this.desktopLive = false;      // the open frame's file is the front tab in Figma desktop
    this.scanning = false;
    this.input = InputState.new({ placeholder: "Or paste a Figma link, then Enter" });
    this.input.on("submit", (_e, cx) => this.setLink(this.input.value(), cx));
    if (checking()) return;
    try { this.follow = localStorage.getItem("follow") !== "off"; } catch {}
    cx.spawn(async (cx) => { await this.loadToken(); await this.loadFiles(); this.scan(cx); cx.notify(); });
    cx.timer.every(SCAN_MS, (cx) => { if (window()?.visible !== false) this.scan(cx); });
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      if (this.backoff > Date.now()) return;
      if (this.view === "frame") this.tick(cx);
    });
  }

  // ---------- detected files ----------
  filesPath() { return `${appHome()}/${MOD}/.data/files.json`; }
  async loadFiles() {
    try { this.files = JSON.parse(await fs.readFile(this.filesPath(), "utf8")); } catch { this.files = {}; }
  }
  async saveFiles() {
    await exec("mkdir", ["-p", `${appHome()}/${MOD}/.data`]);
    await fs.writeFile(this.filesPath(), JSON.stringify(this.files, null, 1));
  }

  scan(cx) {
    if (checking() || this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      let changed = false, newest = null;
      const designs = [];
      try {
        for (const e of await this.detector.scan()) {
          if (e.kind === "context") { designs.push(e); continue; }
          const f = this.files[e.fileKey] ??= { key: e.fileKey, name: null, last: 0, edited: false, pinned: false, hidden: false, agents: {}, frames: {} };
          f.last = Math.max(f.last, e.at);
          f.edited ||= e.edit;
          const a = f.agents[e.agent.address] ??= { name: e.agent.name, last: 0, edits: 0 };
          a.name = e.agent.name; a.last = Math.max(a.last, e.at); if (e.edit) a.edits++;
          if (e.nodeId) {
            const fr = f.frames[e.nodeId] ??= { id: e.nodeId, name: null, last: 0, edited: false, by: [] };
            fr.last = Math.max(fr.last, e.at); fr.edited ||= e.edit;
            if (!fr.by.includes(e.agent.name)) fr.by.push(e.agent.name);
            if (e.edit) fr.lastBy = e.agent.name;
          }
          // The newest link's name: a file renamed in Figma gets new links.
          if (e.fileName && e.at >= (f.linkAt ?? 0)) { f.linkName = e.fileName; f.linkAt = e.at; }
          if (e.kind === "name" && f.frames[e.nodeId] && !f.frames[e.nodeId].name) f.frames[e.nodeId].name = e.name;
          if (e.kind === "shot" && e.nodeId) {
            if (await this.saveShot(e)) { f.frames[e.nodeId].shots = (f.frames[e.nodeId].shots ?? 0) + 1; if (e.at > this.followedAt && (!newest || e.at > newest.at)) newest = e; }
          }
          if (e.edit && e.at > this.followedAt && (!newest || e.at > newest.at)) newest = e;
          changed = true;
        }
        if (await this.applyDesigns(designs)) changed = true;
        await this.queueEdited(cx);
        if (await this.desktopNames()) changed = true;
        if (this.key && this.view === "frame" && (this.tab !== "preview" || !this.fileHist[this.key.fileKey])) await this.loadFileHist(this.key.fileKey);
        if (await this.resolveNames()) changed = true;
      } catch (err) { console.log("figma-live scan", String(err)); }
      if (changed) await this.saveFiles();
      if (newest && this.follow) {
        this.followedAt = newest.at;
        const nodeId = newest.nodeId ?? this.recentFrame(newest.fileKey);
        if (!this.key || this.key.fileKey !== newest.fileKey || (nodeId && this.key.nodeId !== nodeId)) this.openFrame(newest.fileKey, nodeId, cx);
      }
      this.scanning = false;
      cx.notify();
    });
  }

  // A screenshot an agent took with get_screenshot becomes a version of that frame. No token needed.
  async saveShot(e) {
    const rel = `${MOD}/.data/${e.fileKey}/${safe(e.nodeId)}`, dir = `${appHome()}/${rel}`;
    let hist = [];
    try { hist = JSON.parse(await fs.readFile(`${dir}/history.json`, "utf8")); } catch {}
    if (hist.some((h) => h.source === "agent" && h.at === e.at)) return false;   // already imported (log re-read)
    await exec("mkdir", ["-p", dir]);
    const name = `shot-${e.at}.png`;
    if (e.url) {
      // Figma's links expire within minutes; an old log line's link is simply skipped.
      const dl = await exec("curl", ["-sfL", "--max-time", "20", "-o", `${dir}/${name}`, e.url], { timeout: 25000 });
      if (dl.code !== 0) { await exec("rm", ["-f", `${dir}/${name}`]); return false; }
    } else {
      await fs.writeFile(`${dir}/.tmp.b64`, e.png);
      const dec = await exec("base64", ["-D", "-i", `${dir}/.tmp.b64`, "-o", `${dir}/${name}`]);
      await exec("rm", ["-f", `${dir}/.tmp.b64`]);
      if (dec.code !== 0) return false;
    }
    const dims = (await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", `${dir}/${name}`])).stdout;
    const w = Number(dims.match(/pixelWidth: (\d+)/)?.[1] ?? 1), h = Number(dims.match(/pixelHeight: (\d+)/)?.[1] ?? 1);
    const fr = this.files[e.fileKey]?.frames?.[e.nodeId];
    hist.push({ v: 0, at: e.at, source: "agent", frame: fr?.name ?? e.nodeId, nodeId: e.nodeId, snap: name, w, h,
      agents: [e.agent.name], msg: `Screenshot from ${e.agent.name}` });
    hist.sort((a, b) => a.at - b.at).forEach((x, i) => { x.v = i + 1; });
    await fs.writeFile(`${dir}/history.json`, JSON.stringify(hist, null, 1));
    if (this.key?.fileKey === e.fileKey && this.key?.nodeId === e.nodeId) this.history = hist;
    return true;
  }

  recentFrame(fileKey) {
    const fr = Object.values(this.files[fileKey]?.frames ?? {}).sort((a, b) => b.last - a.last)[0];
    return fr?.id ?? null;
  }

  // What the agents' own get_design_context replies say a frame looks like, as layer lines
  // (no Figma call of the panel's own). The newest reply per frame goes on its newest version
  // if that has none, else becomes a new version (same picture) when the layers changed.
  async applyDesigns(events) {
    const newest = {};
    for (const e of events) { const k = `${e.fileKey} ${e.nodeId}`; if (!newest[k] || e.at >= newest[k].at) newest[k] = e; }
    let did = false;
    for (const e of Object.values(newest)) {
      const lines = designLines(e.code);
      if (!lines.length) continue;
      const fr = this.files[e.fileKey]?.frames?.[e.nodeId];
      const dir = `${appHome()}/${MOD}/.data/${e.fileKey}/${safe(e.nodeId)}`;
      const open = this.key?.fileKey === e.fileKey && this.key?.nodeId === e.nodeId;
      const hist = open ? this.history : await this.readHist(dir);
      if (hist.some((h) => h.linesAt === e.at)) continue;
      const prev = hist[hist.length - 1];
      const base = [...hist].reverse().find((x) => x.lines);
      if (base && JSON.stringify(base.lines) === JSON.stringify(lines)) continue;
      if (prev && !prev.lines) { prev.lines = lines; prev.linesAt = e.at; }
      else {
        const diff = base ? diffLines(base.lines, lines) : null;
        hist.push({ v: hist.length + 1, at: e.at, linesAt: e.at, source: "design", frame: fr?.name ?? e.nodeId, nodeId: e.nodeId,
          snap: prev?.snap ?? null, w: prev?.w ?? 0, h: prev?.h ?? 0, agents: [e.agent.name],
          msg: changeText(diff) ?? `Read by ${e.agent.name}`, lines });
      }
      await exec("mkdir", ["-p", dir]);
      await fs.writeFile(`${dir}/history.json`, JSON.stringify(hist, null, 1));
      delete this.fileHist[e.fileKey];
      did = true;
    }
    return did;
  }

  // Frames an agent edited in the last 2 minutes, in the file that's the front tab in Figma
  // desktop: take their picture now, so new versions show without opening them.
  async queueEdited(cx) {
    if (this.token || this.desktop.blocked()) return;
    const { active } = await this.desktop.read();
    for (const f of Object.values(this.files)) {
      if (!active.has(f.key)) continue;
      for (const fr of Object.values(f.frames)) {
        // At most once per frame every 3 minutes: Figma limits these calls per day.
        if (!fr.edited || Date.now() - fr.last > 120000 || (fr.captured ?? 0) > fr.last || Date.now() - (fr.captured ?? 0) < 180000) continue;
        fr.captured = Date.now();
        this.enqueue(f.key, fr.id, null, cx);
      }
    }
  }

  // Real file titles from Figma desktop's tabs; frame names from its MCP server for the
  // file in its front tab (a few per scan).
  async desktopNames() {
    let did = false;
    const { titles, active } = await this.desktop.read();
    for (const f of Object.values(this.files)) {
      const title = titles[f.key];
      if (title && f.name !== title) { f.name = title; did = true; }
      if (!active.has(f.key)) continue;
      // Figma desktop only knows nodes on the page you're looking at: ask again every 2 minutes.
      const missing = Object.values(f.frames).filter((fr) => !fr.name && !fr.gone && !(Date.now() - (fr.asked || 0) < 120000))
        .sort((a, b) => b.last - a.last).slice(0, 4);
      for (const fr of missing) {
        fr.asked = Date.now();
        const name = await this.desktop.nodeName(f.key, fr.id);
        if (name) { fr.name = name; did = true; }
      }
    }
    return did;
  }

  // File and frame names from Figma, a few per scan, cached in files.json.
  async resolveNames() {
    if (!this.token) return false;
    let did = false;
    const todo = Object.values(this.files).filter((f) => !f.hidden && !f.noAccess).sort((a, b) => b.last - a.last).slice(0, 8);
    for (const f of todo) {
      try {
        if (!f.name) {
          const m = await this.api(`/files/${f.key}/meta`);
          f.name = m.file?.name ?? f.key; did = true;
        }
        const missing = Object.values(f.frames).filter((fr) => !fr.name && !fr.gone).map((fr) => fr.id).slice(0, 20);
        if (missing.length) {
          const n = await this.api(`/files/${f.key}/nodes?ids=${encodeURIComponent(missing.join(","))}&depth=1`);
          for (const id of missing) {
            const doc = n.nodes?.[id]?.document;
            if (doc) f.frames[id].name = doc.name; else f.frames[id].gone = true;
          }
          did = true;
        }
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (/can't find|refused/.test(msg)) { f.noAccess = true; did = true; }
        if (/rate limit/.test(msg)) break;
      }
    }
    return did;
  }

  openFrame(fileKey, nodeId, cx) {
    this.key = { fileKey, nodeId: nodeId ?? null };
    this.link = `https://www.figma.com/design/${fileKey}/${nodeId ? `?node-id=${nodeId.replace(":", "-")}` : ""}`;
    this.view = "frame"; this.cur = null; this.meta = null; this.history = []; this.error = null; this.status = "loading";
    cx.spawn(async (cx) => {
      await this.loadHistory();
      if (this.pendingAt) { const k = this.history.findIndex((h) => h.at === this.pendingAt); if (k >= 0 && k < this.history.length - 1) this.cur = k; this.pendingAt = null; }
      this.tick(cx, !this.history.length); cx.notify();
    });
    cx.notify();
  }

  setFollow(on, cx) {
    this.follow = on; this.followedAt = Date.now();
    try { localStorage.setItem("follow", on ? "on" : "off"); } catch {}
    cx.notify();
  }

  // ---------- config ----------
  async loadToken() {
    try { const t = (await readTextFile(`${home()}/.herdr-design/figma-token`)).trim(); if (t) { this.token = t; return; } } catch {}
    try {
      const r = await exec("/bin/zsh", ["-lc", 'printf %s "$FIGMA_TOKEN"'], { timeout: 5000 });
      if (r.code === 0 && r.stdout.trim()) this.token = r.stdout.trim();
    } catch {}
  }

  applyLink(link) {
    const p = parseLink(link);
    if (!p) return false;
    this.link = link.trim(); this.key = p;
    return true;
  }

  setLink(link, cx) {
    const p = parseLink(link);
    if (!p) { this.error = "That isn't a Figma file link."; cx.notify(); return; }
    const f = this.files[p.fileKey] ??= { key: p.fileKey, name: null, last: Date.now(), edited: false, pinned: true, hidden: false, agents: {}, frames: {} };
    f.pinned = true; f.hidden = false;
    if (p.nodeId) f.frames[p.nodeId] ??= { id: p.nodeId, name: null, last: Date.now(), edited: false, by: [] };
    this.input.set_value?.("");
    cx.spawn(async () => { await this.saveFiles(); });
    this.openFrame(p.fileKey, p.nodeId, cx);
  }

  // One folder per frame: .data/<fileKey>/<nodeId>/ (history.json + snap-N.png).
  relDir() { return `${MOD}/.data/${this.key.fileKey}/${safe(this.key.nodeId ?? "first")}`; }
  dataDir() { return `${appHome()}/${this.relDir()}`; }
  async loadHistory() {
    if (!this.key) return;
    try { this.history = JSON.parse(await fs.readFile(`${this.dataDir()}/history.json`, "utf8")); } catch { this.history = []; }
  }
  async saveHistory() {
    await exec("mkdir", ["-p", this.dataDir()]);
    await fs.writeFile(`${this.dataDir()}/history.json`, JSON.stringify(this.history, null, 1));
  }

  // ---------- figma ----------
  async api(path) {
    const r = await fetch(`${API}${path}`, { headers: { "X-Figma-Token": this.token } });
    if (r.status === 429) { this.backoff = Date.now() + 30000; throw new Error("Figma rate limit hit. Waiting 30 s."); }
    if (r.status === 403) throw new Error("Figma refused the token. Check ~/.herdr-design/figma-token.");
    if (r.status === 404) throw new Error("Figma can't find that file or frame.");
    if (!r.ok) throw new Error(`Figma API ${r.status}: ${(await r.text()).slice(0, 160)}`);
    return r.json();
  }

  tick(cx, force = false) {
    if (checking() || this.busy || !this.key) return;
    if (!this.token) { this.status = "live"; this.tickDesktop(cx, force); return; }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const { fileKey } = this.key;
        let meta;
        try {
          const m = await this.api(`/files/${fileKey}/meta`);
          meta = { name: m.file?.name, lastModified: m.file?.last_touched_at ?? m.file?.lastModified, version: m.file?.version };
        } catch (e) {
          if (/rate limit|refused/.test(e.message)) throw e;
          const f = await this.api(`/files/${fileKey}?depth=1`);
          meta = { name: f.name, lastModified: f.lastModified, version: f.version };
        }
        const last = this.history[this.history.length - 1];
        const changed = force || !last || last.lastModified !== meta.lastModified;
        this.meta = meta;
        if (changed) await this.capture(meta, cx);
        this.status = "live"; this.error = null;
      } catch (e) {
        this.status = this.history.length ? "live" : "error";
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  // No token: Figma desktop's screenshot of the open frame, while its file is the front tab
  // there; a changed image becomes a version. Not on every tick: only after an agent edited this file in the last minute, at most every
  // 30 s, or when you press refresh. Each call counts against Figma's daily MCP limit.
  tickDesktop(cx, force = false) {
    if (!this.key?.nodeId || this.desktop.blocked()) return;
    const f = this.files[this.key.fileKey];
    const recent = Object.values(f?.agents ?? {}).some((a) => a.edits && Date.now() - a.last < 60000);
    if (!force && (!recent || Date.now() - (this.desktopShotAt ?? 0) < 30000)) return;
    this.desktopShotAt = Date.now();
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const { fileKey, nodeId } = this.key;
        this.desktopLive = await this.desktop.isActive(fileKey);
        const png = this.desktopLive ? await this.desktop.screenshot(fileKey, nodeId) : null;
        const last = this.history[this.history.length - 1];
        if (png && fnv(png) !== last?.hash) this.enqueue(fileKey, nodeId, png, cx);
      } catch (e) { console.log("figma-live desktop", String(e)); }
      this.busy = false;
      cx.notify();
    });
  }

  enqueue(fileKey, nodeId, png, cx) {
    const k = `${fileKey} ${nodeId}`, q = this.queue.find((x) => x.k === k);
    if (q) { if (png) q.png = png; } else this.queue.push({ k, fileKey, nodeId, png });
    this.drain(cx);
  }

  // One capture at a time.
  drain(cx) {
    if (this.capturing || !this.queue.length) return;
    this.capturing = true;
    const job = this.queue.shift();
    cx.spawn(async (cx) => {
      try { await this.captureDesktop(job); } catch (e) { console.log("figma-live capture", String(e)); }
      this.capturing = false;
      cx.notify();
      this.drain(cx);
    });
  }

  async readHist(dir) {
    try { return JSON.parse(await fs.readFile(`${dir}/history.json`, "utf8")); } catch { return []; }
  }

  // A version through Figma desktop: its screenshot, when the picture changed.
  async captureDesktop({ fileKey, nodeId, png }) {
    if (!(await this.desktop.isActive(fileKey))) return;
    png ??= await this.desktop.screenshot(fileKey, nodeId);
    if (!png) return;
    const dir = `${appHome()}/${MOD}/.data/${fileKey}/${safe(nodeId)}`;
    const open = this.key?.fileKey === fileKey && this.key?.nodeId === nodeId;
    const hist = open ? this.history : await this.readHist(dir);
    const prev = hist[hist.length - 1];
    const fr = this.files[fileKey]?.frames?.[nodeId];
    if (fr) fr.captured = Date.now();
    const hash = fnv(png);
    if (prev?.hash === hash) return;
    const at = Date.now(), file = `live-${at}.png`;
    await exec("mkdir", ["-p", dir]);
    await fs.writeFile(`${dir}/.tmp.b64`, png);
    const dec = await exec("base64", ["-D", "-i", `${dir}/.tmp.b64`, "-o", `${dir}/${file}`]);
    await exec("rm", ["-f", `${dir}/.tmp.b64`]);
    if (dec.code !== 0) return;
    const dims = (await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", `${dir}/${file}`])).stdout;
    const w = Number(dims.match(/pixelWidth: (\d+)/)?.[1] ?? 1), h = Number(dims.match(/pixelHeight: (\d+)/)?.[1] ?? 1);
    const { who, notes } = await this.credit(fileKey, prev?.at ?? 0);
    const msg = notes.map((n) => n.msg).filter(Boolean).join(" · ") || (prev ? "Changed in Figma" : "First live view");
    hist.push({ v: hist.length + 1, at, source: "desktop", frame: fr?.name ?? nodeId, nodeId, snap: file, w, h, hash, agents: who, msg });
    hist.forEach((x, i) => { x.v = i + 1; });
    await exec("mkdir", ["-p", dir]);
    await fs.writeFile(`${dir}/history.json`, JSON.stringify(hist, null, 1));
    delete this.fileHist[fileKey];
  }

  // Every frame's versions in a file, for the Graph. Re-read after a capture.
  async loadFileHist(fileKey) {
    const base = `${appHome()}/${MOD}/.data/${fileKey}`;
    const r = await exec("/bin/sh", ["-c", 'ls "$1" 2>/dev/null', "sh", base]);
    const out = {};
    for (const d of r.stdout.split("\n").filter(Boolean)) {
      const hist = await this.readHist(`${base}/${d}`);
      if (hist.length) out[hist[hist.length - 1].nodeId ?? d.replace("-", ":")] = hist;
    }
    this.fileHist[fileKey] = out;
  }

  // Who made the change since `since`: ledger notes, the agents the detector saw edit this
  // file, or else the agents working right now.
  async credit(fileKey, since) {
    const editors = Object.values(this.files[fileKey]?.agents ?? {}).filter((a) => a.edits && a.last > since - 15000).map((a) => a.name);
    const working = editors.length ? editors : [...new Set(agents().filter((a) => a.status === "working").map(agentName))];
    const notes = await this.ledgerSince(since);
    return { who: [...new Set([...notes.map((n) => n.agent).filter(Boolean), ...working])], notes };
  }

  async firstFrame(fileKey) {
    const f = await this.api(`/files/${fileKey}?depth=2`);
    const page = f.document?.children?.[0];
    const frame = page?.children?.find((n) => ["FRAME", "COMPONENT", "SECTION"].includes(n.type));
    if (!frame) throw new Error("No frame on the first page. Link to a frame (right-click it, Copy link).");
    return frame.id;
  }

  async capture(meta, cx) {
    const { fileKey } = this.key;
    if (!this.key.nodeId) { this.key.nodeId = await this.firstFrame(fileKey); await this.loadHistory(); }
    const nodeId = this.key.nodeId;
    const nodes = await this.api(`/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`);
    const entry = nodes.nodes?.[nodeId];
    if (!entry?.document) throw new Error("Figma can't find that frame. Copy its link again.");
    const box = entry.document.absoluteBoundingBox ?? { width: 1, height: 1 };
    // About 2x the panel width, so it stays sharp; Figma allows 0.01–4.
    const scale = Math.min(2, Math.max(0.1, (this.width * 2) / Math.max(1, box.width)));
    const img = await this.api(`/images/${fileKey}?ids=${encodeURIComponent(nodeId)}&format=png&scale=${scale.toFixed(2)}`);
    const url = img.images?.[nodeId];
    if (!url) throw new Error("Figma didn't render the frame. It may be empty or too large.");
    const v = this.history.length + 1;
    await exec("mkdir", ["-p", this.dataDir()]);
    const file = `snap-${v}.png`;
    const dl = await exec("curl", ["-sfL", "--max-time", "30", "-o", `${this.dataDir()}/${file}`, url], { timeout: 35000 });
    if (dl.code !== 0) throw new Error("Couldn't download the frame image.");

    const prev = this.history[this.history.length - 1];
    // Credit the agents whose Figma edits on this file the detector saw since the last version;
    // if none, the agents working right now.
    const { who, notes } = await this.credit(fileKey, prev?.at ?? 0);
    const summary = notes.map((n) => n.msg).filter(Boolean).join(" · ") || (prev ? "Frame changed" : "First snapshot");
    this.history.push({
      v, at: Date.now(), lastModified: meta.lastModified, frame: entry.document.name, nodeId,
      snap: file, w: box.width, h: box.height, agents: who, msg: summary,
    });
    if (this.cur !== null) this.cur = this.cur; // keep looking at the old one if you were
    await this.saveHistory();
  }

  async ledgerSince(t) {
    try {
      const text = await readTextFile(`${home()}/.herdr-design/ledger.jsonl`);
      return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e && (typeof e.ts === "number" ? e.ts : Date.parse(e.ts ?? "")) > t);
    } catch { return []; }
  }

  // ---------- ui helpers ----------
  color(name) {
    const t = theme();
    const pal = [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1];
    let h = 0; for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return pal[h % pal.length];
  }

  iconButton(id, icon, tip, action) {
    const t = theme();
    return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(tip).on_click(action)
      .child(svg(icon).size(14));
  }

  button(id, label, action, on = false) {
    const t = theme();
    return div().id(id).h(24).px(9).flex_none().flex().items_center().rounded(6).text_size(11.5)
      .border(1).border_color(on ? t.input : t.border).bg(on ? t.selected : t.background)
      .text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .cursor_pointer().on_click(action).child(label);
  }

  pill(text, color) {
    return div().flex_none().px(7).rounded(10).text_size(10.5).border(1).border_color(color).text_color(color).child(text);
  }

  scroll(id, content) {
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().child(content))
      .child(Scrollbar.vertical(id).absolute().inset_0());
  }

  // ---------- views ----------
  agentChip(id, name, status, extra) {
    const t = theme();
    const dot = status === "working" ? t.working : status === "blocked" ? t.blocked : status === "done" ? t.done : this.color(name);
    return h_flex().id(id).h(20).px(7).gap(5).flex_none().items_center().rounded(10).border(1).border_color(t.border)
      .text_size(11).text_color(t.foreground)
      .child(div().size(7).rounded(4).bg(dot).when(status === "working", (d) => d.loop("opacity", { from: 0.35, to: 1, period: 1100 })))
      .child(name).when(Boolean(extra), (e) => e.child(div().text_color(t.dim).child(extra)));
  }

  fileCard(f) {
    const t = theme();
    const live = Object.fromEntries(agents().map((a) => [a.address, a.status]));
    const frames = Object.values(f.frames).filter((fr) => !fr.gone).sort((a, b) => b.last - a.last);
    const ags = Object.entries(f.agents).sort((a, b) => b[1].last - a[1].last);
    const open = this.key?.fileKey === f.key;
    const small = (id, label, action) => div().id(id).px(6).rounded(4).text_size(11).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .on_click((e, cx) => { cx.stop_propagation(); action(cx); }).child(label);
    return v_flex().rounded(8).border(1).border_color(open ? t.input : t.border).bg(t.background)
      .child(h_flex().id(`f-${f.key}`).px(10).py(8).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).rounded(8)
        .on_click((_e, cx) => this.openFrame(f.key, frames[0]?.id ?? null, cx))
        .child(svg(`${MOD}/frame.svg`).size(14).flex_none().text_color(f.edited ? t.accent : t.dim))
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(12.5).font_semibold().truncate().text_color(t.foreground).child(`${f.pinned ? "★ " : ""}${f.name ?? f.linkName ?? f.key}`))
          .child(div().text_size(11).text_color(t.dim).truncate()
            .child(`${f.noAccess ? "no access with your token" : `${frames.length} frame${frames.length === 1 ? "" : "s"}`} · ${f.edited ? "edited" : "viewed"} · ${ago(f.last)}`)))
        .child(small(`pin-${f.key}`, f.pinned ? "Unpin" : "Pin", (cx) => { f.pinned = !f.pinned; cx.spawn(async () => this.saveFiles()); cx.notify(); }))
        .child(small(`hide-${f.key}`, f.hidden ? "Show" : "Hide", (cx) => { f.hidden = !f.hidden; cx.spawn(async () => this.saveFiles()); cx.notify(); })))
      .when(ags.length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).px(10).pb(8).children(
        ags.map(([addr, a]) => this.agentChip(`fa-${f.key}-${addr}`, a.name, live[addr], a.edits ? `${a.edits} edits` : "viewed")))))
      .when(frames.length > 0, (e) => e.child(v_flex().border_t(1).border_color(t.border).children(frames.slice(0, 8).map((fr) => {
        const on = open && this.key.nodeId === fr.id;
        return h_flex().id(`fr-${f.key}-${fr.id}`).px(10).py(6).gap(8).items_center().cursor_pointer()
          .bg(on ? t.selected : t.background).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openFrame(f.key, fr.id, cx))
          .child(div().size(6).flex_none().rounded(3).bg(fr.edited ? t.accent : t.border))
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_size(12).truncate().text_color(t.foreground).child(fr.name ?? fr.id))
            .child(div().text_size(10.5).truncate().text_color(t.dim).child(`${fr.lastBy ?? fr.by.join(", ")} · ${ago(fr.last)}`)));
      }))))
      .when(frames.length > 8, (e) => e.child(div().px(10).pb(6).text_size(11).text_color(t.dim).child(`+${frames.length - 8} more frames`)));
  }

  filesView() {
    const t = theme();
    const all = Object.values(this.files);
    const shown = all.filter((f) => this.showHidden || !f.hidden)
      .sort((a, b) => (b.pinned - a.pinned) || (b.last - a.last));
    const active = shown.filter((f) => f.pinned || Date.now() - f.last < ACTIVE_MS);
    const older = shown.filter((f) => !active.includes(f));
    const hidden = all.filter((f) => f.hidden).length;
    const label = (text) => div().pt(6).text_size(11).font_semibold().text_color(t.muted).child(text.toUpperCase());

    let body;
    if (this.group === "agent") {
      const by = {};
      for (const f of shown) for (const [addr, a] of Object.entries(f.agents)) (by[a.name] ??= []).push({ f, a });
      body = Object.entries(by).sort((x, y) => Math.max(...y[1].map((i) => i.a.last)) - Math.max(...x[1].map((i) => i.a.last)))
        .map(([name, items]) => v_flex().gap(4)
          .child(h_flex().gap(6).items_center().pt(6).child(div().size(8).rounded(4).bg(this.color(name))).child(div().text_size(12).font_semibold().child(name)))
          .children(items.sort((x, y) => y.a.last - x.a.last).map(({ f, a }) => h_flex().id(`ga-${name}-${f.key}`).px(10).py(6).gap(8).rounded(6)
            .border(1).border_color(t.border).bg(t.background).hover((s) => s.bg(t.hover)).cursor_pointer()
            .on_click((_e, cx) => this.openFrame(f.key, this.recentFrame(f.key), cx))
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(f.name ?? f.linkName ?? f.key))
            .child(div().text_size(11).text_color(t.dim).child(`${a.edits ? `${a.edits} edits` : "viewed"} · ${ago(a.last)}`)))));
    } else {
      body = [
        ...(active.length ? [label("Active"), ...active.map((f) => this.fileCard(f))] : []),
        ...(older.length ? [label("Earlier"), ...older.map((f) => this.fileCard(f))] : []),
      ];
    }
    const content = v_flex().p(12).gap(8)
      .when(!all.length, (e) => e.child(v_flex().gap(6).py(10)
        .child(div().text_size(12.5).text_color(t.muted).child("No Figma files found yet."))
        .child(div().text_size(11.5).text_color(t.dim).child("They show up here as soon as an agent calls a Figma tool or a Figma link appears in its session."))))
      .children(body)
      .when(hidden > 0, (e) => e.child(div().id("show-hidden").pt(4).text_size(11.5).text_color(t.dim).cursor_pointer()
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { this.showHidden = !this.showHidden; cx.notify(); })
        .child(this.showHidden ? "Hide hidden files" : `Show ${hidden} hidden file${hidden === 1 ? "" : "s"}`)))
      .child(h_flex().mt(6).h(28).px(8).rounded(6).border(1).border_color(t.border).bg(t.background).items_center()
        .child(Input.new(this.input).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
      .when(Boolean(this.error), (e) => e.child(div().text_size(11.5).text_color(t.ansi1).child(this.error)))
      .when(!this.token, (e) => e.child(div().pt(4).text_size(11).text_color(t.dim)
        .child("Previews come from the screenshots your agents take. With the Figma desktop app open on the file, the panel also takes its own screenshot after each agent edit. Optional: save a Figma token in ~/.herdr-design/figma-token to render every change.")));
    return this.scroll("files-scroll", content);
  }

  // Where a version came from: an agent's screenshot, Figma desktop, or the API's render.
  versionCard(h) {
    const t = theme();
    return v_flex().mx(12).mt(10).p(10).gap(4).rounded(8).border(1).border_color(t.border).bg(t.background)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(h.source === "desktop" ? "Live from Figma desktop" : h.source === "agent" ? `Screenshot from ${h.agents[0] ?? "an agent"}`
          : h.source === "design" ? `Layers read by ${h.agents[0] ?? "an agent"}` : `Rendered by Figma${h.agents.length ? ` · ${h.agents.join(", ")}` : ""}`))
        .child(this.pill(ago(h.at), t.dim)))
      .child(div().text_size(11.5).text_color(t.dim).child(h.source === "desktop"
        ? `${h.msg}${h.agents.length ? ` · ${h.agents.join(", ")}` : ""}. Taken after an agent edit while this file is the front tab in Figma desktop.`
        : h.source === "agent" ? "Taken by the agent in its session. New versions appear each time an agent takes a screenshot of this frame."
        : h.source === "design" ? `${h.msg}. The picture is the last one taken; what changed is in Changes.`
        : h.msg ?? ""));
  }

  previewView() {
    const t = theme();
    const idx = this.cur ?? this.history.length - 1;
    const h = this.history[idx];
    if (!h) return v_flex().p(14).text_size(12).text_color(t.dim).child(this.status === "error" ? this.error : this.token ? "Rendering the frame…" : this.desktopLive ? "Getting the frame from Figma desktop…" : "No screenshot of this frame yet. Open this file in the Figma desktop app (with its Dev Mode MCP server on) to watch it live, or it shows up when an agent takes a screenshot.");
    const w = Math.max(100, this.width - 24);
    const k = w / Math.max(1, h.w);
    const imgH = Math.round(h.h * k);
    const live = this.cur === null;
    const content = v_flex().pb(14)
      .child(this.versionCard(h))
      .child(h_flex().px(12).pt(10).gap(6).items_center()
        .child(this.button("prev", "‹", (_e, cx) => { if (idx > 0) { this.cur = idx - 1; cx.notify(); } }))
        .child(div().text_size(11.5).text_color(t.muted).child(`v${h.v} of ${this.history.length}`))
        .child(this.button("next", "›", (_e, cx) => { if (idx < this.history.length - 1) { this.cur = idx + 1 === this.history.length - 1 ? null : idx + 1; cx.notify(); } }))
        .child(this.button("live", "Live", (_e, cx) => { this.cur = null; cx.notify(); }, live)))
      .when(!h.snap, (e) => e.child(div().mx(12).mt(8).p(10).rounded(4).bg(t.raised).text_size(11.5).text_color(t.dim).child("No picture of this version.")))
      .when(Boolean(h.snap), (e) => e.child(div().mx(12).mt(8).w(w).h(imgH).relative().rounded(4).overflow_hidden().bg(t.raised)
        .child(image(`${this.relDir()}/${h.snap}`).absolute().left(0).top(0).w(w).h(imgH))));
    return this.scroll("preview-scroll", content);
  }

  // Diffs are kept per pair of versions: render runs often and a diff of a big frame isn't free.
  diffOf(prev, cur) {
    const k = `${cur.nodeId} ${prev?.at ?? 0} ${cur.at}`;
    this.diffCache ??= new Map();
    let d = this.diffCache.get(k);
    if (!d) {
      d = diffLines(prev?.lines ?? [], cur.lines ?? []);
      if (this.diffCache.size > 200) this.diffCache.clear();
      this.diffCache.set(k, d);
    }
    return d;
  }

  // The open file's frames whose newest version changed, like a git Changes panel:
  // M (changed) or A (first read), +added −removed lines, and the diff of the one picked.
  changesRows() {
    const hists = this.fileHist[this.key?.fileKey] ?? {};
    const rows = [];
    for (const [nodeId, hist] of Object.entries(hists)) {
      const withLines = hist.filter((h) => h.lines);
      const cur = withLines[withLines.length - 1];
      if (!cur) continue;
      const prev = withLines[withLines.length - 2];
      const diff = this.diffOf(prev, cur);
      if (prev && !(diff.add + diff.del)) continue;
      const name = this.files[this.key.fileKey]?.frames?.[nodeId]?.name ?? cur.frame ?? nodeId;
      rows.push({ nodeId, name, cur, prev, diff, status: prev ? "M" : "A" });
    }
    return rows.sort((a, b) => b.cur.at - a.cur.at);
  }

  changesView() {
    const t = theme(), mono = settings().font_family ?? "JetBrains Mono", size = 11.5;
    const rows = this.changesRows();
    if (!rows.length) return v_flex().p(14).gap(6).text_size(12).text_color(t.dim)
      .child("No changes yet.")
      .child("A frame shows up here once an agent reads its design (get_design_context). Each later read that differs shows what changed, layer by layer.");
    const sel = rows.find((r) => r.nodeId === this.changeSel) ?? rows[0];
    const add = rows.reduce((n, r) => n + r.diff.add, 0), del = rows.reduce((n, r) => n + r.diff.del, 0);
    const list = v_flex().px(8).pb(6)
      .children(rows.slice(0, 40).map((r) => h_flex().id(`ch-${r.nodeId}`).h(26).px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .bg(r === sel ? t.selected : t.surface).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.changeSel = r.nodeId; cx.notify(); })
        .child(div().w(12).flex_none().text_size(11).text_color(r.status === "A" ? t.ansi2 : t.ansi1).child(r.status))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(r.name))
        .when(r.diff.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${r.diff.add}`)))
        .when(r.diff.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${r.diff.del}`)))));
    const by = sel.cur.agents?.length ? sel.cur.agents.join(", ") : "you";
    const hunkHead = h_flex().h(24).px(10).gap(8).items_center().bg(t.raised).text_color(t.dim).text_size(size)
      .child(div().flex_1().min_w(0).truncate().child(`@@ ${sel.prev ? `v${sel.prev.v} → ` : ""}v${sel.cur.v} · ${by} · ${ago(sel.cur.at)} @@ ${sel.name}`))
      .child(div().id("ch-open").flex_none().px(6).rounded(4).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_click((_e, cx) => { this.openFrame(this.key.fileKey, sel.nodeId, cx); this.tab = "preview"; }).child("Preview ›"));
    const gutter = Math.max(2, String(sel.cur.lines.length).length) * 8 + 4;
    const line = (r, i) => r.kind === "@"
      ? div().id(`dl-${i}`).w_full().px(10).h(20).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text)
      : h_flex().id(`dl-${i}`).w_full().h(20).flex_none().gap(10).items_center()
        .when(r.kind === "+", (e) => e.bg(t.ansi2 + "18")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "18"))
        .child(div().w(gutter).flex_none().text_right().text_color(t.dim).child(String(r.number)))
        .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : t.dim).child(r.kind === " " ? "" : r.kind))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text));
    const content = v_flex()
      .child(h_flex().px(12).pt(10).pb(8).gap(8).items_center()
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Changes"))
        .child(div().px(6).h(18).flex().items_center().rounded(5).border(1).border_color(t.border).text_size(11).text_color(t.dim)
          .child(`${rows.length} frame${rows.length === 1 ? "" : "s"}`))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      .child(list)
      .child(v_flex().mx(8).mb(14).rounded(6).overflow_hidden().border(1).border_color(t.border).font_family(mono).text_size(size)
        .child(hunkHead)
        .children(sel.diff.rows.filter((r, i) => r.kind !== "@" || i > 0).slice(0, 400).map(line)));
    return this.scroll("changes-scroll", content);
  }

  // Every version in the file (or this frame), newest first, as a commit graph: one lane per
  // agent, a dot on the agent that made the version, a line while the agent has more below.
  graphView() {
    const t = theme(), mono = settings().font_family ?? "JetBrains Mono";
    const hists = this.fileHist[this.key?.fileKey] ?? {};
    const frameName = (id) => this.files[this.key.fileKey]?.frames?.[id]?.name;
    let all = (this.graphScope === "frame" ? [this.history] : Object.values(hists)).flat()
      .map((h) => ({ ...h, frame: frameName(h.nodeId) ?? h.frame }));
    if (this.graphScope === "file" && !hists[this.key?.nodeId]) all = all.concat(this.history);
    all = [...new Map(all.map((h) => [`${h.nodeId} ${h.at}`, h])).values()].sort((a, b) => b.at - a.at).slice(0, 300);
    const who = (h) => h.agents?.[0] ?? "you";
    const rows = all.filter((h) => !this.filter || (h.agents ?? []).includes(this.filter));
    const lanes = [...new Set(rows.map(who))];
    const LANE = 12, PAD = 8, ROW = 26, gw = PAD * 2 + Math.max(1, lanes.length) * LANE;
    const first = {}, last = {};
    rows.forEach((h, i) => { const l = lanes.indexOf(who(h)); first[l] ??= i; last[l] = i; });
    const x = (l) => PAD + l * LANE + LANE / 2;
    const graphCell = (h, i) => {
      const me = lanes.indexOf(who(h));
      return div().relative().flex_none().w(gw).h(ROW)
        .children(lanes.map((_, l) => {
          if (first[l] === undefined || i < first[l] || i > last[l]) return null;
          const top = i === first[l] ? ROW / 2 : 0, bottom = i === last[l] ? ROW / 2 : ROW;
          return div().absolute().left(x(l) - 0.75).top(top).w(1.5).h(bottom - top).bg(this.color(lanes[l]));
        }).filter(Boolean))
        .child(div().absolute().left(x(me) - 4).top(ROW / 2 - 4).size(8).rounded(4).bg(this.color(lanes[me]))
          .when(this.key?.nodeId === h.nodeId && (this.cur ?? this.history.length - 1) === this.history.findIndex((x2) => x2.at === h.at), (d) => d.bg(t.background).border(2).border_color(this.color(lanes[me]))));
    };
    const head = (label, w) => div().when(w !== undefined, (d) => d.w(w).flex_none()).when(w === undefined, (d) => d.flex_1().min_w(0)).text_size(11).text_color(t.dim).child(label);
    const scopeSeg = (id, label) => div().id(`gs-${id}`).h(22).px(8).flex().items_center().rounded(6).text_size(11)
      .bg(this.graphScope === id ? t.selected : t.surface).text_color(this.graphScope === id ? t.foreground : t.dim)
      .hover((s) => s.bg(t.hover)).cursor_pointer().on_click((_e, cx) => { this.graphScope = id; cx.notify(); }).child(label);
    const names = [...new Set(all.map(who))];
    const content = v_flex().pb(14)
      .child(h_flex().px(12).pt(10).pb(6).gap(6).items_center()
        .child(scopeSeg("file", "All frames")).child(scopeSeg("frame", "This frame"))
        .child(div().flex_1())
        .children(names.slice(0, 5).map((n) => h_flex().id(`ag-${n}`).h(20).px(6).gap(4).items_center().rounded(10).border(1)
          .border_color(this.filter === n ? this.color(n) : t.border).text_size(10.5).text_color(t.foreground).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.filter = this.filter === n ? null : n; cx.notify(); })
          .child(div().size(6).rounded(3).bg(this.color(n))).child(n))))
      .child(h_flex().px(12).h(22).gap(8).items_center().border_b(1).border_color(t.border)
        .child(head("Graph", gw - 12)).child(head("Description")).child(head("Date", 34)).child(head("Author", 70)).child(head("Version", 52)))
      .when(!rows.length, (e) => e.child(div().p(12).text_size(12).text_color(t.dim).child("No versions yet.")))
      .children(rows.map((h, i) => {
        const c = this.color(who(h));
        return h_flex().id(`gr-${i}`).px(6).h(ROW).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (this.key?.nodeId !== h.nodeId) { this.pendingAt = h.at; this.openFrame(this.key.fileKey, h.nodeId, cx); }
            else { const k = this.history.findIndex((x2) => x2.at === h.at); this.cur = k === this.history.length - 1 ? null : k; }
            this.tab = "preview"; cx.notify();
          })
          .child(graphCell(h, i))
          .child(h_flex().flex_1().min_w(0).gap(5).items_center()
            .when(this.graphScope === "file", (e) => e.child(div().flex_none().max_w(110).h(17).px(5).flex().items_center().rounded(4).border(1).border_color(c)
              .text_size(10.5).text_color(t.foreground).child(div().truncate().child(h.frame ?? h.nodeId))))
            .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(h.msg ?? "")))
          .child(div().w(34).flex_none().text_size(11).text_color(t.dim).child(ago(h.at)))
          .child(div().w(70).flex_none().truncate().text_size(11).text_color(t.muted).child(who(h)))
          .child(div().w(52).flex_none().font_family(mono).text_size(10.5).text_color(t.dim)
            .child(`v${h.v}`));
      }));
    return this.scroll("graph-scroll", content);
  }

  render(cx) {
    const t = theme();
    const inFrame = Boolean(this.key && this.view === "frame");
    const last = this.history[this.history.length - 1];
    const live = this.cur === null;
    const statusText = !inFrame ? (this.scanning ? "scanning" : "watching agents") : !this.token ? (live ? "from agents" : `viewing v${this.history[this.cur]?.v}`)
      : this.status === "error" ? "error" : live ? "live" : `viewing v${this.history[this.cur]?.v}`;
    const statusColor = !inFrame ? t.ansi2 : this.status === "error" ? t.ansi1 : live ? t.ansi2 : t.ansi3;
    const tabBtn = (id, label) => div().id(`tab-${id}`).h(24).px(10).flex().items_center().rounded(6).text_size(12)
      .bg(this.tab === id ? t.selected : t.surface).text_color(this.tab === id ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).cursor_pointer().on_click((_e, cx) => { this.tab = id; cx.notify(); }).child(label);
    const seg = (id, label, on, action, tip) => div().id(id).h(22).px(8).flex().items_center().rounded(6).text_size(11)
      .bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().when(Boolean(tip), (e) => e.tooltip(tip))
      .on_click(action).child(label);

    const file = this.key ? this.files[this.key.fileKey] : null;
    const frameName = (this.key?.nodeId && file?.frames?.[this.key.nodeId]?.name) || last?.frame || "";

    return v_flex().id("root").size_full().bg(t.surface).text_color(t.foreground)
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 2) { this.width = size.width; cx.notify(); } })
      .child(h_flex().px(12).pt(10).pb(4).gap(8).items_center()
        .when(inFrame, (e) => e.child(div().id("back").h(22).px(6).flex().items_center().rounded(6).text_size(12).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip("All Figma files")
          .on_click((_e, cx) => { this.view = "files"; cx.notify(); }).child("‹ Files")))
        .child(div().text_size(13).font_semibold().child("Figma"))
        .child(h_flex().gap(5).items_center()
          .child(div().size(7).rounded(4).bg(statusColor).when(live && this.status !== "error", (d) => d.loop("opacity", { from: 0.35, to: 1, period: 1600 })))
          .child(div().text_size(11).text_color(statusColor).child(statusText)))
        .child(div().flex_1())
        .when(this.busy, (e) => e.child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.dim).spin(900)))
        .when(true, (e) => e.child(seg("follow", this.follow ? "Follow on" : "Follow off", this.follow,
          (_e, cx) => this.setFollow(!this.follow, cx), "Open the frame an agent just edited")))
        .child(this.iconButton("refresh", `${MOD}/refresh.svg`, "Check now", (_e, cx) => {
          cx.spawn(async (cx) => { await this.loadToken(); this.scan(cx); if (inFrame) this.tick(cx, true); cx.notify(); });
        }))
        .when(inFrame && Boolean(this.link), (e) => e.child(this.iconButton("open", `${MOD}/external.svg`, "Open in Figma", () => { exec("open", [this.link]); }))))
      .when(!inFrame, (e) => e
        .child(h_flex().px(12).pb(8).gap(4).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().text_size(11.5).text_color(t.dim).child(((n) => `${n} file${n === 1 ? "" : "s"} from your agent sessions`)(Object.values(this.files).filter((f) => !f.hidden).length)))
          .child(seg("g-file", "By file", this.group === "file", (_e, cx) => { this.group = "file"; cx.notify(); }))
          .child(seg("g-agent", "By agent", this.group === "agent", (_e, cx) => { this.group = "agent"; cx.notify(); })))
        .child(this.filesView()))
      .when(inFrame, (e) => e
        .child(h_flex().px(12).pb(8).gap(8).text_size(11.5).text_color(t.dim)
          .child(div().min_w(0).truncate().child(`${file?.name ?? file?.linkName ?? this.meta?.name ?? ""}${frameName ? ` › ${frameName}` : ""}`))
          .child(div().flex_1())
          .when(Boolean(last), (e2) => e2.child(div().flex_none().child(`v${last.v} · ${ago(last.at)}`))))
        .when(Boolean(this.error && this.history.length), (e2) => e2.child(div().px(12).pb(6).text_size(11).text_color(t.ansi3).child(this.error)))
        .child(h_flex().px(12).pb(8).gap(4).border_b(1).border_color(t.border)
          .child(tabBtn("preview", "Preview"))
          .child(tabBtn("changes", ((n) => `Changes${n ? ` ${n}` : ""}`)(this.changesRows().length)))
          .child(tabBtn("graph", ((n) => `Graph${n ? ` ${n}` : ""}`)(this.history.length))))
        .child(this.tab === "graph" ? this.graphView() : this.tab === "changes" ? this.changesView() : this.previewView()));
  }
}
