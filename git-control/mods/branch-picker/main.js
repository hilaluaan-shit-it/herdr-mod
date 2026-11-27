// VS Code-style "checkout to…" for the focused terminal's repo, as a side panel
// (the "branches" child of the main-graph layout's panel stack) or a popup.
// Follows the focused terminal: switching pane, tab or space reloads the list.
// Type to filter, ↑/↓ and Enter to pick, Esc clears / goes back.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { exec, theme, props, closeOverlay, notify, checking, spaces, panes, layout, run, shared } from "herdr";
import { gitStatus, fetch as gitFetch, sync as gitSync, syncLabel } from "./sync.js";

const NEW = { kind: "new", label: "Create new branch…" };
const NEW_FROM = { kind: "new-from", label: "Create new branch from…" };
const PLACEHOLDER = "Filter branches, Enter to checkout";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Where git runs: the focused terminal of the shown tab, else the space's folder.
function target() {
  const space = spaces().find((x) => x.active);
  const tab = space?.tabs?.find((t) => t.active)?.id;
  const inTab = panes().filter((p) => p.tab === tab && p.terminal);
  const pane = inTab.find((p) => p.focused) ?? inTab[0];
  // Not in a repo: this space's repo, as the git-control tab strip resolved it.
  const cur = shared("git.current");
  if (!pane?.branch && cur?.cwd && cur.space === space?.id) return { cwd: cur.cwd, branch: cur.branch ?? null, on: cur.on ?? null };
  return { cwd: pane?.cwd ?? space?.folder ?? null, branch: pane?.branch ?? space?.branch ?? null, on: space?.machine ?? null };
}

