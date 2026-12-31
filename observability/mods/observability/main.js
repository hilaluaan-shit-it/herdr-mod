// Observability: a stack of live cards about your Claude Code agents, for the sidebar.
// One card is open, its neighbours peek above and below; click one (or scroll) to turn
// the stack. collect.mjs reads the numbers from Claude Code's own logs every 15 s.

import { View, div, svg, PathBuilder, Background } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, focused, run, theme, settings, window as win, exec, hc, appHome, checking, nextCommand } from "herdr";

const EVERY = 15000, MIN = 60e3, SLOT = 10 * MIN;
const PEEK = 36, GAP = 6, PAD = 8;
const icon = (name) => svg(`mods/observability/${name}.svg`);

const money = (n) => n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
const count = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n));
const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;
const span = (ms) => { const m = Math.max(0, Math.round(ms / MIN)); return m < 1 ? "<1 min" : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d`; };
const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayName = (s) => `${MONTHS[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(8))}`;
const sum = (list) => list.reduce((a, b) => a + b, 0);
const P = (n) => `${n}%`;

// Rectangles as one path, in percent of the box: many marks, one paint.
const built = new Map();
function rects(list, color, key) {
  if (key && built.has(key)) return globalThis.window.paint_path(built.get(key), color).absolute().top(0).left(0).size_full();
  let p = PathBuilder.fill();
  for (const [x, y, w, h] of list) p = p.add_polygon([[P(x), P(y)], [P(x + w), P(y)], [P(x + w), P(y + h)], [P(x), P(y + h)]], true);
  const path = p.build();
  if (key) { if (built.size > 64) built.clear(); built.set(key, path); }
  return globalThis.window.paint_path(path, color).absolute().top(0).left(0).size_full();
}

function popover(t, p) {
  return v_flex().absolute().top(0).w(150).p(9).gap(4).rounded(8).bg(t.popover).border(1).border_color(t.border).shadow_md().text_size(11)
    .when(p.x < 0.5, (e) => e.right(0)).when(p.x >= 0.5, (e) => e.left(0))
    .when(Boolean(p.head), (e) => e.child(h_flex().justify_between().gap(8).text_color(t.foreground).font_semibold()
      .child(div().min_w(0).truncate().child(p.head[0])).child(div().flex_none().child(p.head[1]))))
    .children(p.rows.map(([color, name, value, key]) => h_flex().gap(6).items_center().text_color(key && key === p.key ? t.foreground : t.muted)
      .child(div().size(7).flex_none().rounded(2).bg(color)).child(div().flex_1().min_w(0).truncate().child(name)).child(value)));
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// The chart of one card, as its own view: hovering or clicking in it redraws it alone,
// not the stack around it. What it draws comes from the host's cached cards.
class Body extends View {
  init(props, _cx) { this.host = props.host; this.id = props.id; this.tip = null; this.kid = null; this.from = null; }
  update(props) { this.host = props.host; this.id = props.id; if (props.closed) this.tip = null; }

  hot(id, key, tip) {
    return (el) => el.id(`${id}-${key}`).on_hover((on, cx) => {
      if (on) { if (this.tip?.key === key) return; this.tip = { key, ...tip }; }
      else if (this.tip?.key === key) this.tip = null;
      else return;
      cx.notify();
    });
  }
  lit(key) { return !this.tip || this.tip.key === key; }

  render() {
    const t = theme(), size = this.host.bodySize(), c = size && this.host.cards(t).find((x) => x.id === this.id);
    if (!c) return div();
    return div().relative().size_full().child(c.body(this, size.h, size.w)).when(Boolean(this.tip), (e) => e.child(popover(t, this.tip)));
  }
}

export default class Observability extends View {
  init(_props, cx) {
    this.data = null; this.error = null; this.busy = false;
    this.pids = {}; this.lastAgent = null;
    this.active = localStorage.getItem("card") ?? "spend"; this.size = null; this.wheel = { at: 0, sum: 0, used: false };
    this.bodies = Object.fromEntries(["spend", "health", "context", "kids", "limits", "errors", "activity"].map((id) => [id, cx.new(Body, { host: this, id })]));
    if (checking()) return;
    this.refresh(cx);
    // Bindable in keys.json: "observability.next" and "observability.prev".
    cx.spawn(async (cx) => {
      for (;;) { const c = await nextCommand(); if (this.data && (c === "next" || c === "prev")) this.turn(c === "next" ? 1 : -1, this.cards(theme()), cx); }
    });
    cx.timer.every(EVERY, (cx) => { if (win()?.visible !== false) this.refresh(cx); });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", [`${appHome()}/mods/observability/collect.mjs`], { timeout: 180000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `collector exited with ${r.code}`);
        // Nothing new in the logs: redraw only once a minute, for the times shown.
        const news = r.stdout.replace(/^\{"at":\d+,/, "");
        if (this.data && news === this.raw && Date.now() - this.data.at < MIN) { this.busy = false; return; }
        const data = JSON.parse(r.stdout);
        this.raw = news;
        // Which session runs in which terminal: the agent's process id.
        for (const a of agents()) {
          if (a.address.includes("/") || (a.app !== "claude-code" && a.program?.key !== "claude")) continue;
          if (data.sessions[this.pids[a.address]]) continue;
          const g = await hc(["get", a.address, "--json"]).catch(() => null);
          if (g?.code === 0) this.pids[a.address] = JSON.parse(g.stdout).foreground?.pid ?? null;
        }
        this.data = data; this.error = null;
      } catch (e) { this.error = String(e?.message ?? e); }
      this.busy = false;
      this.sync();
      cx.notify();
    });
  }

  // The session in the focused terminal, else the last one that was, else the most recent.
  session() {
    const all = this.data?.sessions ?? {}, at = focused()?.terminal;
    if (at && all[this.pids[at]]) this.lastAgent = at;
    return all[this.pids[this.lastAgent]] ?? Object.values(all).sort((a, b) => (b.last ?? 0) - (a.last ?? 0))[0] ?? null;
  }

  // ---- cards: { id, icon, color, title, value, body(h), left: [[icon, text]], right }

  // Built once per data update (or theme, session, zoom, working count), not per redraw.
  cards(t) {
    const d = this.data, s = this.session(), busy = agents().filter((a) => a.status === "working").length;
    const key = [d, s, busy, settings().zoom, t.surface, t.foreground, t.ansi4];
    if (!this.built || !same(this.built.key, key)) {
      this.built = { key, list: [this.spend(t, d), this.health(t, d), this.context(t, d, s), this.kids(t, d, s), this.limits(t, d), this.errors(t, d), this.activity(t, d, busy)].filter(Boolean) };
    }
    return this.built.list;
  }

  bodySize() {
    if (!this.size) return null;
    const { w, h } = this.size;
    return { w: w - 2 * PAD - 26, h: Math.max(120, h - 2 * (PEEK + GAP) - 2 * PAD) - 78 };
  }

  // Tells the open chart that its data or size changed; it doesn't follow the stack's redraws.
  sync(extra) { this.bodies?.[this.active]?.set_props({ host: this, id: this.active, ...extra }); }

  spend(t, d) {
    const colors = { Opus: t.ansi4, Sonnet: t.ansi5, Fable: t.ansi3, Haiku: t.ansi2, Other: t.ansi6 };
    const total = sum(d.spend.map((x) => sum(Object.values(x.models)))), top = Math.max(0.01, ...d.spend.map((x) => sum(Object.values(x.models))));
    return {
      id: "spend", icon: "spend", color: t.ansi4, title: "Model spend", value: `~${money(total)}`,
      left: [["tokens", `${count(sum(d.spend.map((x) => x.tokens)))} tokens`]], right: "Last 14 days, API prices",
      body: (v, h) => h_flex().size_full().items_end().gap(3).children(d.spend.map((day, i) => {
        const parts = Object.keys(colors).filter((k) => (day.models[k] ?? 0) > 0), cost = sum(Object.values(day.models));
        const tip = { x: i / 13, head: [dayName(day.day), money(cost)], rows: parts.map((k) => [colors[k], k, money(day.models[k])]) };
        return v.hot("spend", day.day, tip)(v_flex()).flex_1().h_full().justify_end().gap(2).opacity(v.lit(day.day) ? 1 : 0.35)
          .when(!parts.length, (e) => e.child(div().w_full().h(2).rounded(1).bg(t.border)))
          .children(parts.slice().reverse().map((k) => div().w_full().flex_none().rounded(2).bg(colors[k])
            .h(Math.max(2, (day.models[k] / top) * (h - 2 * parts.length)))));
      })),
    };
  }

  health(t, d) {
    const n = sum(Object.values(d.slots).map((x) => x[0])), bad = sum(Object.values(d.slots).map((x) => x[1]));
    const end = Math.floor(d.at / (3 * SLOT)), COLS = 36;
    const rows = Object.values(d.sessions).map((s) => {
      const cols = Array.from({ length: COLS }, () => [0, 0]);
      for (const [k, [a, b]] of Object.entries(s.slots)) { const c = cols[Math.floor(Number(k) / 3) - end + COLS - 1]; if (c) { c[0] += a; c[1] += b; } }
      return { s, cols, n: sum(cols.map((c) => c[0])), bad: sum(cols.map((c) => c[1])) };
    }).filter((r) => r.n).sort((a, b) => b.n - a.n).slice(0, 4);
    const w = 100 / COLS;
    return {
      id: "health", icon: "health", color: t.ansi2, title: "Agent health", value: n ? pct(1 - bad / n, 1) : "–",
      left: [["runs", `${n.toLocaleString("en-US")} tool calls`]], right: "Last 18 h",
      body: (v) => !rows.length ? this.empty(t, "No tool calls in open sessions") : v_flex().size_full().gap(6).children(rows.map((r) => {
        const tip = { x: 0, head: [r.s.name, pct(1 - r.bad / r.n, 1)], rows: [[t.ansi2, "Succeeded", String(r.n - r.bad)], [t.ansi1, "Failed", String(r.bad)]] };
        return v.hot("health", r.s.id, tip)(h_flex()).flex_1().min_h(0).gap(8).items_center().opacity(v.lit(r.s.id) ? 1 : 0.4)
          .child(div().w(74).flex_none().truncate().text_size(11).text_color(t.muted).child(r.s.name))
          .child(div().relative().flex_1().h_full().max_h(24)
            .child(rects(r.cols.map((c, i) => c[0] ? null : [i * w, 0, w * 0.7, 100]).filter(Boolean), t.hover, `idle ${r.s.id} ${d.at}`))
            .child(rects(r.cols.map((c, i) => c[0] ? [i * w, 0, w * 0.7, 100] : null).filter(Boolean), t.dim, `busy ${r.s.id} ${d.at}`))
            .child(rects(r.cols.map((c, i) => { const q = c[1] ? Math.max(20, Math.min(100, (c[1] / c[0]) * 100)) : 0; return q ? [i * w, 100 - q, w * 0.7, q] : null; }).filter(Boolean), t.ansi1, `bad ${r.s.id} ${d.at}`)))
          .child(div().w(42).flex_none().text_size(11).text_color(t.muted).text_right().child(pct(1 - r.bad / r.n, 1)));
      })),
    };
  }

  // One row per open session, like Agent health: the strip is its context window, filled
  // from the left by system, tool results and chat. The focused agent is always listed.
  context(t, d, s) {
    const COLS = 36, w = 100 / COLS, c = s?.context, share = (x) => x.context.used / x.context.limit;
    const all = Object.values(d.sessions).filter((x) => x.context.used > 0).sort((a, b) => share(b) - share(a));
    const rows = all.slice(0, 4);
    if (s && all.includes(s) && !rows.includes(s)) rows[rows.length - 1] = s;
    return {
      id: "context", icon: "context", color: t.ansi5, title: "Context window", value: c ? pct(share(s)) : "\u2013",
      left: c ? [["tokens", `${count(c.used)} of ${count(c.limit)}`]] : [], right: s?.name ?? "",
      body: (v) => !rows.length ? this.empty(t, "No Claude Code session open") : v_flex().size_full().gap(6).children(rows.map((r) => {
        const x = r.context, parts = [["System", x.system, t.ansi5], ["Tool results", x.tools, t.ansi4], ["Chat", x.chat, t.ansi3]];
        // Bars end where the running total does, so the filled length matches the percentage.
        let total = 0, from = 0;
        const strips = parts.map(([name, n, color]) => { total += n; const to = Math.min(COLS, Math.max(from, Math.round((total / x.limit) * COLS))), o = { name, color, from, to }; from = to; return o; });
        strips.push({ name: "Free", color: t.hover, from, to: COLS });
        const tip = { x: 0, head: [r.name, pct(share(r), 1)], rows: [...parts, ["Free", x.limit - x.used, t.dim]].map(([name, n, color]) => [color, name, pct(n / x.limit, 1)]) };
        return v.hot("context", r.id, tip)(h_flex()).flex_1().min_h(0).gap(8).items_center().opacity(v.lit(r.id) ? 1 : 0.4)
          .child(div().w(74).flex_none().truncate().text_size(11).text_color(r === s ? t.foreground : t.muted).child(r.name))
          .child(div().relative().flex_1().h_full().max_h(24)
            .children(strips.filter((q) => q.to > q.from).map((q) => rects(Array.from({ length: q.to - q.from }, (_, k) => [(q.from + k) * w, 0, w * 0.7, 100]), q.color, `context ${q.from} ${q.to}`))))
          .child(div().w(42).flex_none().text_size(11).text_color(r === s ? t.foreground : t.muted).text_right().child(pct(share(r))));
      })),
    };
  }

  // Subagents: a list you can open. A row's bar is its time against the longest one; clicking one
  // shows its time, calls, tokens, cost and tools. Chips switch between sessions.
  kids(t, d, s) {
    const all = Object.entries(d.sessions).filter(([, x]) => x.kidCount).map(([pid, x]) => ({ pid, ...x })).sort((a, b) => b.kids.at(-1).end - a.kids.at(-1).end);
    const state = (k) => k.done ? "done" : d.at - k.end > 10 * MIN ? "stopped" : "running";
    const hue = { done: t.ansi2, running: t.working, stopped: t.dim }, rank = { running: 0, stopped: 1, done: 1 };
    const runs = sum(all.map((x) => x.kids.filter((k) => state(k) === "running").length)), total = sum(all.map((x) => x.kidCount));
    const cost = sum(all.flatMap((x) => x.kids.map((k) => k.cost)));
    const took = (k) => span((state(k) === "running" ? d.at : k.end) - k.start);
    return {
      id: "kids", icon: "agents", color: t.ansi5, title: "Subagents", value: runs ? `${runs} running` : String(total),
      left: total ? [["agents", `${total} in ${all.length} ${all.length === 1 ? "session" : "sessions"}`]] : [], right: total ? `~${money(cost)}` : "",
      body: (v, h, w) => {
        if (!all.length) return this.empty(t, "No subagents in open sessions");
        const from = all.find((x) => x.id === v.from) ?? all.find((x) => x.id === s?.id) ?? all[0];
        const kids = from.kids.slice().sort((a, b) => rank[state(a)] - rank[state(b)] || b.start - a.start);
        const at = kids.findIndex((k) => k.id === v.kid);
        if (at >= 0) return this.kidDetail(t, v, kids, at, state(kids[at]), hue, took(kids[at]), w);
        const len = (k) => (state(k) === "running" ? d.at : k.end) - k.start, longest = Math.max(1, ...kids.map(len)), BAR = 56;
        const pane = Object.keys(this.pids).find((a) => String(this.pids[a]) === from.pid);
        const chip = (id, on, child) => h_flex().id(id).h(20).px(7).gap(4).flex_none().items_center().rounded(6).text_size(11).cursor_pointer()
          .bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.dim).hover((x) => x.bg(t.hover).text_color(t.foreground)).child(child);
        return v_flex().size_full().gap(4)
          .child(h_flex().h(20).flex_none().gap(4).items_center().overflow_hidden()
            .children(all.slice(0, 3).map((x) => chip(`from-${x.id}`, x.id === from.id, div().max_w(84).truncate().child(x.name))
              .on_click((_e, cx) => { v.from = x.id; v.kid = null; cx.notify(); }).child(div().text_color(t.dim).child(String(x.kidCount)))))
            .child(div().flex_1())
            .when(Boolean(pane), (e) => e.child(chip("go-session", false, "Open").tooltip(`Go to ${from.name}`).on_click(() => run("pane.focus", { terminal: pane })))))
          .child(v_flex().id(`kids-${from.id}`).flex_1().min_h(0).overflow_y_scroll()
            // A long list scrolls itself; a short one lets the wheel turn the stack.
            .when(kids.length * 26 > h - 24, (e) => e.on_scroll_wheel((_e, cx) => cx.stop_propagation()))
            .children(kids.map((k) => {
              const st = state(k);
              return h_flex().id(`kid-${k.id}`).h(26).flex_none().px(5).gap(7).items_center().rounded(6).cursor_pointer().hover((r) => r.bg(t.hover))
                .on_click((_e, cx) => { v.kid = k.id; cx.notify(); })
                .child(div().size(6).flex_none().rounded(3).bg(hue[st]))
                .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(st === "running" ? t.foreground : t.muted).child(k.title))
                .child(div().relative().w(BAR).h(4).flex_none().rounded(2).bg(t.hover).child(div().w(Math.max(3, (len(k) / longest) * BAR)).h(4).rounded(2).bg(hue[st])))
                .child(div().w(42).flex_none().text_right().text_size(11).text_color(t.dim).child(took(k)));
            })));
      },
    };
  }

  kidDetail(t, v, kids, at, st, hue, time, w) {
    const k = kids[at], colors = [t.ansi4, t.ansi5, t.ansi3, t.ansi2, t.ansi6];
    const go = (id, text, tip, to) => h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(6).text_size(14).text_color(t.muted).cursor_pointer().tooltip(tip)
      .hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { v.kid = to; v.tip = null; cx.notify(); }).child(text);
    const fact = (name, value, color) => v_flex().flex_1().min_w(0).child(div().text_size(12).text_color(color ?? t.foreground).truncate().child(value)).child(div().text_size(10).text_color(t.dim).truncate().child(name));
    const known = sum(k.tools.map((x) => x[1])), parts = [...k.tools, ...(k.calls > known ? [["other tools", k.calls - known]] : [])];
    const doing = st === "running" ? (k.now ? `Running ${k.now}` : "Thinking") : st === "done" ? "Done" : "Stopped";
    return v_flex().size_full().justify_between()
      .child(h_flex().flex_none().gap(4).items_center()
        .child(go("kid-back", "\u2039", "All subagents", null))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(k.title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${at + 1}/${kids.length}`))
        .child(go("kid-prev", "\u2191", "Previous", kids[(at - 1 + kids.length) % kids.length].id))
        .child(go("kid-next", "\u2193", "Next", kids[(at + 1) % kids.length].id)))
      .child(h_flex().flex_none().gap(6)
        .child(fact("Time", time)).child(fact(k.bad ? `Calls, ${k.bad} failed` : "Calls", String(k.calls), k.bad ? t.ansi1 : null)).child(fact("Tokens", count(k.tokens))).child(fact("Cost", `~${money(k.cost)}`)))
      // Hover a stretch of the bar for the tool and how often it ran.
      .child(h_flex().w_full().h(8).flex_none().gap(2).children((parts.length ? parts : [["no tools", 1]]).map(([name, n], i) => v.hot("tool", name, { x: 0, head: [name, String(parts.length ? n : 0)], rows: [] })(div())
        .h(8).rounded(2).w(Math.max(3, (n / Math.max(1, k.calls)) * (w - 2 * parts.length))).bg(parts.length ? colors[i % 5] : t.hover).opacity(v.lit(name) ? 1 : 0.4))))
      .child(h_flex().flex_none().gap(6).items_center().text_size(11).text_color(t.muted)
        .child(div().size(6).flex_none().rounded(3).bg(hue[st])).child(div().flex_1().min_w(0).truncate().child(doing))
        .child(div().flex_none().text_color(t.dim).child([k.type, (k.model ?? "").replace(/^claude-/, "")].filter(Boolean).join(" \u00b7 "))));
  }

  // Claude Code gives plan limits only to the status line; the card shows once they're saved.
  limits(t, d) {
    const l = d.limits, rows = [["5-hour limit", l?.five_hour], ["Weekly limit", l?.seven_day]].filter(([, x]) => typeof x?.used_percentage === "number")
      .map(([name, x]) => { const reset = x.resets_at ? x.resets_at * 1000 : null; return { name, reset, used: reset && reset < d.at ? 0 : x.used_percentage / 100 }; });
    if (!rows.length) return null;
    const top = Math.max(...rows.map((r) => r.used));
    return {
      id: "limits", icon: "limits", color: t.ansi3, title: "Plan limits", value: pct(top),
      left: [["clock", l.at ? `Read ${clock(l.at)}` : ""]], right: "Claude plan",
      body: (v) => v_flex().size_full().justify_center().gap(16).children(rows.map((r) => v_flex().gap(6)
        .child(h_flex().justify_between().text_size(12).child(div().text_color(t.foreground).child(r.name))
          .child(div().text_color(t.dim).child(`${pct(r.used)}${r.reset && r.reset > d.at ? ` · resets in ${span(r.reset - d.at)}` : ""}`)))
        .child(div().relative().w_full().h(6).rounded(3).overflow_hidden().bg(t.hover)
          .child(rects([[0, 0, Math.min(100, r.used * 100), 100]], r.used > 0.9 ? t.ansi1 : r.used > 0.7 ? t.ansi3 : t.ansi4))))),
    };
  }

  errors(t, d) {
    const N = 18, end = Math.floor(d.at / SLOT);
    const pts = Array.from({ length: N }, (_, i) => { const k = end - N + 1 + i, [n, bad] = d.slots[k] ?? [0, 0]; return { k, n, bad, rate: n ? bad / n : 0 }; });
    const of = (l) => { const n = sum(l.map((p) => p.n)); return n ? sum(l.map((p) => p.bad)) / n : 0; };
    const bad = sum(pts.map((p) => p.bad)), recent = pts.slice(-6), climbing = sum(recent.map((p) => p.bad)) >= 3 && of(recent) > 2 * of(pts.slice(0, -6));
    const color = climbing ? t.ansi1 : t.ansi3;
    return {
      id: "errors", icon: "errors", color, title: climbing ? "Tool errors are climbing" : "Tool errors", value: pct(of(pts), 1),
      left: [["errors", `${bad} failed`]], right: "Last 3 h, all sessions",
      body: (v) => {
        const top = Math.max(0.05, ...pts.map((p) => p.rate)), X = (i) => (i / (N - 1)) * 100, Y = (r) => 96 - (r / top) * 90;
        const trace = (p) => { for (let i = 1; i < N; i++) { const m = (X(i - 1) + X(i)) / 2; p = p.cubic_bezier_to(P(X(i)), P(Y(pts[i].rate)), P(m), P(Y(pts[i - 1].rate)), P(m), P(Y(pts[i].rate))); } return p; };
        const line = trace(PathBuilder.stroke(2 * (settings().zoom ?? 1)).move_to("0%", P(Y(pts[0].rate))));
        const area = trace(PathBuilder.fill().move_to("0%", "100%").line_to("0%", P(Y(pts[0].rate)))).line_to("100%", "100%").close();
        const full = (e) => e.absolute().top(0).left(0).size_full();
        return div().relative().size_full()
          .child(rects([[0, 5.5, 100, 0.8], [0, 50.5, 100, 0.8], [0, 99, 100, 0.8]], t.border))
          .child(full(globalThis.window.paint_path(area.build(), Background.linear_gradient(180, `${color.slice(0, 7)}55`, `${color.slice(0, 7)}00`))))
          .child(full(globalThis.window.paint_path(line.build(), color)))
          .child(full(h_flex()).children(pts.map((p, i) => v.hot("errors", p.k, { x: i / N, head: [clock(p.k * SLOT), pct(p.rate, 1)], rows: [[color, "Failed", String(p.bad)], [t.dim, "Tool calls", String(p.n)]] })(div())
            .flex_1().h_full().when(v.tip?.key === p.k, (e) => e.bg(t.hover).opacity(0.5)))));
      },
    };
  }

  activity(t, d, busy) {
    const SPAN = 60, now = d.at / MIN, start = now - SPAN, colors = [t.ansi4, t.ansi5, t.ansi2, t.ansi3];
    const rows = Object.values(d.sessions).map((s) => {
      const bars = [];
      for (const m of s.minutes) { if (m + 1 < start) continue; const b = bars.at(-1); if (b && m - b[1] <= 2) b[1] = m + 1; else bars.push([m, m + 1]); }
      return { s, bars, total: sum(bars.map(([a, b]) => b - a)) };
    }).filter((r) => r.bars.length).sort((a, b) => b.total - a.total).slice(0, 4);
    return {
      id: "activity", icon: "activity", color: t.ansi4, title: "Activity", value: `${busy} working`,
      left: [["clock", "Last 60 min"]], right: `${rows.length} active`,
      body: (v) => !rows.length ? this.empty(t, "Nothing ran in the last hour") : v_flex().size_full().gap(6).children(rows.map((r, i) =>
        v.hot("activity", r.s.id, { x: 0, head: [r.s.name, `${r.total} min`], rows: [[colors[i], "Last active", clock(r.s.last)]] })(h_flex()).flex_1().min_h(0).gap(8).items_center().opacity(v.lit(r.s.id) ? 1 : 0.4)
          .child(div().w(74).flex_none().truncate().text_size(11).text_color(t.muted).child(r.s.name))
          .child(div().relative().flex_1().h_full().max_h(20).rounded(4).overflow_hidden().bg(t.hover)
            .child(rects(r.bars.map(([a, b]) => { const x = Math.max(0, a - start), y = Math.min(SPAN, b - start); return [(x / SPAN) * 100, 0, Math.max(0.8, ((y - x) / SPAN) * 100), 100]; }), colors[i]))))),
    };
  }

  empty(t, text) { return h_flex().size_full().items_center().justify_center().text_size(12).text_color(t.dim).child(text); }

  turn(by, cards, cx) {
    const i = Math.max(0, cards.findIndex((c) => c.id === this.active));
    this.active = cards[(i + by + cards.length) % cards.length].id;
    this.sync({ closed: true });
    localStorage.setItem("card", this.active);
    cx.notify();
  }

  card(t, c, d, W, H, cards) {
    const open = d === 0, near = Math.abs(d) === 1, mid = Math.max(120, H - 2 * (PEEK + GAP) - 2 * PAD);
    const top = open ? PAD + PEEK + GAP : d === -1 ? PAD : d === 1 ? PAD + PEEK + GAP + mid + GAP : d < 0 ? -PEEK : H;
    const inset = open ? PAD : PAD + 8, ms = { duration: 260, easing: "ease-out" };
    // Cards out of sight keep their place for the next turn, with nothing in them.
    if (!open && !near) return div().id(`card-${c.id}`).absolute().left(inset).w(W - 2 * inset).top(top).h(PEEK).opacity(0);
    const box = this.bodySize();
    const head = h_flex().h(open ? 40 : PEEK - 2).flex_none().px(10).gap(9).items_center()
      .child(h_flex().size(22).flex_none().items_center().justify_center().rounded(6).bg(open ? `${c.color.slice(0, 7)}2e` : t.hover)
        .child(icon(c.icon).size(13).text_color(open ? c.color : t.muted)))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(open ? t.foreground : t.muted).font_medium().child(c.title))
      .child(div().flex_none().text_size(12).text_color(open ? t.foreground : t.dim).child(c.value));
    return v_flex().id(`card-${c.id}`).absolute().left(inset).w(W - 2 * inset).top(top).h(open ? mid : PEEK).opacity(open ? 1 : near ? 0.8 : 0)
      .transition("top", ms).transition("height", ms).transition("left", ms).transition("width", ms).transition("opacity", ms)
      .overflow_hidden().rounded(10).bg(open ? t.surface : t.chrome).border(1).border_color(t.border)
      .when(near, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.turn(d, cards, cx)))
      .child(head)
      .when(open, (e) => e
        // Fixed size and place: the card opens over the chart instead of laying it out every frame.
        .child(div().absolute().top(42).left(12).w(box.w).h(box.h).child(this.bodies[c.id]))
        .child(h_flex().absolute().top(mid - 34).left(0).w(W - 2 * inset - 2).h(32).px(12).gap(10).items_center().text_size(11).text_color(t.muted)
          .children(c.left.map(([i, text]) => h_flex().flex_none().gap(5).items_center().child(icon(i).size(11).text_color(t.dim)).child(text)))
          .child(div().flex_1().min_w(0).truncate().text_right().text_color(t.dim).child(c.right))));
  }

  render() {
    const t = theme(), z = settings()?.zoom ?? 1;
    const root = div().id("root").relative().size_full().overflow_hidden().bg(t.chrome)
      .on_size_change((size, cx) => { const w = size.width / z, h = size.height / z;
        if (this.size && Math.abs(this.size.w - w) < 0.5 && Math.abs(this.size.h - h) < 0.5) return;
        this.size = { w, h }; this.sync(); cx.notify(); });
    if (!this.data) return root.child(div().px(14).size_full().child(this.empty(t, this.error ?? "Reading agent logs…")));
    if (!this.size) return root;
    const { w: W, h: H } = this.size, cards = this.cards(t), n = cards.length;
    const at = Math.max(0, cards.findIndex((c) => c.id === this.active));
    // The folded sidebar (rail): one icon per card; a click picks it for when it unfolds.
    if (W < 160) return root.child(v_flex().size_full().items_center().py(8).gap(4).children(cards.map((c, i) =>
      h_flex().id(`rail-${c.id}`).size(28).flex_none().items_center().justify_center().rounded(7).tooltip(`${c.title}: ${c.value}`).hover((s) => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { this.active = c.id; localStorage.setItem("card", c.id); cx.notify(); }).child(icon(c.icon).size(14).text_color(i === at ? c.color : t.muted)))));
    return root
      .on_scroll_wheel((e, cx) => {
        // One swipe turns one card, however long the trackpad keeps coasting.
        const y = e.delta?.y ?? 0, now = Date.now(), g = this.wheel;
        if (now - g.at > 140 || e.touch_phase === "started" || (e.delta_lines && now - g.turned > 220)) { g.sum = 0; g.used = false; }
        g.at = now; g.sum += y;
        if (g.used || Math.abs(g.sum) < 12) return;
        g.used = true; g.turned = now;
        this.turn(g.sum < 0 ? 1 : -1, cards, cx);
      })
      .children(cards.map((c, i) => { const half = Math.floor(n / 2), d = ((i - at + half + n) % n) - half; return this.card(t, c, d, W, H, cards); }));
  }
}
