# Code

A VS Code-like code editor for the repo you're working in: an explorer with git marks, files in tabs with syntax highlighting that you can edit and save, search, and the files your agents are changing, reloaded live as they're edited, with a diff against HEAD.

![Code](preview.png)

## What you see

- **Header:** **Code**, then the repo's name, branch and how many files are changed. **● N unsaved** when you have edits (click to save all). **Follow on/off**, refresh, and open in a tab (a full-width Code tab, like a VS Code window).
- **Explorer:** a **Search in files** box on top (Cmd-Shift-F), then two sections.
  - **Search:** typing searches the whole repo (`git grep`, plain text, **Aa** for match case) and shows results in place of the tree: each file with its folder and hit count, then its lines with the line number and the match highlighted. Clicking a line opens the file in Code with Find on that match. ✕ clears it.
  - **Changed by agents:** files that changed in this repo while the panel was open, newest first, with how long ago and the agents that were working in this space at the time. A dot glows for 15 s after a change. Clicking one opens it in Diff.
  - **The repo's tree:** **+** (new file, Cmd-Alt-N) and a new-folder button next to the repo's name open a name field in the folder you last clicked (`a/b.txt` makes the folders too; an existing file is never replaced). Folders expand in place.
  - **Rename and delete:** hovering a row (or right-clicking it) shows a pencil and a trash can. **Rename** (or F2 on the hovered row or the open file) turns the name into a field with the name selected without its extension; Enter renames, Escape cancels. It never replaces something that's there, and open tabs, unsaved drafts, expanded folders and Changed by agents follow the new name. A new extension reopens the file with that language, unless it has unsaved edits. **Delete** asks under the row, saying whether it holds uncommitted changes or open files with unsaved edits, then moves it to the Trash (`trash` on macOS, `gio trash` on Linux). A machine with no Trash gets a second, explicit "Delete permanently" (`rm -rf`). Changed files are colored and marked **M**, **A**, **D** or **U** like git status, and folders holding changes get a dot.
- **Editor:** a tab strip of open files (up to 12; unsaved tabs are never closed to make room). The active one has an accent line, a pulsing dot shows a file that just changed, and **●** in place of ✕ marks unsaved edits. A breadcrumb of the file's path, "edited 12s ago · agent", **Save** when there are edits, and **Code | Diff**:
  - **Code:** Herdr's editor with syntax highlighting, line numbers, folding, undo and redo. The indent (tabs or 2/4/8 spaces) is taken from the file. Cmd-S saves, Cmd-Alt-S saves all.
  - **Status bar:** "● Unsaved", Ln/Col (and how much is selected), Spaces or Tabs, LF or CRLF (kept on save), the language, and **Wrap** (Alt-Z) for word wrap, remembered.
  - **Find (Cmd-F, or the search button):** a bar under the breadcrumb with the query (starts from the selected text), **Aa**, "3 of 12", ↑ ↓ and ✕. Enter or F3 goes to the next match, Shift-Enter or Shift-F3 to the previous, Escape closes. In Code it selects each match; in Diff it highlights matching lines and scrolls to them.
  - **Replace (Cmd-Alt-F, or › in the find bar):** a second row with **Replace** (Enter) and **All** (Cmd-Enter). Replace All is one undo step.
  - **Diff:** `git diff HEAD` for that file, one row per line, green for added and red for removed, with line numbers. A new file shows as all added.
- **Width:** at 520 px or wider, the explorer and editor sit side by side. Narrower (the default side panel), a folder button switches between them, and opening a file shows the editor.

## How it behaves

- **Which folder:** the focused terminal's folder, else the space's. It shows that folder's git repo root, and follows as you switch panes or spaces. Each repo keeps its own tabs and unsaved edits while you look at another (up to 6 repos; ones with unsaved edits are always kept).
- **Live:** a local git repo is watched (`watchFolder`). A folder that isn't a repo (your home folder, say) isn't watched, so app caches don't flood Changed by agents; it refreshes every 10 s instead. A change reloads the folders that changed, the git marks, and any open tab of that file in place. Paths under `.git`, `node_modules`, `dist`, `build`, `target` and the like, plus anything git ignores, are skipped. It also refreshes every 10 s while the window is visible.
- **Follow:** with Follow on, the newest changed file opens in Diff, so you see what the agent just changed, and its folders expand. It doesn't switch files while you're typing in the editor or the open file has unsaved edits. It's remembered between sessions.
- **Saving:** a save only goes through if the file on disk is still what you opened (`writeTextFile` with the expected text). Your own saves aren't listed in Changed by agents.
- **When an agent changes a file you're editing:** your text stays. A banner says it changed on disk, with **Reload from disk** (as an edit, so Undo brings yours back) or **Keep mine** (the next save replaces theirs). Saving is blocked until you pick. A file deleted on disk while you edit it is created again when you save.
- **Unsaved edits:** closing a tab asks Save / Don't save / Cancel. Drafts (up to 300 KB per file) are kept in the panel's storage, so after a reload or restart the file reopens with your edits and a "restored" banner (Keep or Discard).
- **Who changed it:** the agents in this space whose status is "working" when the file changed. It's a best guess, not a record: a file you change yourself while an agent works is credited to that agent too.
- **Remote spaces:** files are read on that machine and are read-only (Herdr's `writeTextFile` writes only to this computer). There's no watch there, so the tree, marks and open files refresh every 10 s, and Changed by agents stays empty. New files and folders still work there.
- **Limits:** files over 400 KB are shown cut and read-only, and binary files say so. Diff compares the file on disk with HEAD, not your unsaved text. Rename and delete are files and folders only, one at a time, with no undo inside the panel (deleted things are in the Trash).

## Built from

- `mods/code-control/main.js`: the view. It lists folders and creates new ones with `sh`, reads files with `readTextFile`, saves with `writeTextFile`, and runs `git status`, `git diff HEAD`, `git grep` (or `grep -r` outside git), `git check-ignore`, `git branch` and `git rev-parse`.
- Herdr's `EditorState` and `Editor` for the code, colored from `theme()`; `InputState` and `Input` for the search, find, replace and name fields.
- Place it in a layout's side panel stack, e.g. `{"id":"code","type":"block","content":{"mod":"code-control"}}` in `panel-body`. The `tabs-graph` toolbar from this repo's `git-control` layout then shows a **Code** button. The command palette's **Code** opens it as a full tab.

## Watch out

- **Reads and writes files outside its folder:** the focused repo's files and git state, on the space's machine. It writes only when you save, create, rename or delete a file or folder; a delete goes to the Trash unless the machine has none and you confirm again. Nothing leaves the machine.
- Agent credit is a guess from who was working, as above.

## Done when

- `herdr-app check` passes for `code-control`.
- With a terminal in a git repo focused, the panel shows the repo's tree with git marks, and its name and branch.
- Clicking a file opens it in a tab with syntax highlighting; Diff shows its changes against HEAD.
- Typing marks the tab ●; Cmd-S saves it and the ● goes away. If an agent changed the file first, the conflict banner shows instead of overwriting.
- Closing an unsaved tab asks first; reloading the mod brings the draft back.
- Renaming an open file keeps its tab (with a new language for a new extension); renaming onto an existing name says so. Delete moves the file or folder to the Trash and closes its tabs.
- When an agent edits a file, it appears in Changed by agents within a second or two, an open tab of it reloads, and with Follow on it opens.
- Cmd-F in an open file finds and steps through matches; typing in Search in files lists matching lines, and clicking one opens the file at that match.
- Palette → **Code** opens it as a full-width tab with the explorer beside the editor.
