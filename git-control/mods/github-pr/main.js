// GitHub-style pull request list for the focused terminal's repo, as a side
// panel (the "pr" child of the main-graph layout's panel stack): Open / Closed
// tabs with counts, state icons, labels, review and check status, comments and
// avatars. Click a row to preview the PR; the back arrow returns to the list.
// Uses the `gh` CLI (already logged in) on the space's machine.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
import { spaces, panes, exec, theme, window, checking, notify, appHome, shared } from "herdr";

const FIELDS = [
  "number", "title", "state", "isDraft", "url", "author", "baseRefName", "headRefName",
  "additions", "deletions", "changedFiles", "reviewDecision", "statusCheckRollup",
  "body", "comments", "reviews", "mergeable", "updatedAt", "labels", "files",
].join(",");
const LIST_FIELDS = "number,title,author,headRefName,isDraft,state,createdAt,mergedAt,closedAt,url,labels,reviewDecision,statusCheckRollup,comments";
const COUNTS = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){open:pullRequests(states:OPEN){totalCount} closed:pullRequests(states:[CLOSED,MERGED]){totalCount}}}";
const AVATARS = "mods/github-pr/.avatars";
const GREEN = "#3fb950", PURPLE = "#a371f7", RED = "#f85149", YELLOW = "#d29922";

// Where gh runs: the focused terminal of the shown tab, else the space's folder.
function location() {
  const space = spaces().find((x) => x.active);
  const tab = space?.tabs?.find((t) => t.active)?.id;
  const inTab = panes().filter((p) => p.tab === tab && p.terminal);
  const pane = inTab.find((p) => p.focused) ?? inTab[0];
  // Not in a repo: this space's repo, as the git-control tab strip resolved it.
  const cur = shared("git.current");
  if (!pane?.branch && cur?.cwd && cur.space === space?.id) return { cwd: cur.cwd, branch: cur.branch ?? null, on: cur.on ?? null };
  return { cwd: pane?.cwd ?? space?.folder ?? null, branch: pane?.branch ?? space?.branch ?? null, on: space?.machine ?? null };
}
const keyOf = (l) => `${l.on}|${l.cwd}`;

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!isFinite(s)) return "";
  if (s < 60) return "just now";
  for (const [n, u] of [[31536000, "y"], [2592000, "mo"], [86400, "d"], [3600, "h"], [60, "m"]]) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
  return "";
}

