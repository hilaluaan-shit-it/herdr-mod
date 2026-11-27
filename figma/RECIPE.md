# Figma

A side panel that shows the Figma frames your agents are working on, live, with a version history that credits each agent. For product work it checks the design system (token coverage, raw values, library components). For creative work with no design system it switches to **Creative mode** and shows the colors, fonts and type sizes the design actually uses, flagging near-duplicates.

![Figma](preview.png)

## What you see

- **Files view:** every Figma file and frame your agents touched in the last 30 minutes, found automatically, grouped by file or by agent. Each one shows agent chips (colored dots) and how long ago it was touched. You can pin or hide files, or paste a Figma link. **Follow on** jumps to the frame an agent just edited.
- **Frame view:** `‹ Files`, the title **Figma** with a pulsing **live** dot, Follow, and refresh. Under that, `file › frame` and `vN · 3s ago`. Then the tabs **Preview**, **History N**, and **Tokens** (called **In use** in Creative mode), with a **System | Creative** switch on the right. The automatic choice reads `Creative · auto`.
- **Preview, System mode:** a **Design system** card with a library-linked / local-tokens-only / no-design-system pill, a token coverage bar (green ≥ 90 %, yellow ≥ 60 %, red below), counts for bound values, raw values, library components and local components, and the top raw values. Below it, version controls (`‹ vN of M › Live`), a **Raw marks** toggle, and the frame image with dashed red outlines on raw values.
- **Preview, Creative mode:** a **What's in use** card with a purple `creative` pill:
  - color swatches (hover for the hex), plus gradient and image counts
  - fonts with their weights and usage counts
  - type size chips
  - in yellow, **N near-duplicates: probably meant to be the same**, e.g. `#ff5a1f ≈ #ff5b20` or `type 23 ≈ 22 px`; in green, "No near-duplicate colors or sizes" when there are none
  There are no raw marks in this mode.
- **History:** agent filter chips, then each version with the agent's color, the agent's message, and a summary line. In System mode it's `10:14 · 94% tokens · 1 raw`. In Creative mode it's `· 5 colors · 2 fonts`, and the message is written in design terms ("added 2 colors (#3c3c3c, #fff6ec), new font: Playfair Display").
- **In use (Creative):** the full lists of colors, fonts (with weights) and type sizes, with use counts and near-duplicate tags.

## How it behaves

- **Detection:** for Claude Code agents, it reads `~/.claude/sessions/<pid>.json` and the session's `.jsonl` log, picking up every Figma MCP call (fileKey, nodeId, whether it edited) and any `get_screenshot` result. For other agents, it reads figma.com links from their screen text (`hc read`). It scans every 5 s.
- **Without a token:** each screenshot an agent takes becomes a new version. There's no design-system data for those versions.
- **With a token:** in `~/.herdr-design/figma-token`, or `$FIGMA_TOKEN` in the login shell. It polls the open frame every 4 s. When the file changes, it renders a PNG, runs the analysis, and saves a version crediting the agents that were working then. A 429 backs off for 30 s.
- **Mode:** Creative is picked automatically when the latest version binds no variables, styles or library components. The switch overrides it per file, kept in `localStorage` as `mode:<fileKey>`.
- **Agent messages:** agents can add their own message to a version with a line in `~/.herdr-design/ledger.jsonl`: `{"agent":"copy","msg":"hero headline"}`.
- **Storage:** history and images live in `mods/figma-live/.data/<fileKey>/<nodeId>/`, a hidden folder, so saving there doesn't reload the mod.

## Built from

- `mods/figma-live/main.js`: the view (files list, frame view, three tabs, mode switch).
- `mods/figma-live/analyze.js`: walks the REST `/files/:key/nodes` response. It counts each fill, stroke, spacing, radius, text and effect as bound (a variable or style) or raw. Separately it collects colors, fonts (with weights), type sizes, gradients and images, and pairs colors within RGB distance 14 and sizes within 1 px as near-duplicates. It also parses Figma links.
- `mods/figma-live/detect.js`: finds the files and frames from agent sessions and screen text.
- Figma REST API calls: `/files/:key/meta`, `/files/:key/nodes`, `/images/:key`. It also uses `curl`, `hc read`, and `agents()`.
- Place it in a layout's side panel stack, e.g. `{"id":"figma","type":"block","content":{"mod":"figma-live"}}` in `panel-body`. The `tabs-graph` toolbar from this repo's `git-control` layout then shows a **Figma** button. On its own, `mod.json` docks it on the right at 400 px.

## Watch out

- **Reads local files outside its folder:** your Claude Code session logs in `~/.claude/` (only lines that mention Figma) and `~/.herdr-design/`. **Network:** api.figma.com, and the image URLs Figma returns. The token is only read from your disk or shell.
- The Figma API gives variable names only on Enterprise plans. Elsewhere the Tokens tab shows a count.
- Instances count as components and are not looked into.
- Versions saved before Creative mode existed have no palette. The card asks you to refresh.
- Near-duplicate detection is a hint, not a rule: two close oranges can be on purpose.

## Done when

- `herdr-app check` passes for `figma-live`.
- After an agent calls a Figma MCP tool on a frame, that file appears in Files within about 5 s, and an agent screenshot becomes v1.
- With a token, editing the frame adds a version within a few seconds, and History credits the working agent.
- A frame with no variables, styles or library components opens in `Creative · auto`, with colors, fonts and sizes listed and near-duplicates flagged.
- Switching to **System** shows coverage and raw marks, and the choice is still there after a restart.
