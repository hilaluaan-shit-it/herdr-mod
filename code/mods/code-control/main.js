// Code: a VS Code-like, read-only view of the focused folder's repo. An explorer with git
// marks, files open in tabs with syntax highlighting, and the files your agents are
// changing: listed as they change, reloaded live, optionally opened as they're edited
// (Follow), with a diff against HEAD.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, agents, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, run, props, checking } from "herdr";

const MOD = "mods/code-control";
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", htm: "html", sh: "bash", zsh: "bash", py: "python", rs: "rust", md: "markdown" };
const SKIP = new Set([".git", "node_modules", ".next", ".turbo", ".cache", "dist", "build", "target", ".data", ".DS_Store", "__pycache__", ".venv"]);
const PER_FOLDER = 500, TOTAL = 5000, MAX_TABS = 12, MAX_RECENT = 30, MAX_TEXT = 400000;
const MAX_MATCHES = 5000, MAX_HITS = 400, PER_FILE = 50, MAX_DRAFT = 300000, MAX_SESSIONS = 6;
const LANG_NAME = { js: "JavaScript", ts: "TypeScript", tsx: "TypeScript JSX", jsx: "JavaScript JSX", json: "JSON", md: "Markdown", py: "Python", rs: "Rust",
  go: "Go", css: "CSS", scss: "SCSS", html: "HTML", yml: "YAML", yaml: "YAML", toml: "TOML", sh: "Shell", zsh: "Shell", sql: "SQL", rb: "Ruby", java: "Java",
  kt: "Kotlin", swift: "Swift", c: "C", h: "C", cpp: "C++", vue: "Vue", svelte: "Svelte", txt: "Plain text" };
const extOf = (p) => (base(p).includes(".") ? base(p).split(".").pop().toLowerCase() : "txt");

// The file's indent: tabs, or the smallest step of leading spaces (2, 4 or 8).
function indentOf(text) {
  let tabs = 0, spaces = 0, step = 0;
  for (const line of text.split("\n", 2000)) {
    if (line.startsWith("\t")) tabs++;
    else { const n = line.match(/^ +(?=\S)/)?.[0].length ?? 0; if (n) { spaces++; if (!step || n < step) step = n; } }
  }
  return tabs > spaces ? { hard: true, size: 4 } : { hard: false, size: [2, 4, 8].includes(step) ? step : step === 3 ? 4 : 2 };
}

// Ln/Col (1-based) of a UTF-16 offset.
function lineCol(text, at) {
  let line = 1, start = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < at; i = text.indexOf("\n", i + 1)) { line++; start = i + 1; }
  return { line, col: at - start + 1 };
}

