# Figma

A side panel that shows the Figma frames your agents are working on, live, with a version history that credits each agent. It works with no Figma token: previews come from your agents' own screenshots and from the Figma desktop app.

![Figma](preview.png)

## What you see

- **Files view:** every Figma file and frame your agents touched in the last 30 minutes, found automatically, grouped by file or by agent. Each file shows its real Figma name, agent chips (colored dots) and how long ago it was touched. Frames show their layer names. You can pin or hide files, or paste a Figma link. **Follow on** jumps to the frame an agent just edited.
- **Frame view:** `‹ Files`, the title **Figma** with a status dot, Follow, refresh and open-in-Figma. Under that, `file › frame` and `vN · 3s ago`. Then three tabs: **Preview**, **Changes N** and **Graph N**.
- **Preview:** a card saying where the version came from: **Screenshot from da-1** (an agent's screenshot), **Live from Figma desktop** (with the change message and the agents credited), or **Rendered by Figma** (with a token). Below it, version controls (`‹ vN of M › Live`) and the frame image.
- **Changes:** like Herdr's Changes panel. A header with **Changes**, the number of frames, and the total `+added −removed`. Then the frames whose design changed, each with **M** (changed) or **A** (first read) and its counts. Below, the diff of the picked frame: a `@@ v3 → v4 · da-2 · 2m ago @@` header, then one line per layer property, green for added and red for removed, e.g. `CTA card · fill · colors/background/bg-primary` or `Card · radius · 24px`. **Preview ›** opens the frame.
- **Graph:** every version in the file, newest first, laid out like a git commit graph: one colored lane per agent, a dot on the agent that made the version, and the columns **Description** (frame name label and message), **Date**, **Author** and **Version**. **All frames | This frame** switch the scope, and agent chips filter. Clicking a row opens that frame at that version.

## How it behaves

- **Detection:** it reads each agent's own session record, picking up every Figma MCP call (fileKey, nodeId, whether it edited) and screenshots. It scans every 5 s.
  - **Claude Code:** `~/.claude/sessions/<pid>.json` names the session; its `.jsonl` log under `~/.claude/projects/` has the calls.
  - **Codex:** `~/.codex/state_*.sqlite` maps the agent's thread (same folder, updated since the process started) to its live `~/.codex/sessions/.../rollout-*.jsonl`. Its `McpToolCall` items carry the call and result, both for the `figma` MCP server and for Codex's built-in Figma app (`figma.*` tools).
  - **Antigravity (`agy`):** the agent process keeps its conversation database (`~/.gemini/antigravity-cli/conversations/<id>.db`) open, found with `lsof`. Its steps hold each `call_mcp_tool` with `ServerName`, `ToolName` and the JSON arguments.
  - **Other agents:** figma.com links in their screen text (`hc read`).
  - **Design reads:** when an agent calls `get_design_context` on a frame, the reply's code becomes that frame's layer lines (`design.js`): fills, strokes, radius, spacing, effects and type per layer, with a variable shown by its name. A read that differs from the last one becomes a new version (same picture), and Changes diffs the two. No Figma call of the panel's own.
  - `use_figma` scripts count too: the node a script looks up (`getNodeByIdAsync`) or screenshots is the frame it worked on, and an image the script returns (`node.screenshot()`) becomes a version.
- **Figma desktop (no token):** if the Figma desktop app is open with its Dev Mode MCP server on (127.0.0.1:3845) and the file is its front tab, the panel takes its own screenshot after an agent edits the file. That's at most every 30 s for the open frame, every 3 minutes for other frames the agents edit, and 120 calls a day. Figma limits these calls per account and day; when Figma says the limit is reached, the panel stops calling until the next day. A changed picture becomes a new version, crediting the agents that edited the file. The calls go through `curl`, because Herdr's `fetch` doesn't expose the session header the server needs.
- **File and frame names:** the real file title comes from Figma desktop's own tab list (`~/Library/Application Support/Figma/settings.json`, open and recently closed tabs), else the name in the newest Figma link an agent got, else the API with a token. Frame names come from the agents' replies (`{"id":"1:2","name":"Hero"}`), Figma desktop's `get_metadata` for the front file, or the API.
- **With a token (optional):** in `~/.herdr-design/figma-token`, or `$FIGMA_TOKEN` in the login shell. It polls the open frame every 4 s and renders a PNG each time the file changes. A 429 backs off for 30 s.
- **Agent messages:** agents can add their own message to a version with a line in `~/.herdr-design/ledger.jsonl`: `{"agent":"copy","msg":"hero headline"}`.
- **Storage:** history and images live in `mods/figma-live/.data/<fileKey>/<nodeId>/`, a hidden folder, so saving there doesn't reload the mod.

## Built from

- `mods/figma-live/main.js`: the view (files list, frame view, Preview, Changes and Graph).
- `mods/figma-live/detect.js`: finds the files and frames from agent sessions and screen text.
- `mods/figma-live/design.js`: turns a `get_design_context` reply into layer lines, and diffs two versions' lines (common start and end skipped, LCS on the rest), fast enough to run in render.
- `mods/figma-live/desktop.js`: Figma desktop's tab titles and its local Dev Mode MCP server (screenshots and node names), with the daily call budget.
- Figma REST API calls (token only): `/files/:key/meta`, `/files/:key/nodes`, `/images/:key`. It also uses `curl`, `sqlite3`, `lsof`, `hc read`, and `agents()`.
- Place it in a layout's side panel stack, e.g. `{"id":"figma","type":"block","content":{"mod":"figma-live"}}` in `panel-body`. The `tabs-graph` toolbar from this repo's `git-control` layout then shows a **Figma** button. On its own, `mod.json` docks it on the right at 400 px.

## Watch out

- **Talks to Figma desktop:** reads its `settings.json` (tab titles, front tab) and calls its local Dev Mode MCP server for screenshots and node names. Each call counts against Figma's daily MCP limit for your account; the panel keeps to 120 a day. Nothing leaves your machine for this.
- **Reads local files outside its folder:** agent session records (only the parts that mention Figma): Claude Code's in `~/.claude/`, Codex's in `~/.codex/` (its `state_*.sqlite` and live session logs), and Antigravity's conversation databases in `~/.gemini/antigravity-cli/`. Also `~/.herdr-design/`. **Network:** api.figma.com and the image URLs Figma returns, only with a token. The token is only read from your disk or shell.
- Agents on another machine aren't detected: only this computer's session records are read.

## Done when

- `herdr-app check` passes for `figma-live`.
- After an agent (Claude Code, Codex or agy) calls a Figma MCP tool on a frame, that file appears in Files within about 5 s, credited to that agent, with its real Figma name.
- A Claude Code or Codex screenshot (including one a `use_figma` script returns) becomes a version.
- With Figma desktop open on the file, an agent edit adds a "Live from Figma desktop" version within about 30 s.
- After an agent reads a frame's design twice with something changed in between, Changes lists it as **M** with the diff.
- Graph lists the file's versions with one lane per agent, and clicking a row opens that version.
