// Figma live preview for the right panel (the "figma" child of the panel stack).
// Polls one Figma frame through the REST API. When the file changes it saves a
// PNG snapshot plus a design-system check (token coverage, raw values, library
// components) as a new version, and credits the herdr agents that were working
// at that moment. Agents can add a message with a line in
// ~/.herdr-design/ledger.jsonl: {"agent":"copy","msg":"hero headline"}.
//
// Two modes per file: "system" checks token coverage and raw values; "creative"
// (for free-form work with no design system) hides those and shows what the
// design uses instead: colors, fonts, type sizes and near-duplicates. Auto picks
// creative when a frame binds no tokens, styles or library components; the
// toggle in the tab row overrides it for that file.
//
// Token: ~/.herdr-design/figma-token (or $FIGMA_TOKEN in your login shell).
// Data: ~/.config/herdr-app/mods/figma-live/.data/<fileKey>/ (hidden: no reloads).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { agents, exec, theme, window, checking, notify, appHome, home, readTextFile } from "herdr";
import * as fs from "fs/promises";
import { analyze, parseLink } from "./analyze.js";
import { Detector } from "./detect.js";

const API = "https://api.figma.com/v1";
const POLL_MS = 4000;
const SCAN_MS = 5000;
const ACTIVE_MS = 30 * 60 * 1000;   // a file counts as active this long after an agent touched it
const safe = (id) => String(id).replace(/[^0-9A-Za-z]+/g, "-");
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
    this.tab = "preview";          // preview | history | tokens
    this.cur = null;               // history index shown; null = latest (live)
    this.marks = true;             // raw-value outlines on the image
    this.filter = null;            // agent name filter in History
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
      try {
        for (const e of await this.detector.scan()) {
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
          if (e.fileName && !f.name && !f.linkName) f.linkName = e.fileName;
          if (e.kind === "name" && f.frames[e.nodeId] && !f.frames[e.nodeId].name) f.frames[e.nodeId].name = e.name;
          if (e.kind === "shot" && e.nodeId) {
            if (await this.saveShot(e)) { f.frames[e.nodeId].shots = (f.frames[e.nodeId].shots ?? 0) + 1; if (e.at > this.followedAt && (!newest || e.at > newest.at)) newest = e; }
          }
          if (e.edit && e.at > this.followedAt && (!newest || e.at > newest.at)) newest = e;
          changed = true;
        }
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
      agents: [e.agent.name], msg: `Screenshot from ${e.agent.name}`, ds: null });
    hist.sort((a, b) => a.at - b.at).forEach((x, i) => { x.v = i + 1; });
    await fs.writeFile(`${dir}/history.json`, JSON.stringify(hist, null, 1));
    if (this.key?.fileKey === e.fileKey && this.key?.nodeId === e.nodeId) this.history = hist;
    return true;
  }

  recentFrame(fileKey) {
    const fr = Object.values(this.files[fileKey]?.frames ?? {}).sort((a, b) => b.last - a.last)[0];
    return fr?.id ?? null;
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
    cx.spawn(async (cx) => { await this.loadHistory(); this.tick(cx, !this.history.length); cx.notify(); });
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

  // ---------- mode ----------
  storedMode() {
    if (!this.key) return null;
    try { const v = localStorage.getItem(`mode:${this.key.fileKey}`); return v === "creative" || v === "system" ? v : null; } catch { return null; }
  }
  autoMode() {
    const d = [...this.history].reverse().find((h) => h.ds)?.ds;
    return d && !d.bound && !d.libComps && !d.styles?.length ? "creative" : "system";
  }
  mode() { return this.storedMode() ?? this.autoMode(); }
  setMode(m, cx) {
    try { localStorage.setItem(`mode:${this.key.fileKey}`, m); } catch {}
    cx.notify();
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
    if (!this.token) { this.status = "live"; return; }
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
    const ds = analyze(entry);
    // About 2x the panel width, so it stays sharp; Figma allows 0.01–4.
    const scale = Math.min(2, Math.max(0.1, (this.width * 2) / Math.max(1, ds.frame.width)));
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
    const since = prev?.at ?? 0;
    const editors = Object.values(this.files[fileKey]?.agents ?? {}).filter((a) => a.edits && a.last > since - 15000).map((a) => a.name);
    const working = editors.length ? editors : [...new Set(agents().filter((a) => a.status === "working").map(agentName))];
    const notes = await this.ledgerSince(since);
    const who = [...new Set([...notes.map((n) => n.agent).filter(Boolean), ...working])];
    const summary = notes.map((n) => n.msg).filter(Boolean).join(" · ") || (this.mode() === "creative" ? this.creativeDiff(prev?.ds, ds) : this.diffText(prev?.ds, ds));
    this.history.push({
      v, at: Date.now(), lastModified: meta.lastModified, frame: ds.frame.name, nodeId,
      snap: file, w: ds.frame.width, h: ds.frame.height, agents: who, msg: summary,
      ds: { ...ds, issues: ds.issues.slice(0, 60) },
    });
    if (this.cur !== null) this.cur = this.cur; // keep looking at the old one if you were
    await this.saveHistory();
  }

  diffText(a, b) {
    if (!a) return "First snapshot";
    const parts = [];
    if (b.coverage !== a.coverage) parts.push(`coverage ${a.coverage}% → ${b.coverage}%`);
    if (b.raw !== a.raw) parts.push(`${b.raw - a.raw > 0 ? "+" : ""}${b.raw - a.raw} raw values`);
    if (b.libComps !== a.libComps) parts.push(`${b.libComps} library components`);
    return parts.join(", ") || "Frame changed";
  }

  // What changed, in a designer's words: colors and fonts added or dropped.
  creativeDiff(a, b) {
    if (!a) return "First snapshot";
    const pa = a.palette, pb = b.palette;
    if (!pa || !pb) return "Frame changed";
    const parts = [];
    const diff = (x, y, key) => [y.filter((v) => !x.some((w) => w[key] === v[key])), x.filter((v) => !y.some((w) => w[key] === v[key]))];
    const [addC, dropC] = diff(pa.colors, pb.colors, "hex");
    if (addC.length) parts.push(`added ${addC.length} color${addC.length > 1 ? "s" : ""} (${addC.slice(0, 3).map((c) => c.hex).join(", ")})`);
    if (dropC.length) parts.push(`dropped ${dropC.length} color${dropC.length > 1 ? "s" : ""}`);
    const [addF, dropF] = diff(pa.fonts, pb.fonts, "family");
    for (const f of addF) parts.push(`new font: ${f.family}`);
    for (const f of dropF) parts.push(`dropped font: ${f.family}`);
    if (pb.sizes.length !== pa.sizes.length) parts.push(`${pb.sizes.length} type sizes (was ${pa.sizes.length})`);
    if (pb.images !== pa.images) parts.push(`${pb.images} images`);
    return parts.join(", ") || "Layout or content changed";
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
        .child("Previews come from the screenshots your agents take. Optional: save a Figma token in ~/.herdr-design/figma-token to refresh after every edit and check the design system.")));
    return this.scroll("files-scroll", content);
  }

  // A version that came from an agent's own get_screenshot: no design-system data with it.
  agentShotCard(h) {
    const t = theme();
    return v_flex().mx(12).mt(10).p(10).gap(4).rounded(8).border(1).border_color(t.border).bg(t.background)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Screenshot from ${h.agents[0] ?? "an agent"}`))
        .child(this.pill(ago(h.at), t.dim)))
      .child(div().text_size(11.5).text_color(t.dim).child(this.token
        ? "Taken by the agent in its session. The design-system check runs on versions the panel renders itself."
        : "Taken by the agent in its session. New versions appear each time an agent takes a screenshot of this frame."));
  }

  dsCard(h) {
    const t = theme();
    const d = h.ds;
    const good = t.ansi2, warn = t.ansi3, bad = t.ansi1;
    const lvl = d.coverage >= 90 ? good : d.coverage >= 60 ? warn : bad;
    const libs = d.styles.filter((s) => s.remote).length + d.comps.filter((c) => c.remote).length;
    const syncPill = libs ? this.pill("library linked", good) : d.bound ? this.pill("local tokens only", warn) : this.pill("no design system", bad);
    const stat = (n, label, color) => v_flex().flex_1().min_w(0)
      .child(div().text_size(14).font_semibold().text_color(color ?? t.foreground).child(String(n)))
      .child(div().text_size(10.5).text_color(t.dim).truncate().child(label));
    const barW = Math.max(40, this.width - 28 - 24 - 110 - 40);
    return v_flex().mx(12).mt(10).p(10).gap(8).rounded(8).border(1).border_color(t.border).bg(t.background)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Design system"))
        .child(syncPill))
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(11.5).text_color(t.muted).flex_none().child("Token coverage"))
        .child(div().w(barW).h(6).rounded(3).bg(t.raised).child(div().h_full().rounded(3).bg(lvl).w(Math.round(barW * d.coverage / 100))))
        .child(div().text_size(12).font_semibold().text_color(lvl).child(`${d.coverage}%`)))
      .child(h_flex().gap(6)
        .child(stat(d.bound, "bound values"))
        .child(stat(d.raw, "raw values", d.raw > 3 ? bad : d.raw ? warn : null))
        .child(stat(d.libComps, "library comps"))
        .child(stat(d.localComps, "local comps", d.localComps ? warn : null)))
      .when(d.issues.length > 0, (e) => e.child(v_flex().gap(3).children(
        d.issues.slice(0, 4).map((i, k) => h_flex().id(`iss-${k}`).gap(6).items_start()
          .child(div().mt(5).size(6).flex_none().rounded(3).bg(warn))
          .child(div().min_w(0).text_size(11.5).text_color(t.muted).child(`${i.node}: ${i.what} is not a token`))))
        .when(d.issues.length > 4, (e2) => e2.child(div().text_size(11).text_color(t.dim).child(`+${d.issues.length - 4} more in Tokens`)))));
  }

  swatch(id, hex, size = 22) {
    const t = theme();
    return div().id(id).size(size).flex_none().rounded(5).bg(hex).border(1).border_color(t.border).tooltip(hex);
  }

  paletteCard(h) {
    const t = theme();
    const p = h.ds?.palette;
    const card = v_flex().mx(12).mt(10).p(10).gap(8).rounded(8).border(1).border_color(t.border).bg(t.background)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child("What's in use"))
        .child(this.pill("creative", t.ansi5)));
    if (!p) return card.child(div().text_size(11.5).text_color(t.dim).child("This snapshot is from before creative mode. Press refresh to read its colors and fonts."));
    const near = p.nearColors.length + p.nearSizes.length;
    const label = (text) => div().text_size(11).text_color(t.dim).child(text);
    return card
      .child(label(`${p.colors.length} colors${p.gradients ? ` · ${p.gradients} gradients` : ""}${p.images ? ` · ${p.images} images` : ""}`))
      .child(h_flex().flex_wrap().gap(5).children(p.colors.slice(0, 24).map((c, i) => this.swatch(`sw-${i}`, c.hex))))
      .when(p.colors.length > 24, (e) => e.child(label(`+${p.colors.length - 24} more in In use`)))
      .child(label(`${p.fonts.length} font${p.fonts.length === 1 ? "" : "s"}`))
      .children(p.fonts.slice(0, 4).map((f, i) => h_flex().id(`ft-${i}`).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(f.family))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${f.weights.join(" ")} · ${f.uses}×`))))
      .when(p.sizes.length > 0, (e) => e
        .child(label(`${p.sizes.length} type sizes`))
        .child(h_flex().flex_wrap().gap(4).children(p.sizes.map((z, i) =>
          div().id(`sz-${i}`).px(6).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(`${z.size}`)))))
      .child(near
        ? v_flex().gap(3)
          .child(div().text_size(11.5).font_semibold().text_color(t.ansi3).child(`${near} near-duplicate${near > 1 ? "s" : ""}: probably meant to be the same`))
          .children(p.nearColors.slice(0, 4).map(([a, b], i) => h_flex().id(`nc-${i}`).gap(5).items_center().text_size(11.5).text_color(t.muted)
            .child(this.swatch(`nca-${i}`, a, 12)).child(div().child(a)).child(div().text_color(t.dim).child("≈"))
            .child(this.swatch(`ncb-${i}`, b, 12)).child(div().child(b))))
          .children(p.nearSizes.slice(0, 3).map(([a, b], i) => div().id(`ns-${i}`).text_size(11.5).text_color(t.muted).child(`type ${a} ≈ ${b} px`)))
        : div().text_size(11.5).text_color(t.ansi2).child("No near-duplicate colors or sizes"));
  }

  usageView() {
    const t = theme();
    const h = this.history[this.cur ?? this.history.length - 1];
    const p = h?.ds?.palette;
    if (!p) return v_flex().p(14).text_size(12).text_color(t.dim).child(h ? "Press refresh to read this frame's colors and fonts." : "No snapshot yet.");
    const group = (title, count) => h_flex().pt(12).pb(4).gap(6).text_size(11).font_semibold().text_color(t.muted)
      .child(title.toUpperCase()).child(div().text_color(t.dim).child(String(count)));
    const nearSet = new Set(p.nearColors.flat());
    const content = v_flex().px(12).pb(14)
      .child(group("Colors", p.colors.length))
      .children(p.colors.map((c, i) => h_flex().id(`uc-${i}`).py(3).gap(8).items_center()
        .child(this.swatch(`ucs-${i}`, c.hex, 16))
        .child(div().flex_1().text_size(12).text_color(t.foreground).child(c.hex))
        .when(nearSet.has(c.hex), (e) => e.child(this.pill("near-duplicate", t.ansi3)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.uses}×`))))
      .child(group("Fonts", p.fonts.length))
      .children(p.fonts.map((f, i) => h_flex().id(`uf-${i}`).py(3).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(f.family))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`weights ${f.weights.join(", ")} · ${f.uses}×`))))
      .child(group("Type sizes", p.sizes.length))
      .children(p.sizes.map((z, i) => h_flex().id(`uz-${i}`).py(3).gap(8).items_center()
        .child(div().flex_1().text_size(12).text_color(t.foreground).child(`${z.size} px`))
        .when(p.nearSizes.some((n) => n.includes(z.size)), (e) => e.child(this.pill("near-duplicate", t.ansi3)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${z.uses}×`))))
      .child(group("Other", p.gradients + p.images))
      .child(div().text_size(12).text_color(t.muted).child(`${p.gradients} gradients · ${p.images} images`));
    return this.scroll("usage-scroll", content);
  }

  previewView() {
    const t = theme();
    const idx = this.cur ?? this.history.length - 1;
    const h = this.history[idx];
    if (!h) return v_flex().p(14).text_size(12).text_color(t.dim).child(this.status === "error" ? this.error : this.token ? "Rendering the frame…" : "No screenshot of this frame yet. It shows up here as soon as an agent takes one.");
    const w = Math.max(100, this.width - 24);
    const k = w / Math.max(1, h.w);
    const imgH = Math.round(h.h * k);
    const red = t.ansi1;
    // Skip the frame itself and anything nearly as big: an outline around the whole image says nothing.
    const creative = this.mode() === "creative";
    const marks = this.marks && !creative && h.ds ? h.ds.issues.filter((i) => i.box && i.box.w * k >= 4 && i.box.h * k >= 4 && i.box.w < h.w * 0.95).slice(0, 40) : [];
    const live = this.cur === null;
    const content = v_flex().pb(14)
      .child(!h.ds ? this.agentShotCard(h) : creative ? this.paletteCard(h) : this.dsCard(h))
      .child(h_flex().px(12).pt(10).gap(6).items_center()
        .child(this.button("prev", "‹", (_e, cx) => { if (idx > 0) { this.cur = idx - 1; cx.notify(); } }))
        .child(div().text_size(11.5).text_color(t.muted).child(`v${h.v} of ${this.history.length}`))
        .child(this.button("next", "›", (_e, cx) => { if (idx < this.history.length - 1) { this.cur = idx + 1 === this.history.length - 1 ? null : idx + 1; cx.notify(); } }))
        .child(this.button("live", "Live", (_e, cx) => { this.cur = null; cx.notify(); }, live))
        .child(div().flex_1())
        .when(!creative && Boolean(h.ds), (e) => e.child(this.button("marks", this.marks ? "Raw marks on" : "Raw marks off", (_e, cx) => { this.marks = !this.marks; cx.notify(); }, this.marks))))
      .child(div().mx(12).mt(8).w(w).h(imgH).relative().rounded(4).overflow_hidden().bg(t.raised)
        .child(image(`${this.relDir()}/${h.snap}`).absolute().left(0).top(0).w(w).h(imgH))
        .children(marks.map((m, i) => div().id(`mark-${i}`).absolute()
          .left(Math.round(m.box.x * k) - 2).top(Math.round(m.box.y * k) - 2)
          .w(Math.round(m.box.w * k) + 4).h(Math.round(m.box.h * k) + 4)
          .border(1).border_dashed().border_color(red).rounded(3).tooltip(`${m.node}: ${m.what}`))));
    return this.scroll("preview-scroll", content);
  }

  historyView() {
    const t = theme();
    const names = [...new Set(this.history.flatMap((h) => h.agents))];
    const rows = this.history.map((h, i) => ({ h, i })).reverse().filter(({ h }) => !this.filter || h.agents.includes(this.filter));
    const shown = this.cur ?? this.history.length - 1;
    const creative = this.mode() === "creative";
    const content = v_flex().p(12).gap(2)
      .when(names.length > 0, (e) => e.child(h_flex().flex_wrap().gap(5).pb(8).children(names.map((n) =>
        h_flex().id(`ag-${n}`).h(22).px(8).gap(5).items_center().rounded(11).border(1)
          .border_color(this.filter === n ? this.color(n) : t.border).bg(this.filter === n ? t.selected : t.background)
          .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.filter = this.filter === n ? null : n; cx.notify(); })
          .child(div().size(7).rounded(4).bg(this.color(n))).child(n)))))
      .when(!rows.length, (e) => e.child(div().text_size(12).text_color(t.dim).child("No versions yet.")))
      .children(rows.map(({ h, i }) => {
        const c = h.agents[0] ? this.color(h.agents[0]) : t.dim;
        return h_flex().id(`h-${h.v}`).gap(10).px(8).py(7).rounded(6).items_start()
          .bg(i === shown ? t.selected : t.surface).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this.cur = i === this.history.length - 1 ? null : i; this.tab = "preview"; cx.notify(); })
          .child(div().mt(4).size(9).flex_none().rounded(5).border(2).border_color(c).when(i === shown, (d) => d.bg(c)))
          .child(v_flex().min_w(0).flex_1().gap(1)
            .child(h_flex().gap(6).items_center()
              .child(div().text_size(11).text_color(t.dim).child(`v${h.v}`))
              .child(div().text_size(12).font_semibold().text_color(c).child(h.agents.join(", ") || "you")))
            .child(div().text_size(12).text_color(t.foreground).child(h.msg))
            .child(div().text_size(11).text_color(t.dim).child(!h.ds ? `${clock(h.at)} · screenshot from the agent's session` : creative && h.ds.palette
              ? `${clock(h.at)} · ${h.ds.palette.colors.length} colors · ${h.ds.palette.fonts.length} fonts`
              : `${clock(h.at)} · ${h.ds.coverage}% tokens · ${h.ds.raw} raw`)));
      }));
    return this.scroll("history-scroll", content);
  }

  tokensView() {
    const t = theme();
    const h = this.history[this.cur ?? this.history.length - 1];
    if (!h) return v_flex().p(14).text_size(12).text_color(t.dim).child("No snapshot yet.");
    const d = h.ds;
    if (!d) return v_flex().p(14).text_size(12).text_color(t.dim).child("This version is a screenshot from an agent's session, so it has no token data. Add a Figma token to check the design system.");
    const group = (title, count) => h_flex().pt(12).pb(4).gap(6).text_size(11).font_semibold().text_color(t.muted)
      .child(title.toUpperCase()).child(div().text_color(t.dim).child(String(count)));
    const row = (id, name, right, rightColor) => h_flex().id(id).py(4).gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(name))
      .child(div().flex_none().text_size(11).text_color(rightColor ?? t.dim).child(right));
    const content = v_flex().px(12).pb(14)
      .child(group("Variables bound", d.variables))
      .child(div().text_size(11.5).text_color(t.dim).child("Figma's API gives variable names only on Enterprise plans, so they show as a count."))
      .child(group("Styles", d.styles.length))
      .children(d.styles.map((s, i) => row(`st-${i}`, s.name, `${s.type.toLowerCase()} · ${s.remote ? "library" : "local"} · ${s.uses}×`, s.remote ? t.ansi2 : t.ansi3)))
      .child(group("Components", d.comps.length))
      .children(d.comps.map((c, i) => row(`cp-${i}`, c.name, `${c.remote ? "library" : "local"} · ${c.uses}×`, c.remote ? t.ansi2 : t.ansi3)))
      .child(group("Raw values", d.issues.length))
      .children(d.issues.map((x, i) => row(`rw-${i}`, x.node, x.what, t.ansi1)));
    return this.scroll("tokens-scroll", content);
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

    const creative = inFrame && this.mode() === "creative", auto = inFrame && !this.storedMode();
    // Picking the mode the auto choice already made keeps it automatic.
    const modeBtn = (id, label) => {
      const on = this.mode() === id;
      return seg(`mode-${id}`, on && auto ? `${label} · auto` : label, on, (_e, cx) => this.setMode(id, cx),
        id === "creative" ? "No design system: show colors, fonts and sizes in use" : "Check token coverage and raw values");
    };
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
          .child(tabBtn("preview", "Preview")).child(tabBtn("history", `History ${this.history.length || ""}`.trim()))
          .child(tabBtn("tokens", creative ? "In use" : "Tokens"))
          .child(div().flex_1())
          .child(modeBtn("system", "System")).child(modeBtn("creative", "Creative")))
        .child(this.tab === "preview" ? this.previewView() : this.tab === "history" ? this.historyView() : creative ? this.usageView() : this.tokensView()));
  }
}
