// Code: a VS Code-like, read-only view of the focused folder's repo. An explorer with git
// marks, files open in tabs with syntax highlighting, and the files your agents are
// changing: listed as they change, reloaded live, optionally opened as they're edited
// (Follow), with a diff against HEAD.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, agents, exec, readTextFile, watchFolder, theme, settings, window, run, props, checking } from "herdr";

const MOD = "mods/code-control";
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", htm: "html", sh: "bash", zsh: "bash", py: "python", rs: "rust", md: "markdown" };
const SKIP = new Set([".git", "node_modules", ".next", ".turbo", ".cache", "dist", "build", "target", ".data", ".DS_Store", "__pycache__", ".venv"]);
const PER_FOLDER = 500, TOTAL = 5000, MAX_TABS = 12, MAX_RECENT = 30, MAX_TEXT = 400000;

const ago = (at) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 5 ? "just now" : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const base = (p) => p.split("/").pop();

// As the Agents sidebar names it: a tab someone named, else the agent's own title.
function agentName(a, tab) {
  if (tab?.named && tab.name) return tab.name;
  const live = (a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "").trim();
  if (live && !/^[~/]/.test(live) && !/^\d+$/.test(live) && live.toLowerCase() !== a.program?.key) return live;
  return a.pane_name || a.program?.name || a.app || "agent";
}

// Where to look: the focused pane's folder, else the space's.
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on, space: space?.id ?? null };
}

async function directory(path, on) {
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "code", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const f = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ name: f[i + 1], dir: f[i] === "d" });
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

// `git diff` output as rows: hunk headers, and lines with their old/new numbers.
function parseDiff(text) {
  const rows = [];
  let o = 0, n = 0;
  for (const line of text.split("\n")) {
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/);
    if (h) { o = +h[1]; n = +h[2]; rows.push({ kind: "@", text: line }); continue; }
    if (!rows.length) continue;   // file header
    if (line.startsWith("+")) rows.push({ kind: "+", n: n++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "-", n: o++, text: line.slice(1) });
    else if (line.startsWith(" ")) { rows.push({ kind: " ", n: n, text: line.slice(1) }); o++; n++; }
    if (rows.length > 3000) break;
  }
  return rows;
}

export default class Code extends View {
  init(_props, cx) {
    this.width = 400;
    this.ctx = null;
    this.entries = new Map(); this.folders = new Set(); this.marks = {};
    this.tabs = []; this.active = null;
    this.recent = [];            // [{ path, at, agents }]
    this.showTree = true;
    try { this.follow = JSON.parse(localStorage.getItem("follow") ?? "true"); } catch { this.follow = true; }
    if (checking()) return;
    this.relocate(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  async close() {
    this.ctx?.watch?.cancel();
    for (const tab of this.tabs) tab.state?.release();
  }

  // --- where we are -------------------------------------------------------

  relocate(cx) {
    const loc = location(), key = JSON.stringify(loc);
    if (this.ctx?.key === key) return;
    if (this.ctx?.cwd === loc.cwd && this.ctx?.on === loc.on) { this.ctx.key = key; return; }
    this.ctx?.watch?.cancel();
    const ctx = { key, ...loc, root: null, branch: null, pollAt: 0 };
    this.ctx = ctx;
    if (!loc.cwd) { cx.notify(); return; }
    cx.spawn(async (cx) => {
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: loc.cwd, on: loc.on }).catch(() => null);
      if (this.ctx !== ctx) return;
      const root = top?.code === 0 ? top.stdout.trim() : loc.cwd;
      if (this.root !== root || this.on !== loc.on) {
        for (const tab of this.tabs) tab.state?.release();
        this.tabs = []; this.active = null; this.recent = [];
        this.entries = new Map(); this.folders = new Set(); this.marks = {};
      }
      ctx.root = root; ctx.git = top?.code === 0;
      this.root = root; this.on = loc.on; this.error = null;
      await this.refresh(cx, ctx);
      this.watch(cx, ctx);
    });
  }

