# Git control

Herdr's main window with one **Git control** panel on the right that holds everything git for the focused terminal's repo: a commit graph, a GitHub-style pull request list with previews, and a branch switcher. One toolbar button opens it, and it follows the space you are in.

![Git control](preview.png)

## What you see

- **Tab bar (top, 42 px):** Herdr's pill tabs, then on the right `+`, **Files**, **Changes**, **Git control**, and a sync button (`0↓ 0↑`, behind/ahead of upstream). The sync button only shows when the focused folder is a git repo.
- **Git control panel (right, 368 px, resizable 280–900):** a 36 px tab strip with three equal tabs, **Graph**, **Pull requests**, and a third tab labelled with the current branch name (e.g. `homepage-mobile-improvement`). When the repo comes from another terminal in the space, the tab reads `repo: branch`; with no repo at all it reads **No repo in this space**. The active tab is `selected` with semibold text.
- **Graph:** the commit graph from the third-party `git-graph` mod.
- **Pull requests:** like GitHub's list. A header with **Pull requests**, refresh, and a green (`#238636`) **New pull request** button. Below it, **Open N** / **Closed N** tabs with real totals. Each row has:
  - a state icon: green open, grey draft, purple merged, red closed
  - the title in semibold, with labels in their GitHub colors
  - a detail line: `#319 · author opened last week · Review required · ✓ 3/3`
  - on the right, the comment count and the author's avatar
  The current branch's PR gets a **your branch** tag. With no PR for the branch, a strip at the top says so and offers **Create**.
- **PR detail** (click a row): back arrow, title, Open/Draft/Merged/Closed badge, `base ← head`, `+adds −dels`, files and comments, conflicts, review state, labels, checks (✓ ✕ ●, each clickable), reviewers, description (Markdown), and changed files.
- **Branches:** the branch-picker. A filter box (Enter to checkout), the current branch with Pull/Push, then every branch, most recent first, with "current" / "previous" / relative dates. Also **Create new branch…** and **Create new branch from…**.

## How it behaves

- **Which repo:** the focused terminal's repo. If that terminal isn't in a repo, it uses another terminal of the same space that is. If none is, it uses the repo this space last had. A space never borrows another space's repo. Switching panes, tabs or spaces updates everything at once.
- **Opening it:** the **Git control** button toggles the panel. `cmd-g` opens it on Graph and `cmd-shift-b` on Branches (see `keys.json`). Pressing the same one again while that tab shows closes the panel. Herdr remembers per space which side panel was open.
- **PRs:** the list and the open preview re-read GitHub every 60 s while the window is visible. **New pull request** and **Create** run `gh pr create --web`. Clicking a check opens its run, and the external icon opens the PR on GitHub.
- **Sync:** the toolbar button fetches every 3 min and runs a pull and push (or publish) when clicked. It shows a toast with the result.
- **Avatars** download once to `mods/github-pr/.avatars/`, a hidden folder, so saving there doesn't reload the mod. Until an avatar arrives, the author's initial shows instead.

## Built from

- `layouts/git-control.json`: a clone of Herdr's `main`. The `tabs` block uses the `tabs-graph` mod. The `panel` → `panel-body` stack holds `files`, `changes` and a `git` column: a `git-tabs` block (`git-control` mod, 36 px) above a `git-stack` stack whose children are `graph` (`git-graph`), `pr` (`github-pr`) and `branches` (`branch-picker`).
- `mods/git-control`: the tab strip. It runs `layout.select {stack: "git-stack", child}`. It also works out the space's repo and publishes it as shared `git.current` (`{space, cwd, branch, on, live, focused}`), remembering each space's repo in shared `git.repos`.
- `mods/github-pr`: `gh pr list|view --json …`, plus `gh api graphql` for the Open/Closed totals, and `curl` for avatars.
- `mods/branch-picker`: `git for-each-ref`, `checkout`, `switch -c`, and status plus sync via its `sync.js`.
- `mods/tabs-graph`: a clone of Herdr's `tabs` with the panel buttons and sync button. Its `git-sync.js` is a copy of `branch-picker/sync.js`, because mods can't import across folders.
- **Needs** [`rabeeh-ta/herdr-git-graph`](https://github.com/rabeeh-ta/herdr-git-graph) (MIT) installed as `mods/git-graph` for the Graph tab and its `icons/graph.svg`. Install it from herdr.dev/mods first.
- Uses Herdr's shipped icons from `workspace-chrome`, `files`, `changes` and `pane`.

## Watch out

- **Runs programs and uses the network:** `git`, `gh` (must be logged in), and `curl` to github.com for avatars. On a remote space, they run on that machine.
- **Shipped layouts are read-only.** Use this as its own layout (`git-control`). Don't paste it into `main`: Herdr restores `main` on start and moves your edit to `main-edited`.
- **Visibility check:** a panel inside `git-stack` must test both `panel-body.active === "git"` and `git-stack.active === <its id>`. branch-picker only loads while it can be seen, so getting this wrong leaves it empty.
- **Avoid loops:** call `setShared` from `render` only when the value changed, or every mod re-renders forever.
- `gh pr view --json files` returns at most 100 files, so the detail says "100 of N".
- Agents such as Claude Code often don't report a folder. That's why the per-space fallback exists.
- If `panel-body` has a `figma` or `code` child, the toolbar also shows a **Figma** or **Code** button (see the `figma` and `code` mods in this repo).

## Done when

- `herdr-app check` passes for `git-control`, `github-pr`, `branch-picker` and `tabs-graph`.
- In a space whose terminal is in a GitHub repo, **Git control** opens the panel. The third tab shows the branch name. Pull requests shows the real Open/Closed totals, labels in color, and avatars after a moment.
- Clicking a PR shows its checks and description, and the back arrow returns to the list.
- Branches lists the repo's branches, and Enter on a filtered branch checks it out, updating the tab label within seconds.
- In a space with no repo, the tab reads **No repo in this space** and Branches shows "Not a git repository", with no branch or Push/Pull left over from the previous space.
