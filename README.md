# herdr-mod

Mods and layouts for the [Herdr](https://herdr.dev) desktop app. Each folder is one gallery item, with a `RECIPE.md` (a brief another agent can build it from) and a `preview.png`.

![Herdr with the Git control panel open next to Claude Code and Codex agents](preview.png)

![Herdr with the Figma panel open while Claude Code agents design a poster](preview-figma.png)

| Folder | Kind | What it is |
|---|---|---|
| [`git-control/`](git-control/RECIPE.md) | layout | One **Git control** side panel: commit graph, a GitHub-style pull request list with previews, and a branch switcher. Follows the space you're in. |
| [`figma/`](figma/RECIPE.md) | mod | Live Figma frames your agents are working on, with real file names, version history per agent, and a commit-graph view of every change. No Figma token needed. |
| [`code/`](code/RECIPE.md) | mod | A VS Code-like code editor: explorer with git marks, edit and save files in tabs, find/replace and search across the repo, and the files your agents change, reloaded live with a diff against HEAD. Never overwrites an agent's change. |
| [`observability/`](observability/RECIPE.md) | mod | A stack of live cards in the sidebar about your Claude Code agents: spend, tool health, context window, subagents, errors and activity. |

### Git control

![Git control layout: commit graph, pull requests and branches in one side panel](git-control/preview.png)

### Figma

![Figma mod: live frames from your agents, with a Changes diff and version history](figma/preview.png)

### Code

![Code mod: explorer and editor following your agents' edits](code/preview.png)

### Observability

![Observability mod: spend, health, context, subagents, errors and activity cards (demo data)](observability/preview.png)

## Install

Paste this to the agent in your Herdr window:

```
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/hilaluaan-shit-it/herdr-mod/tree/main/git-control
```

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/hilaluaan-shit-it/herdr-mod/tree/main/figma
```

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/hilaluaan-shit-it/herdr-mod/tree/main/code
```

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/hilaluaan-shit-it/herdr-mod/tree/main/observability
```

Git control's Graph tab needs [rabeeh-ta/herdr-git-graph](https://github.com/rabeeh-ta/herdr-git-graph) installed as `mods/git-graph`.

## Layout

```
git-control/
  RECIPE.md  preview.png  keys.json
  layouts/git-control.json
  mods/git-control/  mods/github-pr/  mods/branch-picker/  mods/tabs-graph/
figma/
  RECIPE.md  preview.png
  mods/figma-live/
code/
  RECIPE.md  preview.png
  mods/code-control/
observability/
  RECIPE.md  preview.png
  mods/observability/
```

All of them run programs (`git`, `gh`, `curl`, `node`). Git control and Figma use the network (GitHub, Figma). Code only runs `git` and reads files, and writes only when you save, create, rename or delete one (deletes go to the Trash). The Figma mod also reads your agents' local session records (Claude Code, Codex, Antigravity) to find which frames they are editing. Observability runs `node` to read Claude Code's logs and keeps only counts, costs and names. Read the recipes before installing.

Apache-2.0. `tabs-graph` is derived from Herdr's own `tabs` mod (Apache-2.0).
