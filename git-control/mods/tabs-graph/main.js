import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, layout, settings, nextCommand, notify, checking } from "herdr";
import { gitStatus, fetch as gitFetch, sync as gitSync, syncLabel } from "./git-sync.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // Keys open a panel as its button does: "cmd-g": "tabs-graph.graph" in keys.json.
    cx.spawn(async (cx) => { for (;;) { this.togglePanel(await nextCommand()); cx.notify(); } });
    // Git status for the toolbar (branch*, behind↓ ahead↑): every 5 s, fetch every 3 min.
    this.git = { key: null, st: null, syncing: false, fetched: 0 };
    if (checking()) return;
    cx.timer.every(5000, (cx) => this.refreshGit(cx));
  }

  // Status first (fast), then a background fetch every 3 min and status again.
  // A newer folder wins: results for an old one are dropped.
  refreshGit(cx) {
    const where = this.gitWhere;
    if (!where?.cwd || this.git.syncing) return;
    cx.spawn(async (cx) => {
      const st = await gitStatus(where.cwd, where.on);
      if (this.gitWhere !== where) return;
      this.git.st = st;
      cx.notify();
      if (st && !this.git.fetching && Date.now() - this.git.fetched > 180000) {
        this.git.fetching = true;
        this.git.fetched = Date.now();
        await gitFetch(where.cwd, where.on);
        this.git.fetching = false;
        if (this.gitWhere !== where) return;
        this.git.st = await gitStatus(where.cwd, where.on);
        cx.notify();
      }
    });
  }

  runSync(cx) {
    const where = this.gitWhere, st = this.git.st;
    if (!where?.cwd || !st || this.git.syncing) return;
    this.git.syncing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try { notify({ title: await gitSync(where.cwd, where.on, st), level: "success", timeout: 2500 }); }
      catch (e) { notify({ title: "Sync failed", body: String(e?.message ?? e), level: "error" }); }
      this.git.syncing = false;
      this.git.st = await gitStatus(where.cwd, where.on);
      cx.notify();
    });
  }

  // graph, pr and branches live in the Git control panel's own stack:
  // their keys (cmd-g, cmd-shift-b) open that panel on that tab.
  togglePanel(id) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body"), git = find(root, "git-stack");
    if (git?.children?.some((c) => c.id === id)) {
      if (!panel.hidden && body.active === "git" && git.active === id) run("layout.hide", { id: "panel" });
      else { run("layout.select", { stack: "git-stack", child: id }); run("layout.select", { stack: "panel-body", child: "git" }); run("layout.show", { id: "panel" }); }
      return;
    }
    if (!panel || !body?.children?.some((c) => c.id === id)) return;
    if (!panel.hidden && body.active === id) run("layout.hide", { id: "panel" });
    else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), "git"];
    this.syncPanel(space, panel, body, enabled);
    // Branch + sync buttons: the focused terminal in the shown tab, as the branches panel uses.
    const tabPanes = panes().filter(p => p.tab === selected && p.terminal);
    // Re-read git status as soon as the focused folder or its branch changes.
    const focusPane = tabPanes.find(p => p.focused) ?? tabPanes[0];
    // Not in a repo: this space's repo, as the git-control tab strip resolved it.
    const lastRepo = shared("git.current"), useLast = !focusPane?.branch && lastRepo?.cwd && lastRepo.space === space?.id;
    const gw = useLast ? { cwd: lastRepo.cwd, on: lastRepo.on ?? null } : { cwd: focusPane?.cwd ?? space?.folder ?? null, on: space?.machine ?? null };
    const gkey = `${gw.on}|${gw.cwd}|${useLast ? lastRepo.branch : focusPane?.branch ?? space?.branch}`;
    if (gkey !== this.git.key) { this.git.key = gkey; this.gitWhere = gw; this.git.st = null; this.git.fetched = 0; if (!checking()) this.refreshGit(cx); }
    const gst = this.git.st;
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .max_w(220).text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => this.togglePanel(id)).child(svg(icon).size(14).flex_none()).child(div().min_w(0).truncate().child(label));
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .child(panelButton("git", "Git control", "mods/git-graph/icons/graph.svg"))
      .when(Boolean(body?.children?.some(c => c.id === "figma")), el => el.child(panelButton("figma", "Figma", "mods/figma-live/frame.svg")))
      .when(Boolean(body?.children?.some(c => c.id === "code")), el => el.child(panelButton("code", "Code", "mods/code-control/code.svg")))
      .when(Boolean(gst), el => el.child(
        h_flex().id("git-sync").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
          .on_click((_e, cx) => this.runSync(cx))
          .child(this.git.syncing
            ? svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().spin(900)
            : svg(gst.upstream ? "mods/branch-picker/sync.svg" : "mods/branch-picker/cloud-upload.svg").size(13).flex_none())
          .child(syncLabel(gst))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-graph/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-graph/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-graph/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