export default class BranchPicker extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay ?? null;
    this.mode = "list"; // list | base | name
    this.base = null;
    this.branches = [];
    this.current = null;
    this.error = null;
    this.busy = false;
    this.loading = false;
    this.key = null;
    this.visible = false;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.setMode("list", PLACEHOLDER, false);
    if (this.overlay) {
      const tg = target();
      this.fixed = { cwd: p.cwd ?? tg.cwd, on: p.on ?? tg.on };
      this.input.focus();
      cx.timer.after(300, () => this.input.focus());
    }
  }

  git(args) {
    return exec("git", args, { cwd: this.cwd, on: this.on, timeout: 60000 });
  }

  reload(cx, where) {
    this.cwd = where.cwd;
    this.on = where.on;
    if (checking()) return;
    this.loading = true;
    cx.spawn(async (cx) => { await this.load(); this.loading = false; cx.notify(); });
  }

  async load() {
    this.error = null;
    this.st = null; // the previous folder's branch, Push and Pull must not linger

    try {
      if (!this.cwd) { this.branches = []; this.current = null; this.error = "No terminal folder to read."; return; }
      const top = await this.git(["rev-parse", "--show-toplevel"]);
      if (top.code !== 0) { this.branches = []; this.current = null; this.error = `Not a git repository: ${this.cwd}`; return; }
      this.cwd = top.stdout.trim();
      const cur = await this.git(["branch", "--show-current"]);
      this.current = cur.stdout.trim() || null;
      const r = await this.git(["for-each-ref", "--sort=-committerdate",
        "--format=%(refname)%09%(refname:short)%09%(objectname:short)%09%(committerdate:relative)",
        "refs/heads", "refs/remotes"]);
      const all = r.stdout.split("\n").filter(Boolean).map((l) => {
        const [ref, name, sha, when] = l.split("\t");
        return { kind: "branch", ref, name, sha, when, remote: ref.startsWith("refs/remotes/") };
      }).filter((b) => !b.ref.endsWith("/HEAD"));
      // Recently checked-out order from the reflog, newest first (like `git switch -`).
      const log = await this.git(["reflog", "-n", "500", "--format=%gs"]).catch(() => ({ stdout: "" }));
      const recent = [];
      for (const line of log.stdout.split("\n")) {
        const m = /^checkout: moving from (.+) to (.+)$/.exec(line);
        if (!m) continue;
        for (const n of [m[2], m[1]]) if (!recent.includes(n)) recent.push(n);
      }
      const rank = (b) => (b.name === this.current ? -1 : recent.includes(b.name) ? recent.indexOf(b.name) : 1e6);
      const local = all.filter((b) => !b.remote).map((b, i) => ({ b, i }))
        .sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i).map((x) => x.b);
      const names = new Set(local.map((b) => b.name));
      // A remote with a local twin is noise: show only remotes you don't have yet.
      const remote = all.filter((b) => b.remote && !names.has(b.name.replace(/^[^/]+\//, "")));
      this.branches = [...local, ...remote];
      this.st = await gitStatus(this.cwd, this.on);
      this.at = this.offset() + this.previousIndex();
    } catch (e) {
      this.error = String(e?.message ?? e);
    }
  }

  // Rows above the branches: the create actions, VS Code style, when not filtering.
  offset() { return this.mode === "list" && !this.filter ? 2 : 0; }

  // Preselect the previous branch, so Enter toggles back.
  previousIndex() {
    const i = this.branches.findIndex((b) => !b.remote && b.name !== this.current);
    return i < 0 ? 0 : i;
  }

  close() {
    if (this.overlay) closeOverlay(this.overlay);
    else run("layout.hide", { id: "panel" });
  }

  rows() {
    if (this.mode === "name") return [];
    const f = this.filter.toLowerCase();
    const list = this.branches.filter((b) => !f || b.name.toLowerCase().includes(f));
    if (this.mode === "base") return list;
    const typed = this.filter.trim();
    const exact = this.branches.some((b) => b.name === typed);
    const actions = typed
      ? (exact ? [] : [{ kind: "new-named", label: `Create new branch "${typed}"` }])
      : [];
    return this.offset() ? [NEW, NEW_FROM, ...list] : [...list, ...actions];
  }

  setMode(mode, placeholder, focus = true) {
    this.mode = mode;
    this.filter = "";
    this.at = mode === "list" ? this.offset() + this.previousIndex() : 0;
    this.input = InputState.new({ placeholder });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = this.filter ? 0 : this.mode === "list" ? this.offset() + this.previousIndex() : 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => (this.mode === "name" ? this.create(cx) : this.pick(this.rows()[this.at], cx)));
    if (focus) this.input.focus();
  }

  pick(r, cx) {
    if (!r || this.busy) return;
    if (r.kind === "new-named") { this.base = null; return this.create(cx); }
    if (r.kind === "new") { this.base = null; this.setMode("name", "New branch name (Enter to create)"); }
    else if (r.kind === "new-from") this.setMode("base", "Select a branch to create the new branch from");
    else if (this.mode === "base") { this.base = r.name; this.setMode("name", `New branch name, from ${r.name}`); }
    else return this.checkout(r, cx);
    cx?.notify();
  }

  async runGit(args, ok, cx) {
    this.busy = true;
    const r = await this.git(args).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
    this.busy = false;
    if (r.code === 0) {
      notify({ title: ok, level: "success", timeout: 2500 });
      if (this.overlay) return this.close();
      // Panel stays open: back to the list, fresh.
      this.setMode("list", PLACEHOLDER, false);
      this.key = null; // next render reloads
    } else {
      this.error = (r.stderr || r.stdout || "git failed").trim();
    }
  }

  checkout(b, cx) {
    if (!b.remote) return this.spawnRun(cx, ["switch", b.name], `Switched to ${b.name}`);
    const local = b.name.replace(/^[^/]+\//, "");
    const exists = this.branches.some((x) => !x.remote && x.name === local);
    return this.spawnRun(cx, exists ? ["switch", local] : ["switch", "--track", b.name], `Switched to ${local}`);
  }

  create(cx) {
    const name = this.filter.trim();
    if (!name) return;
    this.spawnRun(cx, ["switch", "-c", name, ...(this.base ? [this.base] : [])], `Created and switched to ${name}`);
  }

  doSync(cx, what) {
    if (this.busy || !this.st) return;
    this.busy = what;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try { notify({ title: await gitSync(this.cwd, this.on, this.st, what), level: "success", timeout: 2500 }); }
      catch (e) { this.error = String(e?.message ?? e); }
      this.busy = false;
      this.st = await gitStatus(this.cwd, this.on);
      cx.notify();
    });
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => { await gitFetch(this.cwd, this.on); await this.load(); this.loading = false; cx.notify(); });
  }

  spawnRun(cx, args, ok) {
    if (this.busy) return;
    this.error = null;
    cx.spawn(async (cx) => { const p = this.runGit(args, ok, cx); cx.notify(); await p; cx.notify(); });
  }

  syncBar(t) {
    const st = this.st;
    const btn = (id, icon, label, what, title) => h_flex().id(`bp-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
      .border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => this.doSync(cx, what))
      .child(this.busy === what
        ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().spin(900)
        : svg(icon).size(12).flex_none())
      .child(label);
    const row = h_flex().gap(6).items_center().flex_wrap()
      .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(`${st.branch}${st.dirty ? "*" : ""}`));
    if (!st.upstream) {
      return row.child(div().flex_1())
        .child(btn("publish", "mods/branch-picker/cloud-upload.svg", st.remote ? `Publish to ${st.remote}` : "No remote", "sync"));
    }
    return row
      .child(div().flex_none().text_size(11).text_color(t.dim).child(st.upstream))
      .child(div().flex_1())
      .child(btn("sync", "mods/branch-picker/sync.svg", syncLabel(st), "sync"))
      .child(btn("pull", "mods/branch-picker/sync.svg", "Pull", "pull"))
      .child(btn("push", "mods/branch-picker/cloud-upload.svg", "Push", "push"));
  }

  render(cx) {
    const t = theme();
    const panel = !this.overlay;

    // Panel: follow the focused terminal; reload when it, its branch, or visibility changes.
    if (panel) {
      const root = layout(), box = find(root, "panel"), body = find(root, "panel-body");
      // Its own panel, or the Branches tab of the Git control panel (git-stack).
      const git = find(root, "git-stack");
      const visible = Boolean(box && !box.hidden && (body?.active === "branches" || (body?.active === "git" && git?.active === "branches")));
      const where = target();
      const key = `${where.on}|${where.cwd}|${where.branch}`;
      if (visible && (!this.visible || key !== this.key) && !this.busy) {
        if (!this.visible) this.input.focus();
        this.key = key;
        this.reload(cx, where);
      }
      this.visible = visible;
    } else if (this.key === null) {
      this.key = "overlay";
      this.reload(cx, this.fixed);
    }

    const rows = this.rows();
    if (this.at >= rows.length) this.at = Math.max(0, rows.length - 1);
    const prev = this.filter || this.mode !== "list" ? -1 : this.offset() + this.previousIndex();
    const title = this.mode === "name" ? "Create new branch" : this.mode === "base" ? "Create from…" : "Branches";

    const row = (r, i) => {
      const on = i === this.at;
      const base = h_flex().id(`bp-${i}`).px(8).h(30).flex_none().gap(8).items_center().rounded(6).cursor_pointer()
        .when(on, (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.at = i; this.pick(r, cx); });
      if (r.kind !== "branch") {
        return base.text_color(t.muted).child(div().w(14).flex_none().text_color(t.dim).child("+")).child(div().min_w(0).truncate().child(r.label));
      }
      const here = !r.remote && r.name === this.current;
      return base
        .child(svg("mods/branch-picker/branch.svg").size(14).flex_none().text_color(here ? t.accent : r.remote ? t.dim : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(r.remote ? t.muted : t.foreground).when(here, (d) => d.font_semibold()).child(r.name))
        .when(here, (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("current")))
        .when(!here && i === prev, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("previous")))
        .when(!here && i !== prev, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(r.when ?? "")));
    };

    return v_flex().id("branch-picker").track_focus(this.handle).size_full().min_h(0)
      .p(panel ? 10 : 18).gap(8).bg(panel ? t.chrome : t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key, n = rows.length;
        if (k === "escape") {
          if (this.mode !== "list" || this.filter) { this.setMode("list", PLACEHOLDER); cx.notify(); cx.stop_propagation(); return; }
          return this.close();
        }
        if (!n) return;
        if (k === "down") this.at = (this.at + 1) % n;
        else if (k === "up") this.at = (this.at + n - 1) % n;
        else return;
        this.scroll.scroll_to_item(this.at);
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().gap(8).px(2)
        .child(div().flex_none().text_size(panel ? 13 : 15).font_semibold().text_color(t.foreground).child(title))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.current ? `on ${this.current}` : ""))
        .child(div().id("bp-refresh").flex_none().px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx)).child(this.loading ? "…" : "↻"))
        .when(!panel, (el) => el.child(div().id("bp-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc"))))
      .when(Boolean(this.st), (el) => el.child(this.syncBar(t)))
      .child(h_flex().h(32).flex_none().px(10).gap(8).items_center().rounded(8).border_1().border_color(t.accent).bg(t.background)
        .child(svg(this.mode === "name" ? "mods/branch-picker/branch.svg" : "mods/workspace-chrome/search.svg").size(14).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
      .when(Boolean(this.error), (el) => el.child(div().px(8).py(6).rounded(6).text_size(12).text_color(t.blocked).bg(t.background).child(this.error)))
      .when(this.busy === true, (el) => el.child(div().px(8).text_size(12).text_color(t.dim).child("Working…")))
      .when(this.mode === "name", (el) => el.child(div().px(8).text_size(12).text_color(t.dim)
        .child(`Enter to create${this.base ? ` from ${this.base}` : ""}. Esc to go back.`)))
      .child(panel
        ? v_flex().id("bp-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).children(rows.map(row))
        : v_flex().id("bp-list").h(Math.min(420, rows.length * 30)).flex_none().overflow_y_scrollbar().track_scroll(this.scroll).children(rows.map(row)));
  }
}
