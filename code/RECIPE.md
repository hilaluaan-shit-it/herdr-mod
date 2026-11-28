# Code

A VS Code-like, read-only code view of the repo you're working in: an explorer with git marks, files in tabs with syntax highlighting, and the files your agents are changing, reloaded live as they're edited, with a diff against HEAD.

![Code](preview.png)

## What you see

- **Header:** **Code**, then the repo's name, branch and how many files are changed. **Follow on/off**, refresh, and open in a tab (a full-width Code tab, like a VS Code window).
- **Explorer:** two sections.
  - **Changed by agents:** files that changed in this repo while the panel was open, newest first, with how long ago and the agents that were working in this space at the time. A dot glows for 15 s after a change. Clicking one opens it in Diff.
  - **The repo's tree:** folders expand in place. Changed files are colored and marked **M**, **A**, **D** or **U** like git status, and folders holding changes get a dot.
- **Editor:** a tab strip of open files (up to 12; the active one has an accent line, and a pulsing dot shows a file that just changed). A breadcrumb of the file's path and "edited 12s ago · agent". **Code | Diff** switch the view:
  - **Code:** Herdr's read-only editor with syntax highlighting, line numbers and folding. You can select and copy, but not type.
  - **Diff:** `git diff HEAD` for that file, one row per line, green for added and red for removed, with line numbers. A new file shows as all added.
- **Width:** at 520 px or wider, the explorer and editor sit side by side. Narrower (the default side panel), a folder button switches between them, and opening a file shows the editor.

## How it behaves

- **Which folder:** the focused terminal's folder, else the space's. It shows that folder's git repo root, and follows as you switch panes or spaces. Open tabs are kept while the repo stays the same.
- **Live:** a local repo is watched (`watchFolder`). A change reloads the folders that changed, the git marks, and any open tab of that file in place. Paths under `.git`, `node_modules`, `dist`, `build`, `target` and the like, plus anything git ignores, are skipped. It also refreshes every 10 s while the window is visible.
- **Follow:** with Follow on, the newest changed file opens in Diff, so you see what the agent just changed, and its folders expand. It's remembered between sessions.
- **Who changed it:** the agents in this space whose status is "working" when the file changed. It's a best guess, not a record: a file you change yourself while an agent works is credited to that agent too.
- **Remote spaces:** files are read on that machine. There's no watch there, so the tree, marks and open files refresh every 10 s, and Changed by agents stays empty.
- **Read-only:** nothing is ever written. Files over 400 KB are cut, and binary files say so.

## Built from

- `mods/code-control/main.js`: the view. It lists folders with `sh`, reads files with `readTextFile`, and runs `git status`, `git diff HEAD`, `git check-ignore`, `git branch` and `git rev-parse`.
- Herdr's `EditorState` and `Editor` (readonly) for the code, colored from `theme()`.
- Place it in a layout's side panel stack, e.g. `{"id":"code","type":"block","content":{"mod":"code-control"}}` in `panel-body`. The `tabs-graph` toolbar from this repo's `git-control` layout then shows a **Code** button. The command palette's **Code** opens it as a full tab.

## Watch out

- **Reads files outside its folder:** the focused repo's files and git state, on the space's machine. Nothing leaves the machine.
- Agent credit is a guess from who was working, as above.

## Done when

- `herdr-app check` passes for `code-control`.
- With a terminal in a git repo focused, the panel shows the repo's tree with git marks, and its name and branch.
- Clicking a file opens it in a tab with syntax highlighting; Diff shows its changes against HEAD.
- When an agent edits a file, it appears in Changed by agents within a second or two, an open tab of it reloads, and with Follow on it opens.
- Palette → **Code** opens it as a full-width tab with the explorer beside the editor.
