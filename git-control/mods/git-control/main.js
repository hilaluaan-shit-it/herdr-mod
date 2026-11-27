// Tab strip for the "Git control" panel: switches the git-stack between the
// commit graph, pull requests and branches, and shows the current branch.
//
// It also decides which repo Git control works on, per space, and publishes it
// as shared "git.current" ({space, cwd, branch, on, live}) for the Graph, Pull
// requests, Branches and sync button to use when the focused terminal isn't in
// a repo. In order: the focused terminal's repo, another terminal of this space
// that is in a repo, the repo this space last had (shared "git.repos", by space
// id). A space never borrows another space's repo.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, layout, run, spaces, panes, shared, setShared, exec, checking, window } from "herdr";

const TABS = [
  { id: "graph", label: "Graph", icon: "mods/git-graph/icons/graph.svg" },
  { id: "pr", label: "Pull requests", icon: "mods/github-pr/pr.svg" },
  { id: "branches", label: "Branches", icon: "mods/branch-picker/branch.svg" },
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const repoName = (cwd) => cwd.replace(/[/\\]+$/, "").split(/[/\\]/).pop();

// This space's repo: { space, cwd, branch, on, live, focused } or { space, cwd: null }.
function resolve() {
  const space = spaces().find((x) => x.active);
  if (!space) return null;
  const on = space.machine ?? null, tabIds = new Set((space.tabs ?? []).map((t) => t.id));
  const tab = space.tabs?.find((t) => t.active)?.id;
  const inSpace = panes().filter((p) => tabIds.has(p.tab) && p.terminal);
  const inTab = inSpace.filter((p) => p.tab === tab);
  const pane = inTab.find((p) => p.focused) ?? inTab[0];
  if (pane?.branch && pane.cwd) return { space: space.id, cwd: pane.cwd, branch: pane.branch, on, live: true, focused: true };
  const other = inTab.find((p) => p.branch && p.cwd) ?? inSpace.find((p) => p.branch && p.cwd);
  if (other) return { space: space.id, cwd: other.cwd, branch: other.branch, on, live: true, focused: false };
  const kept = shared("git.repos")?.[space.id];
  if (kept?.cwd) return { space: space.id, cwd: kept.cwd, branch: kept.branch ?? null, on: kept.on ?? null, live: false, focused: false };
  return { space: space.id, cwd: null };
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export default class GitControl extends View {
  init(_props, cx) {
    if (checking()) return;
    if (shared("git.repo") !== undefined && shared("git.repo") !== null) setShared("git.repo", null); // the old, global one
    // A remembered repo has no terminal reporting its branch: re-read it now and
    // then (a checkout from the Branches tab), and forget it if it's gone.
    cx.timer.every(4000, (cx) => {
      const cur = shared("git.current");
      if (!cur?.cwd || cur.live || window()?.visible === false) return;
      cx.spawn(async () => {
        const r = await exec("git", ["branch", "--show-current"], { cwd: cur.cwd, on: cur.on ?? null }).catch(() => null);
        if (!r) return;
        const repos = { ...(shared("git.repos") ?? {}) };
        if (repos[cur.space]?.cwd !== cur.cwd) return;
        if (r.code !== 0) delete repos[cur.space];
        else {
          const branch = r.stdout.trim() || null;
          if (branch === repos[cur.space].branch) return;
          repos[cur.space] = { ...repos[cur.space], branch };
        }
        setShared("git.repos", repos);
      });
    });
  }

  render() {
    const t = theme(), stack = find(layout(), "git-stack");
    const cur = resolve();
    if (!checking() && cur) {
      // Remember a live repo for this space, and publish what every panel should use.
      if (cur.live) {
        const repos = shared("git.repos") ?? {}, keep = { cwd: cur.cwd, branch: cur.branch, on: cur.on };
        if (!same(repos[cur.space], keep)) setShared("git.repos", { ...repos, [cur.space]: keep });
      }
      if (!same(shared("git.current"), cur)) setShared("git.current", cur);
    }
    const label = !cur?.cwd ? "No repo in this space"
      : cur.focused ? cur.branch
      : `${repoName(cur.cwd)}: ${cur.branch ?? "?"}`;
    const active = stack?.active ?? "graph";
    return h_flex().size_full().p(3).gap(2).items_center().rounded(10).bg(t.background).border_1().border_color(t.border)
      .children(TABS.filter((x) => stack?.children?.some((c) => c.id === x.id)).map((x) => {
        const on = x.id === active;
        return h_flex().id(`git-tab-${x.id}`).flex_1().min_w(0).h_full().gap(6).items_center().justify_center().rounded(7)
          .text_size(12).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
          .when(on, (e) => e.font_semibold())
          .hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground)).cursor_pointer()
          .on_click(() => run("layout.select", { stack: "git-stack", child: x.id }))
          .child(svg(x.icon).size(13).flex_none())
          .child(div().min_w(0).truncate().child(x.id === "branches" ? label : x.label));
      }));
  }
}