// Every place `q` occurs in `text`, as offsets (UTF-16, as the editor counts).
function occurrences(text, q, matchCase) {
  if (!q || !text) return [];
  const hay = matchCase ? text : text.toLowerCase(), needle = matchCase ? q : q.toLowerCase(), out = [];
  for (let i = hay.indexOf(needle); i >= 0 && out.length < MAX_MATCHES; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

// `text` cut into plain and matching pieces, for highlighting a line.
function pieces(text, q, matchCase) {
  const at = occurrences(text, q, matchCase), out = [];
  let from = 0;
  for (const i of at) { if (i > from) out.push({ s: text.slice(from, i) }); out.push({ s: text.slice(i, i + q.length), hit: true }); from = i + q.length; }
  if (from < text.length) out.push({ s: text.slice(from) });
  return out;
}

const ago = (at) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 5 ? "just now" : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
function base(p) { return p.split("/").pop(); }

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
    try { this.wrap = JSON.parse(localStorage.getItem("wrap") ?? "false"); } catch { this.wrap = false; }
    this.sessions = new Map();   // other repos' tabs, kept while you look elsewhere
    this.selfWrites = new Map(); // path → when this panel saved it, so a save isn't credited to an agent
    this.creating = null;        // { kind: "file" | "folder", dir }
    this.replaceOpen = false;
    // Find in the open file, and search across the repo.
    this.find = { open: false, matchCase: false, at: 0, key: null, matches: [] };
    this.search = { q: "", matchCase: false, hits: [], files: 0, busy: false, seq: 0, error: null, capped: false };
    if (checking()) return;
    this.findInput = InputState.new({ placeholder: "Find in file" });
    this.findInput.on("change", (_e, cx) => { this.find.at = 0; this.reveal(cx); });
    this.findInput.on("submit", (_e, cx) => this.step(1, cx));
    this.searchInput = InputState.new({ placeholder: "Search in files" });
    this.searchInput.on("change", (_e, cx) => {
      this.searchTask?.cancel();
      this.searchTask = cx.timer.after(250, (cx) => this.runSearch(cx));
    });
    this.searchInput.on("submit", (_e, cx) => { this.searchTask?.cancel(); this.runSearch(cx); });
    this.diffScroll = ScrollHandle.new();
    this.replaceInput = InputState.new({ placeholder: "Replace" });
    this.replaceInput.on("submit", (_e, cx) => this.replaceOne(cx));
    this.newInput = InputState.new({ placeholder: "Name" });
    this.newInput.on("submit", (_e, cx) => this.create(cx));
    this.renameInput = InputState.new({ placeholder: "New name" });
    this.renameInput.on("submit", (_e, cx) => this.rename(cx));
    this.relocate(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  async close() {
    this.ctx?.watch?.cancel();
    for (const tab of this.tabs) tab.state?.release();
    for (const s of this.sessions.values()) for (const tab of s.tabs) tab.state?.release();
    for (const i of [this.findInput, this.searchInput, this.replaceInput, this.newInput, this.renameInput, this.diffScroll]) i?.release();
  }

  // --- find in file -------------------------------------------------------

  // The open tab's matches: offsets into its text (Code) or diff row numbers (Diff).
  matches(tab) {
    const q = this.findInput?.value() ?? "";
    if (!tab || !this.find.open || !q) return [];
    const key = `${tab.path}|${tab.mode}|${tab.version ?? 0}|${tab.edits ?? 0}|${this.find.matchCase}|${q}`;
    if (this.find.key !== key) {
      this.find.key = key;
      if (tab.mode === "diff") {
        const needle = this.find.matchCase ? q : q.toLowerCase();
        this.find.matches = (tab.diff ?? []).flatMap((r, i) => r.kind !== "@" && (this.find.matchCase ? r.text : r.text.toLowerCase()).includes(needle) ? [i] : []);
      } else this.find.matches = occurrences(this.valueOf(tab), q, this.find.matchCase);
      if (this.find.at >= this.find.matches.length) this.find.at = 0;
    }
    return this.find.matches;
  }

  // Selects the current match in the editor, or scrolls the diff to it.
  reveal(cx) {
    const tab = this.tabs.find((x) => x.path === this.active), m = this.matches(tab);
    if (m.length) {
      const at = m[this.find.at], q = this.findInput.value();
      if (tab.mode === "diff") this.diffScroll.scroll_to_item(at);
      else tab.state?.set_selected_range({ start: at, end: at + q.length });
    }
    cx.notify();
  }

  step(dir, cx) {
    const n = this.matches(this.tabs.find((x) => x.path === this.active)).length;
    if (!n) return;
    this.find.at = (this.find.at + dir + n) % n;
    this.reveal(cx);
  }

  openFind(cx) {
    if (!this.findInput) return;
    this.find.open = true;
    this.find.key = null;
    // Start from the selected text, as VS Code does.
    const tab = this.tabs.find((x) => x.path === this.active);
    const r = tab?.mode !== "diff" ? tab?.state?.selected_range() : null;
    const sel = r && r.end > r.start ? this.valueOf(tab).slice(r.start, r.end) : "";
    if (sel && !sel.includes("\n")) this.findInput.set_value(sel);
    this.findInput.focus();
    this.reveal(cx);
  }

  openReplace(cx) {
    const tab = this.tabs.find((x) => x.path === this.active);
    if (!tab || tab.readonly) return this.openFind(cx);
    this.replaceOpen = true;
    if (tab.mode === "diff") this.setMode(tab, "code", cx);
    this.openFind(cx);
  }

  // Replaces the current match (selecting it first if the cursor is elsewhere).
  replaceOne(cx) {
    const tab = this.tabs.find((x) => x.path === this.active), m = this.matches(tab);
    if (!tab?.state || tab.readonly || tab.mode === "diff" || !m.length) return;
    const q = this.findInput.value(), at = m[this.find.at], r = tab.state.selected_range();
    if (r.start !== at || r.end !== at + q.length) { this.reveal(cx); return; }
    tab.state.replace(this.replaceInput.value());
    this.edited(tab, cx);
    // The next match is now at the same index, unless that was the last.
    const n = this.matches(tab).length;
    if (n) { this.find.at = this.find.at % n; this.reveal(cx); }
    cx.notify();
  }

  // Every match at once, as one undo step.
  replaceAll(cx) {
    const tab = this.tabs.find((x) => x.path === this.active), m = this.matches(tab);
    if (!tab?.state || tab.readonly || tab.mode === "diff" || !m.length) return;
    const q = this.findInput.value(), w = this.replaceInput.value(), v = this.valueOf(tab);
    let out = "", from = 0;
    for (const i of m) { out += v.slice(from, i) + w; from = i + q.length; }
    out += v.slice(from);
    tab.state.set_selected_range({ start: 0, end: v.length });
    tab.state.replace(out);
    this.edited(tab, cx);
    this.toast = `Replaced ${m.length} match${m.length === 1 ? "" : "es"}`;
    cx.notify();
  }

  closeFind(cx) {
    this.find.open = false;
    this.replaceOpen = false;
    this.find.key = null;
    this.tabs.find((x) => x.path === this.active)?.state?.focus();
    cx.notify();
  }

  // --- search in files ----------------------------------------------------

  runSearch(cx) {
    const ctx = this.ctx, q = this.searchInput.value(), seq = ++this.search.seq;
    this.search.q = q;
    if (!q.trim() || !ctx?.root) { Object.assign(this.search, { hits: [], files: 0, busy: false, error: null, capped: false }); cx.notify(); return; }
    this.search.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const ci = this.search.matchCase ? [] : ["-i"];
      // git grep searches tracked and untracked files and skips ignored ones; plain grep otherwise.
      const r = ctx.git
        ? await exec("git", ["--no-optional-locks", "grep", "-n", "-I", "--untracked", "--no-color", "-F", ...ci, `--max-count=${PER_FILE}`, "-e", q], { cwd: ctx.root, on: ctx.on }).catch((e) => ({ code: 2, stderr: String(e) }))
        : await exec("grep", ["-rnI", "-F", ...ci, "-m", String(PER_FILE), ...[...SKIP].map((d) => `--exclude-dir=${d}`), "-e", q, "."], { cwd: ctx.root, on: ctx.on }).catch((e) => ({ code: 2, stderr: String(e) }));
      if (seq !== this.search.seq || !this.current(ctx)) return;
      this.search.busy = false;
      // Exit 1 is "nothing found".
      if (r.code > 1) { this.search.error = (r.stderr || "Search failed").trim().split("\n")[0]; this.search.hits = []; cx.notify(); return; }
      this.search.error = null;
      const hits = [];
      for (const line of (r.stdout ?? "").split("\n")) {
        const m = line.match(/^(.+?):(\d+):(.*)$/);
        if (!m) continue;
        hits.push({ path: m[1].replace(/^\.\//, ""), line: +m[2], text: m[3].length > 400 ? m[3].slice(0, 400) : m[3] });
        if (hits.length >= MAX_HITS) break;
      }
      this.search.capped = hits.length >= MAX_HITS;
      this.search.hits = hits;
      this.search.files = new Set(hits.map((h) => h.path)).size;
      cx.notify();
    });
  }

  clearSearch(cx) {
    this.searchInput?.set_value("");
    this.runSearch(cx);
  }

  // Opens a search hit: the file in Code, with Find set to the query on that line.
  openHit(h, cx) {
    const q = this.search.q;
    this.open(h.path, cx, { mode: "code" });
    const tab = this.tabs.find((t) => t.path === h.path);
    this.find.open = true; this.find.matchCase = this.search.matchCase; this.find.key = null;
    this.findInput.set_value(q);
    tab.pendingHit = h.line;
    if (tab.text !== undefined) this.jumpToLine(tab, h.line, cx);
  }

  // The first match on or after a line becomes the current one.
  jumpToLine(tab, line, cx) {
    tab.pendingHit = null;
    let offset = 0;
    const text = this.valueOf(tab);
    for (let n = 1; n < line; n++) { const i = text.indexOf("\n", offset); if (i < 0) break; offset = i + 1; }
    const m = this.matches(tab), i = m.findIndex((o) => o >= offset);
    this.find.at = i >= 0 ? i : 0;
    this.reveal(cx);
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
        // Each repo keeps its own tabs (and unsaved edits) while you look at another.
        if (this.root) {
          this.sessions.delete(`${this.on ?? ""}:${this.root}`);
          this.sessions.set(`${this.on ?? ""}:${this.root}`, { tabs: this.tabs, active: this.active, recent: this.recent, folders: this.folders });
          for (const [k, s] of this.sessions) {
            if (this.sessions.size <= MAX_SESSIONS) break;
            if (s.tabs.some((t) => t.dirty)) continue;
            for (const t of s.tabs) t.state?.release();
            this.sessions.delete(k);
          }
        }
        const back = this.sessions.get(`${loc.on ?? ""}:${root}`);
        this.sessions.delete(`${loc.on ?? ""}:${root}`);
        this.tabs = back?.tabs ?? []; this.active = back?.active ?? null; this.recent = back?.recent ?? [];
        this.entries = new Map(); this.folders = back?.folders ?? new Set(); this.marks = {};
        this.selDir = undefined; this.creating = null; this.renaming = null; this.deleting = null; this.menuFor = null;
        if (this.editing && !this.tabs.includes(this.editing)) this.editing = null;
      }
      ctx.root = root; ctx.git = top?.code === 0;
      this.root = root; this.on = loc.on; this.error = null;
      await this.refresh(cx, ctx);
      if (this.tabs.length) await this.reloadTabs(cx, ctx, null);
      this.watch(cx, ctx);
    });
  }

  dirtyCount() {
    return this.tabs.filter((t) => t.dirty).length + [...this.sessions.values()].reduce((n, s) => n + s.tabs.filter((t) => t.dirty).length, 0);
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

  // A local git repo is watched; a remote folder, or one that isn't a repo (your home folder, say), is polled.
  watch(cx, ctx) {
    if (ctx.on || !ctx.git) return;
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
    // Your own saves aren't agent changes.
    for (const [p, at] of this.selfWrites) if (now - at > 5000) this.selfWrites.delete(p);
    files.splice(0, files.length, ...files.filter((p) => !this.selfWrote(p)));
    for (const p of files) {
      this.recent = this.recent.filter((r) => r.path !== p);
      this.recent.unshift({ path: p, at: now, agents: [...new Set(who)] });
    }
    this.recent = this.recent.slice(0, MAX_RECENT);
    const dirs = [...new Set(rel.map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "")))];
    await this.refresh(cx, ctx, dirs.filter((d) => d === "" || this.folders.has(d)));
    await this.reloadTabs(cx, ctx, new Set(rel));
    // Follow doesn't pull you away while you're typing or have unsaved edits open.
    const busy = this.editing || this.tabs.find((t) => t.path === this.active)?.dirty;
    if (this.follow && files.length && !busy) {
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
      if (ctx.on || !ctx.git) await this.reloadTabs(cx, ctx, null);   // not watched: compare text
    });
  }

  // --- tabs ---------------------------------------------------------------

  syntax() {
    const t = theme();
    return { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1,
      constant: t.ansi6, boolean: t.ansi1, operator: t.muted, punctuation: t.muted, "string.escape": t.ansi6 };
  }

  // Reads the file from disk. An unsaved tab keeps your text: a change on disk becomes a conflict to resolve.
  async load(tab, ctx) {
    try {
      const text = await readTextFile(`${ctx.root}/${tab.path}`, { on: ctx.on });
      if (!this.current(ctx)) return;
      if (text === null) {
        if (tab.dirty) { tab.disk = null; tab.conflict = null; tab.gone = true; return; }
        tab.error = "This file is no longer there."; return;
      }
      tab.gone = false;
      if (text.includes("\0")) { tab.error = "Binary file · no text view."; return; }
      const truncated = text.length > MAX_TEXT;
      const value = truncated ? text.slice(0, MAX_TEXT) + "\n… (file truncated)" : text;
      tab.error = null;
      if (tab.state && tab.dirty) {
        if (text !== tab.disk) { tab.conflict = text; tab.updatedAt = Date.now(); }
        return;
      }
      if (tab.text === value && tab.state) return;
      const first = !tab.state;
      tab.disk = text; tab.text = value; tab.conflict = null;
      tab.version = (tab.version ?? 0) + 1;
      if (tab.state) {
        // Keep the cursor where it was.
        const r = tab.state.selected_range();
        tab.baseline = value;
        tab.state.set_value(value);
        tab.baseline = tab.state.value(); tab.dirty = false;
        tab.state.set_selected_range({ start: Math.min(r.start, value.length), end: Math.min(r.end, value.length) });
        tab.edits = (tab.edits ?? 0) + 1; tab.cache = null;
      } else {
        const ext = extOf(tab.path), indent = indentOf(value);
        tab.readonly = truncated ? "Read-only: the file is over 400 KB and shown cut." : ctx.on ? "Read-only: files on another machine can't be saved from here." : null;
        tab.indent = indent; tab.crlf = value.includes("\r\n"); tab.lang = LANG[ext] ?? ext;
        tab.state = EditorState.new({ language: LANG[ext] ?? ext, readonly: Boolean(tab.readonly), value, soft_wrap: this.wrap,
          tab_size: indent.size, hard_tabs: indent.hard, font_family: settings().font_family, syntax: this.syntax() });
        tab.baseline = tab.state.value();
        tab.state.on("change", (_e, cx) => this.edited(tab, cx));
        tab.state.on("focus", (_e, cx) => { this.editing = tab; cx.notify(); });
        tab.state.on("blur", () => { if (this.editing === tab) this.editing = null; });
        this.restoreDraft(tab, ctx);
      }
      if (!first) tab.updatedAt = Date.now();
      if (tab.mode === "diff" || !first) await this.loadDiff(tab, ctx);
    } catch { if (this.current(ctx)) tab.error = "Cannot show this file (binary, too large, or unreadable)."; }
  }

  // --- editing ------------------------------------------------------------

  valueOf(tab) {
    if (!tab.state) return tab.text ?? "";
    if (tab.cache?.edits !== (tab.edits ?? 0)) tab.cache = { edits: tab.edits ?? 0, value: tab.state.value() };
    return tab.cache.value;
  }

  edited(tab, cx) {
    tab.edits = (tab.edits ?? 0) + 1; tab.cache = null;
    this.toast = null;
    const dirty = !tab.readonly && this.valueOf(tab) !== tab.baseline;
    if (dirty !== Boolean(tab.dirty)) { tab.dirty = dirty; cx.notify(); }
    // Keep a draft, so closing the window or a reload doesn't lose the edit.
    tab.draftTask?.cancel();
    tab.draftTask = cx.timer.after(700, () => this.saveDraft(tab));
  }

  draftKey(tab) { return `draft:${this.on ?? ""}:${this.root}/${tab.path}`; }

  saveDraft(tab) {
    try {
      const v = tab.state ? this.valueOf(tab) : null;
      if (tab.dirty && v !== null && v.length <= MAX_DRAFT) localStorage.setItem(this.draftKey(tab), JSON.stringify({ text: v, disk: tab.disk }));
      else localStorage.removeItem(this.draftKey(tab));
    } catch {}
  }

  restoreDraft(tab) {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(this.draftKey(tab)) ?? "null"); } catch {}
    if (!d || tab.readonly || d.text === tab.baseline) { try { localStorage.removeItem(this.draftKey(tab)); } catch {} return; }
    // As an edit, so Undo takes you back to the file on disk.
    tab.state.set_selected_range({ start: 0, end: this.valueOf(tab).length });
    tab.state.replace(d.text);
    tab.state.set_selected_range({ start: 0, end: 0 });
    tab.edits = (tab.edits ?? 0) + 1; tab.cache = null;
    tab.dirty = true;
    tab.restored = true;
    // The file changed on disk since the draft was made.
    if (d.disk !== tab.disk) { tab.conflict = tab.disk; tab.disk = d.disk; }
  }

  async save(tab, cx) {
    const ctx = this.ctx;
    if (!tab?.state || !tab.dirty || tab.readonly || tab.saving || !ctx?.root || ctx.on) return false;
    if (tab.conflict !== undefined && tab.conflict !== null) { tab.saveError = "The file changed on disk. Choose Keep mine or Reload first."; cx.notify(); return false; }
    const v = this.valueOf(tab), path = tab.path;
    // Keep the file's line endings.
    const out = tab.crlf && !v.includes("\r\n") ? v.replace(/\n/g, "\r\n") : v;
    tab.saving = true; tab.saveError = null;
    this.selfWrites.set(path, Date.now());
    try {
      await writeTextFile(`${ctx.root}/${path}`, out, tab.gone ? null : tab.disk);
      tab.disk = out; tab.text = out; tab.baseline = v; tab.gone = false; tab.restored = false;
      tab.dirty = this.valueOf(tab) !== v;
      tab.savedAt = Date.now();
      this.selfWrites.set(path, Date.now());
      this.saveDraft(tab);
      cx.spawn(async (cx) => { await this.gitStatus(ctx); await this.loadDiff(tab, ctx); cx.notify(); });
      return true;
    } catch (e) {
      // Someone else wrote it since we read it: show their version as a conflict.
      const now = await readTextFile(`${ctx.root}/${path}`, { on: ctx.on }).catch(() => null);
      if (now !== null && now !== tab.disk) tab.conflict = now;
      else tab.saveError = `Couldn't save: ${String(e?.message ?? e).split("\n")[0]}`;
      return false;
    } finally { tab.saving = false; cx.notify(); }
  }

  async saveAll(cx) { for (const tab of this.tabs) if (tab.dirty) await this.save(tab, cx); }

  // Back to the file on disk (as an edit, so Undo brings yours back).
  revert(tab, cx) {
    if (!tab?.state) return;
    const disk = tab.conflict ?? tab.disk ?? "";
    tab.baseline = disk;
    tab.state.set_selected_range({ start: 0, end: this.valueOf(tab).length });
    tab.state.replace(disk);
    tab.cache = null; tab.baseline = tab.state.value();
    tab.disk = disk; tab.text = disk; tab.conflict = null; tab.saveError = null; tab.restored = false;
    this.edited(tab, cx);
    tab.dirty = false; this.saveDraft(tab);
    const ctx = this.ctx;
    cx.spawn(async (cx) => { await this.loadDiff(tab, ctx); cx.notify(); });
    cx.notify();
  }

  // Keep your text; the next save replaces what's on disk.
  keepMine(tab, cx) {
    if (tab.conflict == null) return;
    tab.disk = tab.conflict; tab.conflict = null; tab.saveError = null;
    cx.notify();
  }

  setWrap(on, cx) {
    this.wrap = on;
    try { localStorage.setItem("wrap", JSON.stringify(on)); } catch {}
    for (const tab of this.tabs) tab.state?.set_soft_wrap(on);
    cx.notify();
  }

  // A path this panel just wrote, renamed or deleted (or one inside such a folder).
  selfWrote(p) {
    for (const k of this.selfWrites.keys()) if (p === k || p.startsWith(k + "/")) return true;
    return false;
  }

  // --- rename and delete --------------------------------------------------

  isDir(path) {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return Boolean(this.entries.get(parent)?.find((x) => x.name === base(path))?.dir);
  }

  startRename(path, dir, cx) {
    if (!this.renameInput) return;
    this.deleting = null; this.creating = null; this.menuFor = null;
    this.renaming = { path, dir, error: null };
    this.renameInput.set_value(base(path));
    // Select the name without its extension, as VS Code does.
    const name = base(path), dot = dir ? -1 : name.lastIndexOf(".");
    this.renameInput.set_selected_range({ start: 0, end: dot > 0 ? dot : name.length });
    this.renameInput.focus();
    cx.notify();
  }

  rename(cx) {
    const r = this.renaming, ctx = this.ctx;
    if (!r || !ctx?.root) return;
    const name = this.renameInput.value().trim().replace(/^\/+|\/+$/g, "");
    const parent = r.path.includes("/") ? r.path.slice(0, r.path.lastIndexOf("/")) : "";
    if (!name || name.split("/").some((x) => x === ".." || x === ".")) { r.error = "Enter a name inside the repo."; cx.notify(); return; }
    const to = parent ? `${parent}/${name}` : name;
    if (to === r.path) { this.renaming = null; cx.notify(); return; }
    if (to.startsWith(r.path + "/")) { r.error = "A folder can't move inside itself."; cx.notify(); return; }
    // Never replace something that's there (a case-only rename of the same file is fine).
    const script = 'if [ -e "$2" ] && ! [ "$1" -ef "$2" ]; then exit 3; fi; mkdir -p "$(dirname "$2")" && mv "$1" "$2"';
    cx.spawn(async (cx) => {
      this.selfWrites.set(r.path, Date.now()); this.selfWrites.set(to, Date.now());
      const res = await exec("sh", ["-c", script, "code", `${ctx.root}/${r.path}`, `${ctx.root}/${to}`], { on: ctx.on }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (!this.current(ctx) || this.renaming !== r) return;
      if (res.code !== 0) { r.error = res.code === 3 ? `${name} already exists.` : (res.stderr || "Couldn't rename it.").trim().split("\n")[0]; cx.notify(); return; }
      this.renaming = null;
      this.moved(r.path, to, ctx, cx);
      for (let i = to.indexOf("/"); i > 0; i = to.indexOf("/", i + 1)) this.folders.add(to.slice(0, i));
      await this.refresh(cx, ctx, ["", ...this.folders]);
      cx.notify();
    });
  }

  // Open tabs, drafts, expanded folders and the recent list follow a rename.
  moved(from, to, ctx, cx) {
    const map = (p) => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : null);
    for (const tab of this.tabs) {
      const next = map(tab.path);
      if (!next) continue;
      try {
        const old = this.draftKey(tab), d = localStorage.getItem(old);
        localStorage.removeItem(old);
        if (this.active === tab.path) this.active = next;
        tab.path = next;
        if (d) localStorage.setItem(this.draftKey(tab), d);
      } catch { if (this.active === tab.path) this.active = next; tab.path = next; }
      // A new extension means a new language: reopen it, unless it has unsaved edits.
      if (tab.state && !tab.dirty && tab.lang !== (LANG[extOf(next)] ?? extOf(next))) {
        if (this.editing === tab) this.editing = null;
        tab.state.release(); tab.state = null; tab.text = undefined;
      }
      cx.spawn(async (cx) => { await this.load(tab, ctx); cx.notify(); });
    }
    this.folders = new Set([...this.folders].map((f) => map(f) ?? f));
    this.recent = this.recent.map((r) => ({ ...r, path: map(r.path) ?? r.path }));
    if (this.selDir !== undefined && map(this.selDir)) this.selDir = map(this.selDir);
  }

  startDelete(path, dir, cx) {
    this.renaming = null; this.creating = null; this.menuFor = null;
    this.deleting = { path, dir, error: null, noTrash: false, busy: false };
    cx.notify();
  }

  // To the Trash (macOS `trash`, or `gio trash`); without one, only after a second, explicit confirm.
  remove(permanent, cx) {
    const d = this.deleting, ctx = this.ctx;
    if (!d || !ctx?.root || d.busy) return;
    d.busy = true;
    const script = permanent ? 'rm -rf "$1"'
      : 'if command -v trash >/dev/null 2>&1 && [ "$(uname)" = Darwin ]; then trash "$1"; elif command -v gio >/dev/null 2>&1; then gio trash "$1"; else exit 9; fi';
    cx.spawn(async (cx) => {
      this.selfWrites.set(d.path, Date.now());
      const res = await exec("sh", ["-c", script, "code", `${ctx.root}/${d.path}`], { on: ctx.on }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (!this.current(ctx) || this.deleting !== d) return;
      d.busy = false;
      if (res.code === 9) { d.noTrash = true; cx.notify(); return; }
      if (res.code !== 0) { d.error = (res.stderr || "Couldn't delete it.").trim().split("\n").pop(); cx.notify(); return; }
      this.deleting = null;
      const gone = (p) => p === d.path || p.startsWith(d.path + "/");
      for (const tab of [...this.tabs]) if (gone(tab.path)) this.closeTab(tab.path, cx, true);
      this.recent = this.recent.filter((r) => !gone(r.path));
      for (const f of [...this.folders]) if (gone(f)) { this.folders.delete(f); this.entries.delete(f); }
      if (this.selDir !== undefined && gone(this.selDir)) this.selDir = undefined;
      await this.refresh(cx, ctx, ["", ...this.folders]);
      cx.notify();
    });
  }

  // --- new files and folders ---------------------------------------------

  // Where a new file goes: the folder last clicked in the tree, else the open file's folder, else the root.
  newDir() {
    if (this.selDir !== undefined) return this.selDir;
    const p = this.active ?? "";
    return p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
  }

  startCreate(kind, cx) {
    if (!this.newInput || !this.ctx?.root) return;
    this.renaming = null; this.deleting = null;
    this.creating = { kind, dir: this.newDir(), error: null };
    this.newInput.set_value("");
    if (this.width < 520) this.showTree = true;
    this.newInput.focus();
    cx.notify();
  }

  create(cx) {
    const c = this.creating, ctx = this.ctx, name = this.newInput.value().trim().replace(/^\/+|\/+$/g, "");
    if (!c || !ctx?.root) return;
    if (!name || name.split("/").some((s) => s === ".." || s === ".")) { c.error = "Enter a name inside the repo."; cx.notify(); return; }
    const rel = c.dir ? `${c.dir}/${name}` : name;
    // set -C: never replace a file that's already there.
    const script = c.kind === "folder" ? 'mkdir -p -- "$1"' : 'mkdir -p -- "$(dirname -- "$1")" && set -C && : > "$1"';
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", script, "code", `${ctx.root}/${rel}`], { on: ctx.on }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (!this.current(ctx)) return;
      if (r.code !== 0) { c.error = /exists|cannot overwrite/i.test(r.stderr) ? `${base(rel)} already exists.` : (r.stderr || "Couldn't create it.").trim().split("\n")[0]; cx.notify(); return; }
      this.creating = null;
      for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) this.folders.add(rel.slice(0, i));
      if (c.kind === "folder") this.folders.add(rel);
      this.selfWrites.set(rel, Date.now());
      await this.refresh(cx, ctx, ["", ...this.folders]);
      if (c.kind === "file") { this.open(rel, cx, { mode: "code" }); this.focusNew = rel; }
      cx.notify();
    });
  }

  async loadDiff(tab, ctx) {
    if (!ctx.git) { tab.diff = null; return; }
    const r = await exec("git", ["--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "HEAD", "--", tab.path], { cwd: ctx.root, on: ctx.on }).catch(() => null);
    if (!this.current(ctx)) return;
    let rows = parseDiff(r?.stdout ?? "");
    if (!rows.length && this.marks[tab.path] === "A" && tab.text !== undefined)
      rows = [{ kind: "@", text: "@@ new file @@" }, ...tab.text.split("\n").slice(0, 3000).map((text, i) => ({ kind: "+", n: i + 1, text }))];
    tab.diff = rows;
    tab.version = (tab.version ?? 0) + 1;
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
        const old = this.tabs.find((t) => t.path !== this.active && t !== tab && !t.dirty);
        if (!old) break;
        old.state?.release(); this.tabs.splice(this.tabs.indexOf(old), 1);
      }
      cx.spawn(async (cx) => {
        await this.load(tab, ctx);
        if (tab.mode === "diff") await this.loadDiff(tab, ctx);
        if (tab.pendingHit && tab.text !== undefined && this.active === tab.path) this.jumpToLine(tab, tab.pendingHit, cx);
        if (this.focusNew === tab.path) { this.focusNew = null; tab.state?.focus(); }
        cx.notify();
      });
    } else if (mode) { this.setMode(tab, mode, cx); }
    if (focus) { this.active = path; if (this.width < 520) this.showTree = false; }
    cx.notify();
  }

  // An unsaved tab asks first: Save, Don't save, or Cancel.
  closeTab(path, cx, force = false) {
    const i = this.tabs.findIndex((t) => t.path === path);
    if (i < 0) return;
    if (this.tabs[i].dirty && !force) { this.tabs[i].confirmClose = true; this.active = path; cx.notify(); return; }
    if (force) { this.tabs[i].dirty = false; this.saveDraft(this.tabs[i]); }
    if (this.editing === this.tabs[i]) this.editing = null;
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
      const on = !e.dir && path === this.active, pad = 6 + depth * 14;
      const renaming = this.renaming?.path === path, deleting = this.deleting?.path === path;
      const tools = !renaming && (this.hoverRow === path || this.menuFor === path || deleting) && Boolean(this.renameInput);
      const tool = (id, icon, tip, action) => div().id(`${id}-${path}`).size(20).flex().flex_none().items_center().justify_center().rounded(4)
        .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(svg(`${MOD}/${icon}.svg`).size(13));
      out.push(h_flex().id(`tree-${path}`).h(24).flex_none().pl(pad).pr(renaming ? 4 : tools ? 2 : 8).gap(6).items_center().rounded(5).cursor_pointer()
        .bg(on || deleting || renaming ? t.selected : t.surface).hover((s) => s.bg(t.hover))
        .on_hover((h, cx) => { const next = h ? path : this.hoverRow === path ? null : this.hoverRow; if (next !== this.hoverRow) { this.hoverRow = next; cx.notify(); } })
        .on_click((_e, cx) => { if (renaming) return; this.menuFor = null; this.selDir = e.dir ? path : prefix; return e.dir ? this.toggleFolder(path, cx) : this.open(path, cx); })
        .on_mouse_down("right", (_e, cx) => { this.menuFor = this.menuFor === path ? null : path; cx.notify(); })
        .child(e.dir ? svg(`${MOD}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`${MOD}/${e.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(t.muted))
        .when(renaming, (el) => el.child(h_flex().flex_1().min_w(0).h(22).px(5).rounded(4).bg(t.background).border_1()
          .border_color(this.renaming.error ? t.ansi1 : t.accent)
          .child(Input.new(this.renameInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground))))
        .when(!renaming, (el) => el.child(div().flex_1().min_w(0).truncate().text_color(mark && mark !== "•" ? this.markColor(mark, t) : t.foreground).child(e.name)))
        .when(tools, (el) => el
          .child(tool("rename", "pencil", "Rename (F2)", (cx) => this.startRename(path, e.dir, cx)))
          .child(tool("delete", "trash", "Delete", (cx) => this.startDelete(path, e.dir, cx))))
        .when(Boolean(mark) && !tools && !renaming, (el) => el.child(div().flex_none().text_size(10.5).text_color(this.markColor(mark, t)).child(mark))));
      if (renaming && this.renaming.error) out.push(div().pl(pad + 38).pb(2).text_size(10.5).text_color(t.ansi1).child(this.renaming.error));
      if (deleting) out.push(this.deleteRow(e, path, pad, t));
      if (e.dir && open) this.treeRows(path, depth + 1, out, t);
    }
    return out;
  }

  // Confirm under the row: what goes, and whether it can come back.
  deleteRow(e, path, pad, t) {
    const d = this.deleting, gone = (p) => p === path || p.startsWith(path + "/");
    const unsaved = this.tabs.filter((x) => gone(x.path) && x.dirty).length;
    const btn = (id, label, action, danger = false) => div().id(id).h(22).px(8).flex().flex_none().items_center().rounded(5).text_size(11.5).cursor_pointer()
      .bg(danger ? t.ansi1 : t.raised).text_color(danger ? t.background : t.foreground).hover((s) => s.opacity(0.85)).on_click(action).child(label);
    const what = e.dir ? `the folder ${e.name} and everything in it` : e.name;
    const text = d.noTrash ? `This machine has no Trash. Delete ${what} permanently? This can't be undone.`
      : `Move ${what} to the Trash?${this.marks[path] && this.marks[path] !== "D" ? ` ${e.dir ? "It holds" : "It has"} uncommitted changes.` : ""}`;
    return v_flex().ml(pad).mr(4).mb(4).p(8).gap(6).rounded(6).bg(t.ansi1 + "1a").border_1().border_color(t.ansi1 + "55").text_size(11.5)
      .child(div().text_color(t.foreground).child(text))
      .when(unsaved > 0, (el) => el.child(div().text_color(t.ansi3).child(`${unsaved} open file${unsaved === 1 ? " has" : "s have"} unsaved edits that will be lost.`)))
      .when(Boolean(d.error), (el) => el.child(div().text_color(t.ansi1).child(d.error)))
      .child(h_flex().gap(6)
        .child(btn("del-go", d.busy ? "Deleting…" : d.noTrash ? "Delete permanently" : "Move to Trash", (_e, cx) => this.remove(d.noTrash, cx), true))
        .child(btn("del-cancel", "Cancel", (_e, cx) => { this.deleting = null; cx.notify(); })));
  }

  // A line with the matches of `q` marked.
  marked(text, q, matchCase, t) {
    if (!q) return [text || " "];
    return pieces(text, q, matchCase).map((p) => p.hit
      ? div().flex_none().rounded(2).bg(t.ansi3 + "55").text_color(t.foreground).child(p.s)
      : div().flex_none().whitespace_nowrap().child(p.s));
  }

  searchBox(t) {
    const s = this.search;
    return h_flex().h(28).flex_none().mx(6).mt(8).mb(2).pl(8).pr(3).gap(6).items_center().rounded(6)
      .bg(t.background).border_1().border_color(s.q ? t.accent : t.border)
      .child(svg(`${MOD}/search.svg`).size(13).flex_none().text_color(t.dim))
      .child(Input.new(this.searchInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
      .child(this.seg("search-case", "Aa", s.matchCase, (_e, cx) => { s.matchCase = !s.matchCase; this.runSearch(cx); }).tooltip("Match case"))
      .when(Boolean(s.q), (e) => e.child(div().id("search-clear").size(20).flex().flex_none().items_center().justify_center().rounded(4)
        .text_size(11).text_color(t.dim).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
        .tooltip("Clear").on_click((_e, cx) => this.clearSearch(cx)).child("✕")));
  }

  searchResults(t, label) {
    const s = this.search, groups = [];
    for (const h of s.hits) {
      if (groups.at(-1)?.path !== h.path) groups.push({ path: h.path, hits: [] });
      groups.at(-1).hits.push(h);
    }
    const summary = s.busy ? "Searching…" : s.error ? s.error
      : !s.hits.length ? "No results." : `${s.hits.length}${s.capped ? "+" : ""} result${s.hits.length === 1 ? "" : "s"} in ${s.files} file${s.files === 1 ? "" : "s"}`;
    const out = [label("RESULTS"), div().px(8).pb(4).text_size(11.5).text_color(s.error ? t.ansi1 : t.dim).child(summary)];
    for (const g of groups) {
      const mark = this.marks[g.path];
      out.push(h_flex().id(`hit-file-${g.path}`).h(24).flex_none().px(6).gap(6).items_center().rounded(5).cursor_pointer()
        .hover((st) => st.bg(t.hover)).on_click((_e, cx) => this.openHit(g.hits[0], cx))
        .child(svg(`${MOD}/file.svg`).size(13).flex_none().text_color(t.muted))
        .child(div().flex_none().text_color(mark && mark !== "•" ? this.markColor(mark, t) : t.foreground).child(base(g.path)))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(g.path.includes("/") ? g.path.slice(0, g.path.lastIndexOf("/")) : ""))
        .child(div().flex_none().px(5).rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(g.hits.length))));
      for (const h of g.hits) {
        // Start the line near the first match, so it shows in a narrow panel.
        const i = occurrences(h.text, s.q, s.matchCase)[0] ?? 0, text = h.text.trimStart();
        const cut = Math.max(0, i - (h.text.length - text.length) - 24), shown = (cut ? "…" : "") + text.slice(cut);
        out.push(h_flex().id(`hit-${g.path}-${h.line}`).h(22).flex_none().pl(25).pr(6).gap(6).items_center().rounded(5).cursor_pointer()
          .bg(this.active === h.path && this.activeLine === h.line ? t.selected : t.surface)
          .hover((st) => st.bg(t.hover)).on_click((_e, cx) => { this.activeLine = h.line; this.openHit(h, cx); })
          .child(div().w(30).flex_none().text_right().text_size(10.5).text_color(t.dim).child(String(h.line)))
          .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(11.5).text_color(t.muted).children(this.marked(shown, s.q, s.matchCase, t))));
      }
    }
    return out;
  }

  createRow(t) {
    const c = this.creating;
    return v_flex().px(6).pb(4).gap(3)
      .child(div().px(2).text_size(10.5).text_color(t.dim).child(`New ${c.kind} in ${c.dir ? c.dir + "/" : base(this.root) + "/"}`))
      .child(h_flex().h(26).pl(6).pr(3).gap(6).items_center().rounded(5).bg(t.background).border_1().border_color(c.error ? t.ansi1 : t.accent)
        .child(svg(`${MOD}/${c.kind === "folder" ? "folder" : "file"}.svg`).size(13).flex_none().text_color(t.muted))
        .child(Input.new(this.newInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        .child(div().id("new-cancel").size(20).flex().flex_none().items_center().justify_center().rounded(4).text_size(11).text_color(t.dim)
          .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.creating = null; cx.notify(); }).child("✕")))
      .child(div().px(2).text_size(10.5).text_color(c.error ? t.ansi1 : t.dim).child(c.error ?? "Enter to create · a/b.txt makes folders too · Escape to cancel"));
  }

  explorer(t, w) {
    const label = (s) => div().px(8).pt(8).pb(4).text_size(10.5).font_semibold().text_color(t.dim).child(s);
    const recent = this.recent.slice(0, 8);
    const searching = Boolean(this.search.q.trim());
    return v_flex().id("explorer").when(w ? true : false, (e) => e.w(w).flex_none().border_r(1).border_color(t.border)).when(!w, (e) => e.flex_1())
      .h_full().min_h(0).bg(t.surface).text_size(12.5)
      .when(Boolean(this.searchInput), (e) => e.child(this.searchBox(t)))
      .when(searching, (e) => e.child(v_flex().id("search-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(8)
        .children(this.searchResults(t, label))))
      .when(!searching, (e) => e.child(v_flex().id("explorer-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(8)
        .child(label("CHANGED BY AGENTS"))
        .when(!recent.length, (e) => e.child(div().px(8).pb(4).text_size(11.5).text_color(t.dim)
          .child(this.ctx?.on ? "Not watched on a remote machine. Files still refresh every 10 s."
            : this.ctx?.root && this.ctx.git === false ? "Not a git repo, so it isn't watched. Files still refresh every 10 s."
            : "Files your agents change here show up as they change.")))
        .children(recent.map((r) => h_flex().id(`recent-${r.path}`).h(34).flex_none().px(8).gap(8).items_center().rounded(5).cursor_pointer()
          .bg(r.path === this.active ? t.selected : t.surface).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.open(r.path, cx, { mode: "diff" }))
          .child(div().size(6).flex_none().rounded(3).bg(Date.now() - r.at < 15000 ? t.working : t.dim))
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().text_color(t.foreground).child(base(r.path)))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child(`${ago(r.at)}${r.agents.length ? ` · ${r.agents.join(", ")}` : ""} · ${r.path}`)))))
        .child(h_flex().pr(4).items_center()
          .child(div().flex_1().min_w(0).truncate().child(label((this.root ? base(this.root) : "EXPLORER").toUpperCase())))
          .when(Boolean(this.root && this.newInput), (e) => e
            .child(this.iconButton("new-file", "plus", "New file (Cmd-Alt-N)", (_e, cx) => this.startCreate("file", cx)))
            .child(this.iconButton("new-folder", "folder-plus", "New folder", (_e, cx) => this.startCreate("folder", cx)))))
        .when(Boolean(this.creating), (e) => e.child(this.createRow(t)))
        .children(this.treeRows("", 0, [], t))
        .when(Boolean(this.error), (e) => e.child(div().p(8).text_size(11.5).text_color(t.ansi1).child(this.error)))
        .when(!this.entries.get("")?.length && !this.error, (e) => e.child(div().p(8).text_size(11.5).text_color(t.dim)
          .child(this.ctx?.cwd ? "Loading files…" : "Focus a terminal in a folder to see its code.")))));
  }

  findBar(tab, t) {
    const m = this.matches(tab), q = this.findInput.value();
    const canReplace = Boolean(tab.state && !tab.readonly && tab.mode !== "diff"), replacing = this.replaceOpen && canReplace;
    const count = !q ? "" : m.length ? `${this.find.at + 1} of ${m.length}${m.length >= MAX_MATCHES ? "+" : ""}` : "No results";
    const btn = (id, label, tip, action, live = m.length > 0) => div().id(id).h(22).min_w(22).px(4).flex().flex_none().items_center().justify_center().rounded(4)
      .text_size(12).cursor_pointer().text_color(live ? t.muted : t.border)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(action).child(label);
    const field = (input, extra) => h_flex().h(26).flex_1().min_w(0).pl(8).pr(3).gap(6).items_center().rounded(6).bg(t.background).border_1().border_color(t.accent)
      .child(Input.new(input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)).children(extra);
    return v_flex().id("find-bar").flex_none().px(10).py(4).gap(4).bg(t.surface).border_b(1).border_color(t.border)
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape") { cx.stop_propagation(); this.closeFind(cx); }
        else if (e.keystroke === "shift-enter") { cx.stop_propagation(); this.step(-1, cx); }
        else if (e.keystroke === "cmd-enter" && replacing) { cx.stop_propagation(); this.replaceAll(cx); }
      })
      .child(h_flex().gap(6).items_center()
        .child(btn("find-toggle-replace", replacing ? "⌄" : "›", canReplace ? "Toggle Replace (Cmd-Alt-F)" : "Replace works in Code view of a file you can save",
          (_e, cx) => { if (canReplace) { this.replaceOpen = !this.replaceOpen; if (this.replaceOpen) this.replaceInput.focus(); cx.notify(); } }, canReplace))
        .child(field(this.findInput, [this.seg("find-case", "Aa", this.find.matchCase, (_e, cx) => { this.find.matchCase = !this.find.matchCase; this.find.at = 0; this.reveal(cx); }).tooltip("Match case")]))
        .child(div().flex_none().min_w(64).text_size(11.5).text_color(q && !m.length ? t.ansi1 : t.dim).child(count))
        .child(btn("find-prev", "↑", "Previous match (Shift-Enter)", (_e, cx) => this.step(-1, cx)))
        .child(btn("find-next", "↓", "Next match (Enter)", (_e, cx) => this.step(1, cx)))
        .child(btn("find-close", "✕", "Close (Escape)", (_e, cx) => this.closeFind(cx), true)))
      .when(replacing, (e) => e.child(h_flex().gap(6).items_center()
        .child(div().w(22).flex_none())
        .child(field(this.replaceInput, []))
        .child(btn("replace-one", "Replace", "Replace this match (Enter)", (_e, cx) => this.replaceOne(cx)))
        .child(btn("replace-all", "All", "Replace all (Cmd-Enter)", (_e, cx) => this.replaceAll(cx)))
        .child(div().w(22).flex_none())));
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
          .child(div().max_w(160).truncate().text_size(12).text_color(on ? t.foreground : t.muted).when(Boolean(tab.readonly), (e) => e.italic())
            .when(Boolean(mark && mark !== "•"), (e) => e.text_color(this.markColor(mark, t))).child(base(tab.path)))
          .when(Boolean(fresh), (e) => e.child(div().size(6).rounded(3).bg(t.working).loop("opacity", { from: 0.35, to: 1, period: 1200 })))
          .child(div().id(`close-${tab.path}`).size(18).flex().items_center().justify_center().rounded(4).text_size(tab.dirty ? 14 : 11)
            .text_color(tab.dirty ? t.foreground : t.dim).tooltip(tab.dirty ? "Unsaved · click to close" : "Close")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(tab.path, cx); }).child(tab.dirty ? "●" : "✕"));
      }));
  }

  diffView(tab, t) {
    const s = settings();
    if (!tab.diff) return div().p(12).text_size(12).text_color(t.dim).child(this.ctx?.git ? "Reading the diff…" : "Not a git repo, so there's nothing to compare with.");
    if (!tab.diff.length) return div().p(12).text_size(12).text_color(t.dim).child("No changes against HEAD.");
    const width = Math.max(2, String(tab.diff.reduce((m, r) => Math.max(m, r.n ?? 0), 0)).length) * 8 + 6;
    const m = this.matches(tab), hits = new Set(m), cur = m[this.find.at];
    const q = this.find.open ? this.findInput?.value() ?? "" : "";
    return v_flex().id("diff-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.diffScroll).py(4).font_family(s.font_family).text_size(s.font_size ?? 12)
      .children(tab.diff.map((r, i) => r.kind === "@"
        ? div().id(`d-${i}`).h(22).flex_none().px(10).flex().items_center().bg(t.raised).text_color(t.dim).truncate().child(r.text)
        : h_flex().id(`d-${i}`).h(20).flex_none().gap(8).items_center()
          .when(r.kind === "+", (e) => e.bg(t.ansi2 + "1f")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "1f"))
          .when(i === cur, (e) => e.border_l(2).border_color(t.accent))
          .child(div().w(width).flex_none().text_right().text_color(t.dim).child(String(r.n)))
          .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : t.dim).child(r.kind.trim()))
          .child(hits.has(i)
            ? h_flex().flex_1().min_w(0).overflow_hidden().text_color(t.foreground).children(this.marked(r.text, q, this.find.matchCase, t))
            : div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text || " "))));
  }

  editor(t) {
    const tab = this.tabs.find((x) => x.path === this.active);
    const s = settings();
    if (!tab) return v_flex().flex_1().h_full().min_w(0).items_center().justify_center().gap(6).bg(t.background).text_color(t.dim)
      .when(this.tabs.length > 0, (e) => e.child(this.tabStrip(t)))
      .child(svg(`${MOD}/code.svg`).size(28).text_color(t.border))
      .child(div().text_size(12.5).child("Open a file from the explorer"))
      .child(div().text_size(11.5).child(this.follow ? "Follow is on: files open as your agents edit them" : "Turn on Follow to open files as agents edit them"));
    const recent = this.recent.find((r) => r.path === tab.path);
    const crumbs = tab.path.split("/");
    const editable = tab.state && !tab.readonly && tab.mode !== "diff";
    const btn = (id, label, action, primary = false) => div().id(id).h(22).px(8).flex().flex_none().items_center().rounded(5).text_size(11.5).cursor_pointer()
      .bg(primary ? t.accent : t.raised).text_color(primary ? t.background : t.foreground)
      .hover((st) => st.opacity(0.85)).on_click(action).child(label);
    const banner = (id, color, text, buttons) => h_flex().id(id).min_h(32).flex_none().px(12).py(4).gap(8).items_center().bg(color + "22")
      .border_b(1).border_color(color + "66").text_size(11.5)
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(text)).children(buttons);
    return v_flex().flex_1().h_full().min_w(0).min_h(0).bg(t.background)
      .child(this.tabStrip(t))
      .child(h_flex().h(30).flex_none().px(12).gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(h_flex().flex_1().min_w(0).gap(4).items_center().truncate()
          .children(crumbs.map((c, i) => div().flex_none().text_color(i === crumbs.length - 1 ? t.foreground : t.dim).child(i ? `› ${c}` : c))))
        .when(Boolean(recent) && !tab.dirty, (e) => e.child(div().flex_none().text_color(t.dim).child(`edited ${ago(recent.at)}${recent.agents.length ? ` · ${recent.agents.join(", ")}` : ""}`)))
        .when(Boolean(tab.dirty && !tab.readonly), (e) => e.child(btn("save", tab.saving ? "Saving…" : "Save", (_e, cx) => this.save(tab, cx), true).tooltip("Save (Cmd-S)")))
        .when(Boolean(tab.savedAt && Date.now() - tab.savedAt < 3000 && !tab.dirty), (e) => e.child(div().flex_none().text_color(t.ansi2).child("Saved")))
        .when(Boolean(this.findInput), (e) => e.child(this.iconButton("find", "search", "Find (Cmd-F) · Replace (Cmd-Alt-F)", (_e, cx) => (this.find.open ? this.closeFind(cx) : this.openFind(cx)), this.find.open)))
        .when(Boolean(this.ctx?.git), (e) => e
          .child(this.seg("mode-code", "Code", tab.mode !== "diff", (_e, cx) => this.setMode(tab, "code", cx)))
          .child(this.seg("mode-diff", "Diff", tab.mode === "diff", (_e, cx) => this.setMode(tab, "diff", cx)))))
      .when(Boolean(tab.confirmClose), (e) => e.child(banner("confirm-close", t.ansi3, `Save changes to ${base(tab.path)} before closing?`, [
        btn("cc-save", "Save", (_e, cx) => cx.spawn(async (cx) => { tab.confirmClose = false; if (await this.save(tab, cx)) this.closeTab(tab.path, cx); })),
        btn("cc-discard", "Don't save", (_e, cx) => { tab.confirmClose = false; this.closeTab(tab.path, cx, true); }),
        btn("cc-cancel", "Cancel", (_e, cx) => { tab.confirmClose = false; cx.notify(); })])))
      .when(tab.conflict != null && !tab.confirmClose, (e) => e.child(banner("conflict", t.ansi1,
        `${base(tab.path)} changed on disk${recent?.agents.length ? ` (${recent.agents.join(", ")})` : ""} while you were editing it.`, [
          btn("cf-reload", "Reload from disk", (_e, cx) => this.revert(tab, cx)),
          btn("cf-mine", "Keep mine", (_e, cx) => this.keepMine(tab, cx))])))
      .when(Boolean(tab.gone && tab.dirty), (e) => e.child(banner("gone", t.ansi1, "This file was deleted on disk. Save to create it again.", [])))
      .when(Boolean(tab.restored && tab.conflict == null), (e) => e.child(banner("restored", t.accent, "Unsaved changes restored from your last session.", [
        btn("rs-ok", "Keep", (_e, cx) => { tab.restored = false; cx.notify(); }),
        btn("rs-discard", "Discard", (_e, cx) => this.revert(tab, cx))])))
      .when(Boolean(tab.saveError), (e) => e.child(banner("save-error", t.ansi1, tab.saveError, [btn("se-ok", "OK", (_e, cx) => { tab.saveError = null; cx.notify(); })])))
      .when(this.find.open && Boolean(this.findInput) && !tab.error, (e) => e.child(this.findBar(tab, t)))
      .child(tab.error ? div().flex_1().p(12).text_size(12).text_color(t.dim).child(tab.error)
        : tab.mode === "diff" ? this.diffView(tab, t)
        : tab.state ? Editor.new(tab.state).font_family(s.font_family).text_size(s.font_size ?? 12).flex_1().min_h(0)
        : div().flex_1().p(12).text_size(12).text_color(t.dim).child("Loading file…"))
      .child(this.statusBar(tab, t, editable));
  }

  statusBar(tab, t, editable) {
    const ext = extOf(tab.path);
    let pos = "";
    if (tab.state && tab.mode !== "diff") {
      const r = tab.state.selected_range(), v = this.valueOf(tab), { line, col } = lineCol(v, r.end);
      pos = `Ln ${line}, Col ${col}${r.end !== r.start ? ` (${Math.abs(r.end - r.start)} selected)` : ""}`;
    }
    const item = (s) => div().flex_none().child(s);
    return h_flex().h(24).flex_none().px(10).gap(12).items_center().border_t(1).border_color(t.border).bg(t.surface).text_size(11).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().text_color(tab.readonly ? t.ansi3 : tab.dirty ? t.foreground : t.dim)
        .child(tab.readonly ?? (tab.mode === "diff" ? "Diff against HEAD · switch to Code to edit" : tab.dirty ? "● Unsaved" : this.toast ?? "")))
      .when(Boolean(pos), (e) => e.child(item(pos)))
      .when(Boolean(tab.indent), (e) => e.child(item(tab.indent.hard ? "Tabs" : `Spaces: ${tab.indent.size}`)))
      .child(item(tab.crlf ? "CRLF" : "LF"))
      .child(item(LANG_NAME[ext] ?? ext.toUpperCase()))
      .child(div().id("wrap").flex_none().px(4).rounded(4).cursor_pointer().text_color(this.wrap ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover)).tooltip(this.wrap ? "Word wrap is on (Alt-Z)" : "Word wrap is off (Alt-Z)")
        .on_click((_e, cx) => this.setWrap(!this.wrap, cx)).child("Wrap"));
  }

  render(cx) {
    const t = theme();
    if (!checking()) this.relocate(cx);
    const wide = this.width >= 520, inTab = Boolean(props()?.tab);
    const treeW = Math.min(300, Math.max(200, Math.round(this.width * 0.28)));
    const changed = Object.values(this.marks).filter((m) => m !== "•").length, unsaved = this.dirtyCount();
    const active = this.tabs.find((x) => x.path === this.active);
    return v_flex().id("root").size_full().min_h(0).rounded(inTab ? 0 : 10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground)
      .on_size_change((size, cx) => { const w = size.width / (settings().zoom || 1); if (Math.abs(w - this.width) > 2) { this.width = w; cx.notify(); } })
      .on_key_down((e, cx) => {
        if (!this.findInput) return;
        const k = e.keystroke, stop = () => cx.stop_propagation();
        if (k === "cmd-s") { stop(); if (active) this.save(active, cx); }
        else if (k === "cmd-alt-s") { stop(); this.saveAll(cx); }
        else if (k === "cmd-f" && this.active) { stop(); this.openFind(cx); }
        else if (k === "cmd-alt-f" && this.active) { stop(); this.openReplace(cx); }
        else if (k === "cmd-shift-f") { stop(); if (!wide) this.showTree = true; this.searchInput.focus(); cx.notify(); }
        else if (k === "alt-z") { stop(); this.setWrap(!this.wrap, cx); }
        else if (k === "cmd-alt-n") { stop(); this.startCreate("file", cx); }
        else if (k === "escape" && this.creating) { stop(); this.creating = null; cx.notify(); }
        else if (k === "escape" && (this.renaming || this.deleting || this.menuFor)) { stop(); this.renaming = null; this.deleting = null; this.menuFor = null; cx.notify(); }
        else if (k === "f2" && !this.renaming && (this.hoverRow || this.active)) { stop(); const p = this.hoverRow ?? this.active; this.startRename(p, this.isDir(p), cx); }
        else if (k === "escape" && this.find.open) { stop(); this.closeFind(cx); }
        else if (this.find.open && k === "f3") { stop(); this.step(1, cx); }
        else if (this.find.open && k === "shift-f3") { stop(); this.step(-1, cx); }
      })
      .child(h_flex().h(42).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .when(!wide, (e) => e.child(this.iconButton("toggle-tree", "folder", this.showTree ? "Show the editor" : "Show the explorer",
          (_e, cx) => { this.showTree = !this.showTree; cx.notify(); }, this.showTree)))
        .child(div().text_size(13).font_semibold().child("Code"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
          .child(this.root ? `${base(this.root)}${this.ctx?.branch ? ` · ${this.ctx.branch}` : ""}${changed ? ` · ${changed} changed` : ""}` : ""))
        .when(unsaved > 0, (e) => e.child(div().id("unsaved").flex_none().px(6).h(22).flex().items_center().rounded(5).text_size(11).cursor_pointer()
          .text_color(t.foreground).bg(t.raised).hover((s) => s.bg(t.hover)).tooltip("Save all (Cmd-Alt-S)")
          .on_click((_e, cx) => this.saveAll(cx)).child(`● ${unsaved} unsaved`)))
        .child(this.seg("follow", this.follow ? "Follow on" : "Follow off", this.follow, (_e, cx) => {
          this.follow = !this.follow;
          try { localStorage.setItem("follow", JSON.stringify(this.follow)); } catch {}
          cx.notify();
        }).tooltip("Open files as agents edit them (not while you're editing)"))
        .child(this.iconButton("refresh", "refresh", "Refresh", (_e, cx) => { const ctx = this.ctx; if (ctx?.root) cx.spawn(async (cx) => { await this.refresh(cx, ctx); await this.reloadTabs(cx, ctx, null); }); }))
        .when(!inTab, (e) => e.child(this.iconButton("open-tab", "external", "Open in a tab", () => run("tab.new", { mod: "code-control", props: { tab: true }, name: "Code" })))))
      .child(h_flex().flex_1().min_h(0)
        .when(wide, (e) => e.child(this.explorer(t, treeW)).child(this.editor(t)))
        .when(!wide && this.showTree, (e) => e.child(this.explorer(t, 0)))
        .when(!wide && !this.showTree, (e) => e.child(this.editor(t))));
  }
}