// GitHub's wording: "3 hours ago", "yesterday", "last week", "on Aug 19".
function when(iso) {
  const d = new Date(iso), s = (Date.now() - d.getTime()) / 1000;
  if (!isFinite(s)) return "";
  const plural = (n, u) => `${n} ${u}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return plural(Math.floor(s / 60), "minute");
  if (s < 86400) return plural(Math.floor(s / 3600), "hour");
  if (s < 172800) return "yesterday";
  if (s < 7 * 86400) return plural(Math.floor(s / 86400), "day");
  if (s < 14 * 86400) return "last week";
  if (s < 30 * 86400) return plural(Math.floor(s / (7 * 86400)), "week");
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  return `on ${month} ${d.getDate()}${d.getFullYear() !== new Date().getFullYear() ? `, ${d.getFullYear()}` : ""}`;
}

// A label's text: dark on light colors, light on dark ones.
function ink(hex) {
  const n = parseInt(hex, 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? "#1f2328" : "#ffffff";
}

// CheckRun and StatusContext entries as one shape.
function checkOf(c) {
  if (c.__typename === "StatusContext") {
    const st = (c.state ?? "").toUpperCase();
    return { name: c.context, url: c.targetUrl, result: st === "SUCCESS" ? "pass" : st === "PENDING" || st === "EXPECTED" ? "pending" : "fail" };
  }
  const done = (c.status ?? "").toUpperCase() === "COMPLETED", con = (c.conclusion ?? "").toUpperCase();
  const result = !done ? "pending" : ["SUCCESS", "NEUTRAL"].includes(con) ? "pass" : con === "SKIPPED" ? "skip" : "fail";
  return { name: c.workflowName ? `${c.workflowName} / ${c.name}` : c.name, url: c.detailsUrl, result };
}

export default class GithubPr extends View {
  init(_props, cx) {
    this.key = null;
    this.tab = "open";                       // open | closed
    this.lists = { open: [], closed: [] };
    this.loaded = { open: false, closed: false };
    this.counts = null;                      // { open, closed }
    this.pr = null;                          // the previewed PR
    this.picked = null;                      // its number
    this.error = null;
    this.loading = false;
    this.seq = 0;
    this.avatars = new Set();                // logins whose picture is on disk
    this.asked = new Set();
    if (checking()) return;
    // Checks and reviews change on GitHub's side: re-read every minute while the window shows.
    cx.timer.every(60000, (cx) => { if (window()?.visible !== false && this.where) this.refresh(cx); });
  }

  gh(args) { return exec("gh", args, { cwd: this.where.cwd, on: this.where.on, timeout: 30000 }); }

  refresh(cx) {
    if (checking() || !this.where?.cwd) return;
    const seq = ++this.seq, picked = this.picked, tab = this.tab;
    this.loading = true;
    cx.spawn(async (cx) => {
      let error = null;
      try {
        if (picked) {
          const r = await this.gh(["pr", "view", String(picked), "--json", FIELDS]);
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "gh pr view failed");
          if (seq === this.seq) this.pr = JSON.parse(r.stdout);
        } else {
          const [l, c] = await Promise.all([
            this.gh(["pr", "list", "--state", tab, "--limit", "30", "--json", LIST_FIELDS]),
            this.gh(["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${COUNTS}`, "--jq", ".data.repository"]),
          ]);
          if (l.code !== 0) throw new Error((l.stderr || l.stdout).trim() || "gh pr list failed");
          if (seq === this.seq) {
            this.lists[tab] = JSON.parse(l.stdout);
            this.loaded[tab] = true;
            if (c.code === 0) { const j = JSON.parse(c.stdout); this.counts = { open: j.open.totalCount, closed: j.closed.totalCount }; }
            this.fetchAvatars(cx, this.lists[tab].map((p) => p.author?.login));
          }
        }
      } catch (e) { error = String(e?.message ?? e); }
      if (seq !== this.seq) return;
      this.error = error; this.loading = false;
      cx.notify();
    });
  }

  // Avatars are cached under the mod's hidden folder (hidden files don't reload the mod).
  fetchAvatars(cx, logins) {
    const todo = [...new Set(logins)].filter((l) => l && /^[A-Za-z0-9-]+$/.test(l) && !this.asked.has(l));
    if (!todo.length) return;
    todo.forEach((l) => this.asked.add(l));
    const dir = `${appHome()}/${AVATARS}`;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", dir]);
      await Promise.all(todo.map(async (login) => {
        const file = `${dir}/${login}.png`;
        let ok = (await exec("test", ["-s", file])).code === 0;
        if (!ok) ok = (await exec("curl", ["-sfL", "--max-time", "15", "-o", file, `https://github.com/${login}.png?size=64`])).code === 0;
        if (ok) this.avatars.add(login);
      }));
      cx.notify();
    });
  }

  setTab(tab, cx) {
    if (this.tab === tab) return;
    this.tab = tab; this.error = null;
    this.refresh(cx); cx.notify();
  }

  pick(n, cx) { this.picked = n; this.pr = null; this.error = null; this.refresh(cx); cx.notify(); }
  back(cx) { this.picked = null; this.pr = null; this.error = null; this.refresh(cx); cx.notify(); }

  createPr(cx) {
    cx.spawn(async () => {
      const r = await this.gh(["pr", "create", "--web"]);
      if (r.code !== 0) notify({ title: "Couldn't open New pull request", body: (r.stderr || r.stdout).trim(), level: "error" });
    });
  }

  iconButton(id, icon, action) {
    const t = theme();
    return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(action)
      .child(svg(icon).size(14));
  }

  badge(text, color) {
    return div().px(7).py(1).rounded(10).text_size(11).font_semibold().bg(color + "26").text_color(color).child(text);
  }

  label(l) {
    return div().flex_none().px(7).rounded(10).text_size(11).font_semibold().bg(`#${l.color}`).text_color(ink(l.color)).child(l.name);
  }

  avatar(login, size) {
    const t = theme();
    if (this.avatars.has(login)) return image(`${AVATARS}/${login}.png`).size(size).flex_none().rounded(size / 2);
    return div().size(size).flex_none().rounded(size / 2).bg(t.raised).flex().items_center().justify_center()
      .text_size(size * 0.5).text_color(t.muted).child((login ?? "?").slice(0, 1).toUpperCase());
  }

  section(title, count) {
    const t = theme();
    return h_flex().pt(12).pb(4).gap(6).items_center().text_size(11).font_semibold().text_color(t.muted)
      .child(title.toUpperCase()).when(count !== undefined, (e) => e.child(div().text_color(t.dim).child(String(count))));
  }

  stateIcon(pr) {
    const t = theme();
    if (pr.state === "MERGED") return svg("mods/github-pr/merged.svg").size(16).text_color(PURPLE);
    if (pr.state === "CLOSED") return svg("mods/github-pr/closed.svg").size(16).text_color(RED);
    if (pr.isDraft) return svg("mods/github-pr/pr-draft.svg").size(16).text_color(t.muted);
    return svg("mods/github-pr/pr.svg").size(16).text_color(GREEN);
  }

  stateBadge(pr) {
    const t = theme();
    if (pr.state === "MERGED") return this.badge("Merged", PURPLE);
    if (pr.state === "CLOSED") return this.badge("Closed", RED);
    if (pr.isDraft) return this.badge("Draft", t.muted);
    return this.badge("Open", GREEN);
  }

  reviewBadge(pr) {
    const t = theme();
    switch (pr.reviewDecision) {
      case "APPROVED": return this.badge("Approved", GREEN);
      case "CHANGES_REQUESTED": return this.badge("Changes requested", RED);
      case "REVIEW_REQUIRED": return this.badge("Review required", t.blocked);
      default: return null;
    }
  }

  renderPr(pr) {
    const t = theme();
    const checks = (pr.statusCheckRollup ?? []).map(checkOf);
    const pass = checks.filter((c) => c.result === "pass").length, fail = checks.filter((c) => c.result === "fail").length;
    const pending = checks.filter((c) => c.result === "pending").length;
    const reviews = [];
    for (const r of pr.reviews ?? []) if (r.state !== "COMMENTED" || !reviews.some((x) => x.author?.login === r.author?.login)) reviews.push(r);
    const latest = new Map();
    for (const r of reviews) latest.set(r.author?.login, r);
    const review = this.reviewBadge(pr);
    const glyph = { pass: ["✓", t.ansi2], fail: ["✕", t.ansi1], pending: ["●", t.blocked], skip: ["–", t.dim] };
    const files = pr.files ?? [];
    return v_flex().gap(2)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(pr.title))
      .child(h_flex().pt(6).gap(6).items_center().flex_wrap()
        .child(this.stateBadge(pr))
        .child(div().text_color(t.dim).child(`#${pr.number}`))
        .child(div().text_color(t.muted).child(`by ${pr.author?.login ?? "?"}`))
        .child(div().text_color(t.dim).child(`· ${ago(pr.updatedAt)}`)))
      .child(h_flex().pt(6).gap(6).items_center().text_size(12).min_w(0)
        .child(div().px(6).rounded(4).bg(t.raised).text_color(t.muted).max_w(140).truncate().child(pr.baseRefName))
        .child(div().text_color(t.dim).child("←"))
        .child(div().px(6).rounded(4).bg(t.raised).text_color(t.muted).min_w(0).truncate().child(pr.headRefName)))
      .child(h_flex().pt(6).gap(8).items_center().text_size(12).flex_wrap()
        .child(div().text_color(t.ansi2).child(`+${pr.additions}`))
        .child(div().text_color(t.ansi1).child(`−${pr.deletions}`))
        .child(div().text_color(t.dim).child(`${pr.changedFiles} files · ${(pr.comments ?? []).length} comments`))
        .when(pr.mergeable === "CONFLICTING", (e) => e.child(this.badge("Conflicts", t.ansi1)))
        .when(Boolean(review), (e) => e.child(review)))
      .when((pr.labels ?? []).length > 0, (e) => e.child(h_flex().pt(6).gap(4).flex_wrap().children(
        pr.labels.map((l) => this.badge(l.name, `#${l.color}`)))))
      .when(checks.length > 0, (e) => e
        .child(this.section("Checks", `${pass}/${checks.length}${fail ? ` · ${fail} failing` : ""}${pending ? ` · ${pending} running` : ""}`))
        .children(checks.map((c, i) => h_flex().id(`check-${i}`).h(24).px(6).gap(8).items_center().rounded(6).text_size(12)
          .when(Boolean(c.url), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => cx.open_url(c.url)))
          .child(div().w(12).text_color(glyph[c.result][1]).child(glyph[c.result][0]))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.name)))))
      .when(latest.size > 0, (e) => e
        .child(this.section("Reviews", latest.size))
        .children([...latest.values()].map((r, i) => {
          const [label, color] = r.state === "APPROVED" ? ["approved", t.ansi2] : r.state === "CHANGES_REQUESTED" ? ["requested changes", t.ansi1] : ["commented", t.muted];
          return h_flex().id(`review-${i}`).h(22).px(6).gap(6).items_center().text_size(12)
            .child(div().text_color(t.foreground).child(r.author?.login ?? "?")).child(div().text_color(color).child(label));
        })))
      .child(this.section("Description"))
      .child(pr.body?.trim()
        ? div().text_size(12.5).text_color(t.foreground).child(TextView.markdown(`pr-body-${pr.number}`, pr.body).selectable(true))
        : div().text_size(12).text_color(t.dim).child("No description."))
      .when(files.length > 0, (e) => e
        .child(this.section("Files", files.length < pr.changedFiles ? `${files.length} of ${pr.changedFiles}` : files.length))
        .children(files.slice(0, 200).map((f, i) => {
          const parts = f.path.split("/"), name = parts.pop();
          return h_flex().id(`file-${i}`).h(22).px(6).gap(6).items_center().text_size(12).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => cx.open_url(`${pr.url}/files`))
            .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().flex_none().max_w(220).truncate().text_color(t.foreground).child(name)))
            .child(div().text_size(11).text_color(t.ansi2).child(`+${f.additions}`))
            .child(div().text_size(11).text_color(t.ansi1).child(`−${f.deletions}`));
        })));
  }

  row(p) {
    const t = theme(), login = p.author?.login ?? "ghost";
    const mine = this.where?.branch && p.headRefName === this.where.branch && p.state === "OPEN";
    const checks = (p.statusCheckRollup ?? []).map(checkOf).filter((c) => c.result !== "skip");
    const pass = checks.filter((c) => c.result === "pass").length;
    const fail = checks.some((c) => c.result === "fail"), pending = checks.some((c) => c.result === "pending");
    const review = { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", REVIEW_REQUIRED: "Review required" }[p.reviewDecision];
    const action = p.state === "MERGED" ? `${login} merged ${when(p.mergedAt)}`
      : p.state === "CLOSED" ? `${login} closed ${when(p.closedAt)}`
      : `${login} opened ${when(p.createdAt)}`;
    const comments = (p.comments ?? []).length;
    const sep = () => div().text_color(t.dim).child("·");
    return h_flex().id(`pr-${p.number}`).w_full().px(12).py(8).gap(10).items_start().border_b(1).border_color(t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(p.number, cx))
      .child(div().pt(2).flex_none().child(this.stateIcon(p)))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().flex_wrap().gap_x(6).gap_y(3).items_center()
          .child(div().min_w(0).text_size(13.5).font_semibold().text_color(t.foreground).child(p.title))
          .children((p.labels ?? []).map((l) => this.label(l))))
        .child(h_flex().flex_wrap().gap_x(5).items_center().text_size(11.5).text_color(t.muted)
          .child(div().child(`#${p.number}`)).child(sep()).child(div().child(action))
          .when(Boolean(review) && p.state === "OPEN", (e) => e.child(sep()).child(div().text_color(p.reviewDecision === "CHANGES_REQUESTED" ? RED : t.muted).child(review)))
          .when(checks.length > 0, (e) => e.child(sep()).child(h_flex().gap(3).items_center()
            .text_color(fail ? RED : pending ? YELLOW : GREEN)
            .child(fail ? div().child("✕") : pending ? div().child("●") : svg("mods/github-pr/check.svg").size(12))
            .child(div().text_color(t.muted).underline().child(`${pass}/${checks.length}`))))
          .when(Boolean(mine), (e) => e.child(div().ml(2).px(6).rounded(10).border_1().border_color(t.accent).text_color(t.accent).text_size(10.5).child("your branch")))))
      .child(h_flex().flex_none().gap(10).items_center().pt(1)
        .when(comments > 0, (e) => e.child(h_flex().gap(3).items_center().text_size(11.5).text_color(t.muted)
          .child(svg("mods/github-pr/comment.svg").size(13)).child(div().child(String(comments)))))
        .child(this.avatar(login, 20)));
  }

  renderList() {
    const t = theme(), list = this.lists[this.tab];
    const tabButton = (id, label, count) => {
      const on = this.tab === id;
      return h_flex().id(`tab-${id}`).h(28).px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .text_size(12.5).when(on, (e) => e.font_semibold()).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.setTab(id, cx))
        .child(div().child(label))
        .when(count !== undefined, (e) => e.child(div().px(6).rounded(10).bg(t.raised).text_size(11).text_color(t.muted).child(String(count))));
    };
    const hasMine = this.where?.branch && this.lists.open.some((p) => p.headRefName === this.where.branch);
    return v_flex().size_full().min_h(0)
      .child(h_flex().h(40).flex_none().px(8).gap(2).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(tabButton("open", "Open", this.counts?.open))
        .child(tabButton("closed", "Closed", this.counts?.closed)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("pr-list").absolute().inset_0().overflow_y_scroll()
          .when(this.tab === "open" && this.loaded.open && !hasMine && Boolean(this.where?.branch), (e) => e.child(
            h_flex().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
              .child(div().flex_1().min_w(0).truncate().child(`No pull request for ${this.where.branch}`))
              .child(div().id("create-inline").px(8).py(2).rounded(6).border_1().border_color(t.border).text_color(t.foreground).cursor_pointer()
                .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.createPr(cx)).child("Create"))))
          .children(list.map((p) => this.row(p)))
          .when(!list.length, (e) => e.child(div().p(16).text_size(12).text_color(t.dim)
            .child(this.loaded[this.tab] ? `No ${this.tab} pull requests` : "Loading pull requests…"))))
        .child(Scrollbar.vertical("pr-list").absolute().inset_0()));
  }

  render(cx) {
    const where = location(), key = keyOf(where);
    if (key !== this.key) {
      this.key = key; this.where = where; this.picked = null; this.pr = null; this.error = null;
      this.lists = { open: [], closed: [] }; this.loaded = { open: false, closed: false }; this.counts = null;
      this.refresh(cx);
    } else this.where = where;
    const t = theme(), pr = this.pr;
    const status = (text, color) => div().p(16).text_size(12).text_color(color).child(text);
    const notRepo = /not a git repository|no git remotes|none of the git remotes|could not determine/i.test(this.error ?? "");
    const content = notRepo ? status(`Not a GitHub repository: ${where.cwd}`, t.dim)
      : this.error
      ? div().p(14).text_size(12).text_color(RED).child(TextView.markdown("pr-error", "```\n" + this.error + "\n```").selectable(true))
      : !where.cwd ? status("No folder", t.dim)
      : this.picked
        ? (pr
          ? div().flex_1().min_h(0).relative()
            .child(v_flex().id("pr-scroll").absolute().inset_0().overflow_y_scroll().px(14).py(12).child(this.renderPr(pr)))
            .child(Scrollbar.vertical("pr-scroll").absolute().inset_0())
          : status("Loading pull request…", t.dim))
        : this.renderList();
    return v_flex().id("github-pr").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(44).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.picked), (e) => e.child(this.iconButton("pr-back", "mods/workspace-chrome/chevron-left.svg", (_e, cx) => this.back(cx))))
        .child(div().text_size(14).font_semibold().child(this.picked ? `Pull request #${this.picked}` : "Pull requests"))
        .child(div().flex_1())
        .when(this.loading, (e) => e.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.dim).spin(900)))
        .child(this.iconButton("pr-refresh", "mods/github-pr/refresh.svg", (_e, cx) => { this.refresh(cx); cx.notify(); }))
        .when(Boolean(pr?.url) && Boolean(this.picked), (e) => e.child(this.iconButton("pr-open", "mods/github-pr/external.svg", (_e, cx) => cx.open_url(pr.url))))
        .when(!this.picked, (e) => e.child(div().id("pr-new").h(26).px(10).flex().items_center().rounded(6).bg("#238636").text_color("#ffffff")
          .text_size(12).font_semibold().cursor_pointer().hover((s) => s.bg("#2ea043")).on_click((_e, cx) => this.createPr(cx)).child("New pull request"))))
      .child(content);
  }
}
