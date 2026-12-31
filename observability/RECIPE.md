# Observability

A stack of live cards about your Claude Code agents that stays in the sidebar: what they cost, how full their context is, which tools fail, what their subagents are doing.

![Observability](preview.png)

(The preview uses demo data.)

## What you see

One card is open and its neighbours peek above and below. Click a neighbour, or scroll, to turn the stack: one swipe turns one card. The open card is remembered. Hovering a chart shows the exact numbers.

- **Model spend:** cost per day for 14 days, stacked by model, and the total tokens.
- **Agent health:** one row per open session (up to 4), 36 half-hour bars over 18 hours. A bar is lit when tools ran and red from the bottom by the share that failed.
- **Context window:** one row per open session, fullest first, with the focused agent always listed. The strip fills with system (purple), tool results (blue) and chat (yellow). The title's percentage is the focused agent's.
- **Subagents:** a list per session, running ones first, each with a bar of its time against the longest one. Clicking one shows its time, tool calls and failures, tokens, cost, model, what it's doing now and a bar of the tools it used, with ↑ ↓ to step through and ‹ to go back. Chips switch between sessions and **Open** goes to that agent's terminal.
- **Tool errors:** the failure rate every 10 minutes for 3 hours. The title becomes **Tool errors are climbing** when the last hour has at least 3 failures and over twice the earlier rate.
- **Activity:** when each session was busy in the last hour.
- **Plan limits:** the 5-hour and weekly limits. Hidden until you save them (see below).

With the sidebar folded to a rail, the cards become icons with their value as a tooltip.

## How it behaves

- **Data:** `collect.mjs` runs with `node` every 15 s while the window is visible and reads Claude Code's own logs under `~/.claude/projects`, subagents included. It remembers how far it read each log, so the first run takes a few seconds and later ones well under 0.1 s.
- **Which agent is which:** herdr-core gives an agent's process id and `~/.claude/sessions/<pid>.json` names its session.
- **Cost is an estimate** at Claude API list prices (`PRICES` in `collect.mjs`), not your bill on a subscription. Calls that never reach the logs are missing: it came out about 6% under Claude Code's own totals where both were known. Update `PRICES` when prices change.
- **The context split is approximate:** the total comes from the logs, system is the session's first request (its first message included), and the rest is divided between tool results and chat by text length.
- **Drawing:** each chart is its own nested view, so hovering redraws that chart alone. Cards are built once per data update, and a chart keeps its size while its card opens.
- **Keys:** `observability.next` and `observability.prev` can be bound in `keys.json`.

### Plan limits (optional)

Claude Code gives plan limits only to your status line command. To show the card, have that script save them, with its JSON input in `$input`:

```sh
mkdir -p ~/.cache/herdr-observability
printf '%s' "$input" | jq -c 'select(.rate_limits) | .rate_limits + {at: (now * 1000 | floor)}' > ~/.cache/herdr-observability/limits.tmp \
  && [ -s ~/.cache/herdr-observability/limits.tmp ] && mv ~/.cache/herdr-observability/limits.tmp ~/.cache/herdr-observability/limits.json
```

## Built from

- `mods/observability/main.js`: the stack, the cards and their charts (`PathBuilder` shapes in `theme()` colors).
- `mods/observability/collect.mjs`: the log reader. It prints one JSON object, so you can run it on its own to see the numbers.
- Place it in a personal layout, as the last child of the sidebar's `sidebar-lists` column (clone the shipped layout first):

```json
{ "id": "observability", "type": "block", "size": { "px": 300 }, "min": 230, "max": 460, "content": { "mod": "observability" } }
```

## Watch out

- **Needs `node`** on your PATH, and only covers Claude Code on this computer: no Codex or other agents, and no remote machines.
- **Reads your conversation logs** to count tokens and tool results. It keeps only counts, costs, model and tool names and file paths in `~/.cache/herdr-observability/state.json`; session names and subagent titles are read fresh. Prompts, replies and tool output are not stored, and nothing leaves the machine.
- Session names and spend are visible in the sidebar, so mind screenshots.

## Done when

- `herdr-app check` passes for `observability`.
- The panel shows under the agents list, and after a few seconds the cards fill with your sessions.
- Clicking a neighbour or swiping turns the stack by one card; the open card is the same after a reload.
- Focusing another Claude Code terminal changes the Context window title to that agent's percentage.
- Clicking a subagent opens its details and ‹ returns to the list.
