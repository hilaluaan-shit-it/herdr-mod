// Git status + sync. Copy of mods/branch-picker/sync.js (mods cannot import across folders); keep both in step.
import { exec } from "herdr";

const git = (cwd, on, args, timeout = 30000) => exec("git", args, { cwd, on, timeout });

// { branch, dirty, upstream, ahead, behind, remote } or null when not a repo / detached.
export async function gitStatus(cwd, on) {
  if (!cwd) return null;
  try {
    const b = await git(cwd, on, ["branch", "--show-current"]);
    if (b.code !== 0 || !b.stdout.trim()) return null;
    const branch = b.stdout.trim();
    const [st, up, remotes] = await Promise.all([
      git(cwd, on, ["--no-optional-locks", "status", "--porcelain", "-uall"]),
      git(cwd, on, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
      git(cwd, on, ["remote"]),
    ]);
    const list = remotes.stdout.split("\n").filter(Boolean);
    const remote = list.includes("origin") ? "origin" : list[0] ?? null;
    const out = { branch, dirty: st.stdout.trim().length > 0, upstream: null, ahead: 0, behind: 0, remote };
    if (up.code === 0 && up.stdout.trim()) {
      out.upstream = up.stdout.trim();
      const c = await git(cwd, on, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
      const [ahead, behind] = c.stdout.trim().split(/\s+/).map(Number);
      out.ahead = ahead || 0;
      out.behind = behind || 0;
    }
    return out;
  } catch {
    return null;
  }
}

export function fetch(cwd, on) {
  return git(cwd, on, ["fetch", "--quiet", "--prune"], 120000).catch(() => null);
}

async function step(cwd, on, args) {
  const r = await git(cwd, on, args, 300000).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim());
}

// What the sync button does, like VS Code: publish when there's no upstream,
// otherwise pull (fast-forward only) then push. Returns a short message; throws on failure.
export async function sync(cwd, on, st, what = "sync") {
  if (!st) throw new Error("Not on a branch.");
  if (!st.upstream) {
    if (!st.remote) throw new Error("This repo has no remote to publish to.");
    await step(cwd, on, ["push", "-u", st.remote, st.branch]);
    return `Published ${st.branch} to ${st.remote}`;
  }
  const done = [];
  if (what !== "push") {
    await step(cwd, on, ["pull", "--ff-only"]);
    done.push("pulled");
  }
  if (what !== "pull" && (what === "push" || st.ahead > 0 || done.length)) {
    await step(cwd, on, ["push"]);
    done.push("pushed");
  }
  return `${st.branch}: ${done.join(" and ") || "up to date"}`;
}

// "12↑ 0↓" style label pieces.
export function syncLabel(st) {
  if (!st) return "";
  if (!st.upstream) return "Publish";
  return `${st.behind}↓ ${st.ahead}↑`;
}