  current(ctx) { return this.ctx === ctx; }

  async refresh(cx, ctx, changedDirs) {
    try {
      const dirs = changedDirs ?? ["", ...this.folders];
      for (const d of dirs) {
        if (!this.current(ctx)) return;
        if (d && !this.folders.has(d)) continue;
        const list = await directory(d ? `${ctx.root}/${d}` : ctx.root, ctx.on);
        this.entries.set(d, list.slice(0, PER_FOLDER));
      }
      await this.gitStatus(ctx);
    } catch (e) { if (this.current(ctx)) this.error = String(e.message ?? e); }
    ctx.pollAt = Date.now() + 10000;
    cx.notify();
  }

  async gitStatus(ctx) {
    if (!ctx.git) return;
    const [st, br] = await Promise.all([
      exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: ctx.root, on: ctx.on }),
      exec("git", ["branch", "--show-current"], { cwd: ctx.root, on: ctx.on }),
    ]);
    if (!this.current(ctx)) return;
    const marks = {};
    if (st.code === 0) for (const e of st.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
      const xy = e.slice(0, 2), p = e.slice(3);
      const m = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
      marks[p] = m;
      for (let i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/", i - 1)) marks[p.slice(0, i)] ??= "•";
    }
    this.marks = marks;
    ctx.branch = br.code === 0 ? br.stdout.trim() : null;
  }

  // Local folders are watched; a remote one is polled.
  watch(cx, ctx) {
    if (ctx.on) return;
    cx.spawn(async (cx) => {
      while (this.current(ctx)) {
        let paths;
        try { ctx.watch = watchFolder(ctx.root); paths = await ctx.watch; }
        catch { return; }
        if (!this.current(ctx) || !paths.length) continue;
        await this.changed(cx, ctx, paths);
      }
    });
  }

  async changed(cx, ctx, absPaths) {
    if (absPaths.includes(ctx.root)) { await this.refresh(cx, ctx); await this.reloadTabs(cx, ctx, null); return; }
    let rel = [...new Set(absPaths.filter((p) => p.startsWith(ctx.root + "/")).map((p) => p.slice(ctx.root.length + 1)))]
      .filter((p) => !p.split("/").some((s) => SKIP.has(s)));
    if (ctx.git && rel.length) {
      const ig = await exec("git", ["check-ignore", "--", ...rel.slice(0, 200)], { cwd: ctx.root, on: ctx.on }).catch(() => null);
      const ignored = new Set((ig?.stdout ?? "").split("\n").filter(Boolean));
      rel = rel.filter((p) => !ignored.has(p));
    }
    if (!rel.length || !this.current(ctx)) return;
    // Who was working here when it changed: the space's agents that are busy.
    const tabs = new Map(spaces().flatMap((s) => s.tabs).map((t) => [t.id, t]));
    const who = agents().filter((a) => a.space === ctx.space && a.status === "working").map((a) => agentName(a, tabs.get(a.tab)));
    const files = [];
    for (const p of rel) {
      const isFile = await exec("test", ["-f", `${ctx.root}/${p}`], { on: ctx.on }).then((r) => r.code === 0).catch(() => false);
      if (isFile) files.push(p);
    }
    const now = Date.now();
    for (const p of files) {
      this.recent = this.recent.filter((r) => r.path !== p);
      this.recent.unshift({ path: p, at: now, agents: [...new Set(who)] });
    }
    this.recent = this.recent.slice(0, MAX_RECENT);
    const dirs = [...new Set(rel.map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "")))];
    await this.refresh(cx, ctx, dirs.filter((d) => d === "" || this.folders.has(d)));
    await this.reloadTabs(cx, ctx, new Set(rel));
    if (this.follow && files.length) {
      const p = files[files.length - 1];
      for (let i = p.indexOf("/"); i > 0; i = p.indexOf("/", i + 1)) this.folders.add(p.slice(0, i));
      this.open(p, cx, { focus: true, mode: "diff" });
    }
    cx.notify();
  }

  tick(cx) {
    this.relocate(cx);
    const ctx = this.ctx;
    if (!ctx?.root || window()?.visible === false) return;
    if (Date.now() < ctx.pollAt) return;
    ctx.pollAt = Date.now() + 10000;
    cx.spawn(async (cx) => {
      await this.refresh(cx, ctx);
      if (ctx.on) await this.reloadTabs(cx, ctx, null);   // remote: no watch, compare text
    });
  }

  // --- tabs ---------------------------------------------------------------

  syntax() {
    const t = theme();
    return { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1,
      constant: t.ansi6, boolean: t.ansi1, operator: t.muted, punctuation: t.muted, "string.escape": t.ansi6 };
  }

  async load(tab, ctx) {
    try {
      const text = await readTextFile(`${ctx.root}/${tab.path}`, { on: ctx.on });
      if (!this.current(ctx)) return;
      if (text === null) { tab.error = "This file is no longer there."; return; }
      if (text.includes("\0")) { tab.error = "Binary file · no text view."; return; }
      const value = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n… (file truncated)" : text;
      tab.error = null;
      if (tab.text === value) return;
      const first = tab.text === undefined;
      tab.text = value;
      if (tab.state) tab.state.set_value(value);
      else {
        const ext = tab.path.includes(".") ? tab.path.split(".").pop().toLowerCase() : "txt";
        tab.state = EditorState.new({ language: LANG[ext] ?? ext, readonly: true, value, font_family: settings().font_family, syntax: this.syntax() });
      }
      if (!first) tab.updatedAt = Date.now();
      if (tab.mode === "diff" || !first) await this.loadDiff(tab, ctx);
    } catch { if (this.current(ctx)) tab.error = "Cannot show this file (binary, too large, or unreadable)."; }
  }

  async loadDiff(tab, ctx) {
    if (!ctx.git) { tab.diff = null; return; }
    const r = await exec("git", ["--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "HEAD", "--", tab.path], { cwd: ctx.root, on: ctx.on }).catch(() => null);
    if (!this.current(ctx)) return;
    let rows = parseDiff(r?.stdout ?? "");
    if (!rows.length && this.marks[tab.path] === "A" && tab.text !== undefined)
      rows = [{ kind: "@", text: "@@ new file @@" }, ...tab.text.split("\n").slice(0, 3000).map((text, i) => ({ kind: "+", n: i + 1, text }))];
    tab.diff = rows;
  }

  async reloadTabs(cx, ctx, paths) {
    for (const tab of this.tabs) if (!paths || paths.has(tab.path)) await this.load(tab, ctx);
    cx.notify();
  }

  open(path, cx, { focus = true, mode } = {}) {
    const ctx = this.ctx;
    if (!ctx?.root) return;
    let tab = this.tabs.find((t) => t.path === path);
    if (!tab) {
      tab = { path, mode: mode ?? "code" };
      this.tabs.push(tab);
      while (this.tabs.length > MAX_TABS) {
        const old = this.tabs.find((t) => t.path !== this.active && t !== tab);
        if (!old) break;
        old.state?.release(); this.tabs.splice(this.tabs.indexOf(old), 1);
      }
      cx.spawn(async (cx) => { await this.load(tab, ctx); if (tab.mode === "diff") await this.loadDiff(tab, ctx); cx.notify(); });
    } else if (mode) { this.setMode(tab, mode, cx); }
    if (focus) { this.active = path; if (this.width < 520) this.showTree = false; }
    cx.notify();
  }

  closeTab(path, cx) {
    const i = this.tabs.findIndex((t) => t.path === path);
    if (i < 0) return;
    this.tabs[i].state?.release();
    this.tabs.splice(i, 1);
    if (this.active === path) this.active = this.tabs[Math.min(i, this.tabs.length - 1)]?.path ?? null;
    cx.notify();
  }

  setMode(tab, mode, cx) {
    tab.mode = mode;
    const ctx = this.ctx;
    if (mode === "diff") cx.spawn(async (cx) => { await this.loadDiff(tab, ctx); cx.notify(); });
    cx.notify();
  }

  toggleFolder(path, cx) {
    if (this.folders.has(path)) {
      for (const f of [...this.folders]) if (f === path || f.startsWith(path + "/")) { this.folders.delete(f); this.entries.delete(f); }
      cx.notify(); return;
    }
    this.folders.add(path);
    const ctx = this.ctx;
    cx.spawn(async (cx) => {
      try { const list = await directory(`${ctx.root}/${path}`, ctx.on); if (this.current(ctx) && this.folders.has(path)) this.entries.set(path, list.slice(0, PER_FOLDER)); }
      catch (e) { if (this.current(ctx)) this.error = String(e.message ?? e); }
      cx.notify();
    });
    cx.notify();
  }

  // --- view ---------------------------------------------------------------

  markColor(m, t) { return m === "A" ? t.ansi2 : m === "D" || m === "U" ? t.ansi1 : m === "•" ? t.dim : t.ansi3; }

  iconButton(id, icon, tip, action, on = false) {
    const t = theme();
    return div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(action)
      .child(svg(`${MOD}/${icon}.svg`).size(14));
  }

  seg(id, label, on, action) {
    const t = theme();
    return div().id(id).h(22).px(8).flex().flex_none().items_center().rounded(6).text_size(11).cursor_pointer()
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
  }

  treeRows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const e of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${e.name}` : e.name, open = this.folders.has(path), mark = this.marks[path];
      const on = !e.dir && path === this.active;
      out.push(h_flex().id(`tree-${path}`).h(24).flex_none().pl(6 + depth * 14).pr(8).gap(6).items_center().rounded(5).cursor_pointer()
        .bg(on ? t.selected : t.surface).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => (e.dir ? this.toggleFolder(path, cx) : this.open(path, cx)))
        .child(e.dir ? svg(`${MOD}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`${MOD}/${e.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(mark && mark !== "•" ? this.markColor(mark, t) : t.foreground).child(e.name))
        .when(Boolean(mark), (el) => el.child(div().flex_none().text_size(10.5).text_color(this.markColor(mark, t)).child(mark))));
      if (e.dir && open) this.treeRows(path, depth + 1, out, t);
    }
    return out;
  }

  explorer(t, w) {
    const label = (s) => div().px(8).pt(8).pb(4).text_size(10.5).font_semibold().text_color(t.dim).child(s);
    const recent = this.recent.slice(0, 8);
    return v_flex().id("explorer").when(w ? true : false, (e) => e.w(w).flex_none().border_r(1).border_color(t.border)).when(!w, (e) => e.flex_1())
      .h_full().min_h(0).bg(t.surface).text_size(12.5)
      .child(v_flex().id("explorer-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(8)
        .child(label("CHANGED BY AGENTS"))
        .when(!recent.length, (e) => e.child(div().px(8).pb(4).text_size(11.5).text_color(t.dim)
          .child(this.ctx?.on ? "Not watched on a remote machine. Files still refresh every 10 s." : "Files your agents change here show up as they change.")))
        .children(recent.map((r) => h_flex().id(`recent-${r.path}`).h(34).flex_none().px(8).gap(8).items_center().rounded(5).cursor_pointer()
          .bg(r.path === this.active ? t.selected : t.surface).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.open(r.path, cx, { mode: "diff" }))
          .child(div().size(6).flex_none().rounded(3).bg(Date.now() - r.at < 15000 ? t.working : t.dim))
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().text_color(t.foreground).child(base(r.path)))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child(`${ago(r.at)}${r.agents.length ? ` · ${r.agents.join(", ")}` : ""} · ${r.path}`)))))
        .child(label((this.root ? base(this.root) : "EXPLORER").toUpperCase()))
        .children(this.treeRows("", 0, [], t))
        .when(Boolean(this.error), (e) => e.child(div().p(8).text_size(11.5).text_color(t.ansi1).child(this.error)))
        .when(!this.entries.get("")?.length && !this.error, (e) => e.child(div().p(8).text_size(11.5).text_color(t.dim)
          .child(this.ctx?.cwd ? "Loading files…" : "Focus a terminal in a folder to see its code."))));
  }

  tabStrip(t) {
    return h_flex().id("tab-strip").h(34).flex_none().overflow_x_scrollbar().bg(t.surface).border_b(1).border_color(t.border)
      .children(this.tabs.map((tab) => {
        const on = tab.path === this.active, mark = this.marks[tab.path];
        const fresh = tab.updatedAt && Date.now() - tab.updatedAt < 15000;
        return h_flex().id(`tab-${tab.path}`).h_full().flex_none().pl(10).pr(4).gap(6).items_center().cursor_pointer()
          .bg(on ? t.background : t.surface).border_r(1).border_color(t.border).when(on, (e) => e.border_t(2).border_color(t.accent))
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.active = tab.path; cx.notify(); })
          .on_mouse_down("middle", (_e, cx) => this.closeTab(tab.path, cx))
          .child(svg(`${MOD}/file.svg`).size(12).flex_none().text_color(t.muted))
          .child(div().max_w(160).truncate().text_size(12).text_color(on ? t.foreground : t.muted)
            .when(Boolean(mark && mark !== "•"), (e) => e.text_color(this.markColor(mark, t))).child(base(tab.path)))
          .when(Boolean(fresh), (e) => e.child(div().size(6).rounded(3).bg(t.working).loop("opacity", { from: 0.35, to: 1, period: 1200 })))
          .child(div().id(`close-${tab.path}`).size(18).flex().items_center().justify_center().rounded(4).text_size(11).text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(tab.path, cx); }).child("✕"));
      }));
  }

  diffView(tab, t) {
    const s = settings();
    if (!tab.diff) return div().p(12).text_size(12).text_color(t.dim).child(this.ctx?.git ? "Reading the diff…" : "Not a git repo, so there's nothing to compare with.");
    if (!tab.diff.length) return div().p(12).text_size(12).text_color(t.dim).child("No changes against HEAD.");
    const width = Math.max(2, String(tab.diff.reduce((m, r) => Math.max(m, r.n ?? 0), 0)).length) * 8 + 6;
    return v_flex().id("diff-scroll").flex_1().min_h(0).overflow_y_scrollbar().py(4).font_family(s.font_family).text_size(s.font_size ?? 12)
      .children(tab.diff.map((r, i) => r.kind === "@"
        ? div().id(`d-${i}`).h(22).flex_none().px(10).flex().items_center().bg(t.raised).text_color(t.dim).truncate().child(r.text)
        : h_flex().id(`d-${i}`).h(20).flex_none().gap(8).items_center()
          .when(r.kind === "+", (e) => e.bg(t.ansi2 + "1f")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "1f"))
          .child(div().w(width).flex_none().text_right().text_color(t.dim).child(String(r.n)))
          .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : t.dim).child(r.kind.trim()))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text || " "))));
  }

  editor(t) {
    const tab = this.tabs.find((x) => x.path === this.active);
    const s = settings();
    if (!tab) return v_flex().flex_1().h_full().min_w(0).items_center().justify_center().gap(6).bg(t.background).text_color(t.dim)
      .child(svg(`${MOD}/code.svg`).size(28).text_color(t.border))
      .child(div().text_size(12.5).child("Open a file from the explorer"))
      .child(div().text_size(11.5).child(this.follow ? "Follow is on: files open as your agents edit them" : "Turn on Follow to open files as agents edit them"));
    const recent = this.recent.find((r) => r.path === tab.path);
    const crumbs = tab.path.split("/");
    return v_flex().flex_1().h_full().min_w(0).min_h(0).bg(t.background)
      .when(this.tabs.length > 0, (e) => e.child(this.tabStrip(t)))
      .child(h_flex().h(28).flex_none().px(12).gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(h_flex().flex_1().min_w(0).gap(4).items_center().truncate()
          .children(crumbs.map((c, i) => div().flex_none().text_color(i === crumbs.length - 1 ? t.foreground : t.dim).child(i ? `› ${c}` : c))))
        .when(Boolean(recent), (e) => e.child(div().flex_none().text_color(t.dim).child(`edited ${ago(recent.at)}${recent.agents.length ? ` · ${recent.agents.join(", ")}` : ""}`)))
        .when(Boolean(this.ctx?.git), (e) => e
          .child(this.seg("mode-code", "Code", tab.mode !== "diff", (_e, cx) => this.setMode(tab, "code", cx)))
          .child(this.seg("mode-diff", "Diff", tab.mode === "diff", (_e, cx) => this.setMode(tab, "diff", cx)))))
      .child(tab.error ? div().p(12).text_size(12).text_color(t.dim).child(tab.error)
        : tab.mode === "diff" ? this.diffView(tab, t)
        : tab.state ? Editor.new(tab.state).font_family(s.font_family).text_size(s.font_size ?? 12).flex_1().min_h(0)
        : div().p(12).text_size(12).text_color(t.dim).child("Loading file…"));
  }

  render(cx) {
    const t = theme();
    if (!checking()) this.relocate(cx);
    const wide = this.width >= 520, inTab = Boolean(props()?.tab);
    const treeW = Math.min(300, Math.max(200, Math.round(this.width * 0.28)));
    const changed = Object.values(this.marks).filter((m) => m !== "•").length;
    return v_flex().id("root").size_full().min_h(0).rounded(inTab ? 0 : 10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground)
      .on_size_change((size, cx) => { const w = size.width / (settings().zoom || 1); if (Math.abs(w - this.width) > 2) { this.width = w; cx.notify(); } })
      .child(h_flex().h(42).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .when(!wide, (e) => e.child(this.iconButton("toggle-tree", "folder", this.showTree ? "Show the editor" : "Show the explorer",
          (_e, cx) => { this.showTree = !this.showTree; cx.notify(); }, this.showTree)))
        .child(div().text_size(13).font_semibold().child("Code"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
          .child(this.root ? `${base(this.root)}${this.ctx?.branch ? ` · ${this.ctx.branch}` : ""}${changed ? ` · ${changed} changed` : ""}` : ""))
        .child(this.seg("follow", this.follow ? "Follow on" : "Follow off", this.follow, (_e, cx) => {
          this.follow = !this.follow;
          try { localStorage.setItem("follow", JSON.stringify(this.follow)); } catch {}
          cx.notify();
        }))
        .child(this.iconButton("refresh", "refresh", "Refresh", (_e, cx) => { const ctx = this.ctx; if (ctx?.root) cx.spawn(async (cx) => { await this.refresh(cx, ctx); await this.reloadTabs(cx, ctx, null); }); }))
        .when(!inTab, (e) => e.child(this.iconButton("open-tab", "external", "Open in a tab", () => run("tab.new", { mod: "code-control", props: { tab: true }, name: "Code" })))))
      .child(h_flex().flex_1().min_h(0)
        .when(wide, (e) => e.child(this.explorer(t, treeW)).child(this.editor(t)))
        .when(!wide && this.showTree, (e) => e.child(this.explorer(t, 0)))
        .when(!wide && !this.showTree, (e) => e.child(this.editor(t))));
  }
}
