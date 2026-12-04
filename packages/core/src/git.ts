import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Git for the workspace: what changed, a diff to read, commit, branch, and the way back. Runs the
 * installed `git` with an argument list (never a shell), only inside the workspace's repository.
 */

export type DiffOp = " " | "-" | "+" | "…";
export interface GitDiffLine {
  op: DiffOp;
  text: string;
}

export interface GitFile {
  path: string;
  /** Short status: M modified, A added, D deleted, R renamed, ? new and untracked, U conflicted. */
  status: "M" | "A" | "D" | "R" | "?" | "U";
  staged: boolean;
  unstaged: boolean;
  from?: string;
}

export interface GitCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
  /** Not on any remote branch yet, so it can still be taken back. */
  local: boolean;
}

export interface GitState {
  /** false when the folder is not inside a git repository (or git is not installed). */
  repo: boolean;
  installed: boolean;
  root?: string;
  branch?: string;
  detached?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  branches: string[];
  log: GitCommit[];
}

export class GitError extends Error {}

const run = (cwd: string, args: string[], o: { input?: string; ok?: number[] } = {}): Promise<string> =>
  new Promise((resolve, reject) => {
    const p = execFile(
      "git",
      ["-c", "core.quotepath=off", "-c", "color.ui=never", ...args],
      { cwd, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = (err as { code?: number | string }).code;
        if (typeof code === "number" && o.ok?.includes(code)) return resolve(stdout);
        if (code === "ENOENT") return reject(new GitError("Git is not installed. Install it from git-scm.com to see and commit changes."));
        reject(new GitError((stderr || stdout || (err as Error).message).trim().split("\n").slice(0, 6).join("\n")));
      },
    );
    if (o.input !== undefined) p.stdin?.end(o.input);
  });

const BAD_NAME = /^@$|^-|\.\.|[\s~^:?*[\\]|@\{|\/\/|\.lock$|\/$|^\/|\.$/;
export function checkBranchName(name: string): string {
  const n = name.trim();
  if (!n || n.length > 120 || BAD_NAME.test(n)) throw new GitError(`"${name}" is not a usable branch name. Use letters, numbers, dashes and slashes.`);
  return n;
}

/** The repository root for a folder, or undefined when it is not in one. */
export async function repoRoot(cwd: string): Promise<{ root?: string; installed: boolean }> {
  try {
    return { root: path.resolve((await run(cwd, ["rev-parse", "--show-toplevel"])).trim()), installed: true };
  } catch (e) {
    return { installed: !/not installed/.test((e as Error).message) };
  }
}

/** Splits `git status --porcelain=v1 -z -b` output into the branch line and file entries. */
export function parseStatus(out: string): { head: string; files: GitFile[] } {
  const parts = out.split("\0");
  const head = parts.shift() ?? "";
  const files: GitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0];
    const y = e[1];
    const file = e.slice(3);
    let from: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") from = parts[++i];
    const untracked = x === "?";
    const conflict = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    const code = conflict ? "U" : untracked ? "?" : [x, y].find((c) => c !== " " && c !== ".") ?? "M";
    files.push({
      path: file,
      status: (["M", "A", "D", "R", "?", "U"].includes(code) ? code : code === "C" ? "A" : "M") as GitFile["status"],
      staged: !untracked && x !== " ",
      unstaged: untracked || y !== " ",
      ...(from ? { from } : {}),
    });
  }
  return { head, files };
}

export async function gitState(cwd: string): Promise<GitState> {
  const { root, installed } = await repoRoot(cwd);
  if (!root) return { repo: false, installed, files: [], branches: [], log: [] };
  const st = parseStatus(await run(root, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"]));
  const head = st.head.replace(/^## /, "");
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  const m = head.match(/^(.*?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/);
  if (/^HEAD \(no branch\)/.test(head)) detached = true;
  else if (/^No commits yet on /.test(head)) branch = head.replace(/^No commits yet on /, "");
  else if (m) {
    branch = m[1];
    upstream = m[2];
    ahead = Number(m[3]?.match(/ahead (\d+)/)?.[1] ?? 0);
    behind = Number(m[3]?.match(/behind (\d+)/)?.[1] ?? 0);
  }
  const branches = (await run(root, ["branch", "--format=%(refname:short)"]).catch(() => "")).split("\n").map((b) => b.trim()).filter(Boolean);
  let log: GitCommit[] = [];
  try {
    const raw = await run(root, ["log", "-n", "15", "--format=%H%x1f%s%x1f%an%x1f%aI%x1e"]);
    const unpushed = new Set((await run(root, ["rev-list", "-n", "15", "HEAD", "--not", "--remotes"]).catch(() => "")).split("\n").filter(Boolean));
    log = raw
      .split("\x1e")
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const [hash, subject, author, date] = r.split("\x1f");
        return { hash, subject, author, date, local: unpushed.has(hash) };
      });
  } catch {
    /* no commits yet */
  }
  return { repo: true, installed, root, branch, detached, upstream, ahead, behind, files: st.files, branches, log };
}

/** Parses unified diff text into lines for display: hunk headers become gap rows. Binary files get one note. */
export function parseDiff(text: string, max = 4000): { lines: GitDiffLine[]; truncated: boolean } {
  const lines: GitDiffLine[] = [];
  let inHunk = false;
  for (const l of text.replace(/\r\n/g, "\n").split("\n")) {
    if (l.startsWith("diff --git")) {
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (l.startsWith("@@")) inHunk = true;
      else {
        if (/^Binary files .* differ$/.test(l) || l.startsWith("GIT binary patch")) lines.push({ op: "…", text: "Binary file changed" });
        continue;
      }
    }
    if (l.startsWith("@@")) lines.push({ op: "…", text: l.replace(/^@@ .*? @@ ?/, "") || l.slice(0, l.indexOf("@@", 2) + 2) });
    else if (l.startsWith("\\")) continue;
    else if (l[0] === "+" || l[0] === "-" || l[0] === " ") lines.push({ op: l[0] as DiffOp, text: l.slice(1) });
    if (lines.length >= max) return { lines, truncated: true };
  }
  return { lines, truncated: false };
}

/** Keeps a path inside the repository and returns it relative to the root, with forward slashes. */
function inside(root: string, p: string): string {
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new GitError(`${p} is outside the repository.`);
  return rel.split(path.sep).join("/");
}

async function need(cwd: string): Promise<string> {
  const { root, installed } = await repoRoot(cwd);
  if (!root) throw new GitError(installed ? "This folder is not a git repository yet." : "Git is not installed. Install it from git-scm.com.");
  return root;
}

/** The diff of one file against the last commit (staged and unstaged together), or of all files. */
export async function gitDiff(cwd: string, file?: string): Promise<{ lines: GitDiffLine[]; truncated: boolean; text: string }> {
  const root = await need(cwd);
  const hasHead = await run(root, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
  const rel = file ? inside(root, file) : undefined;
  let text = "";
  const tracked = rel ? (await run(root, ["ls-files", "--error-unmatch", "--", rel]).then(() => true, () => false)) : true;
  if (rel && !tracked) {
    // A new file: every line is an addition.
    const abs = path.join(root, rel);
    const buf = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : Buffer.alloc(0);
    if (buf.includes(0)) return { lines: [{ op: "…", text: "Binary file changed" }], truncated: false, text: "" };
    const body = buf.toString("utf8").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    text = `@@ -0,0 +1,${body.length} @@\n${buf.length ? body.map((l) => "+" + l).join("\n") : ""}`;
  } else {
    text = await run(root, ["diff", "--no-ext-diff", "--no-renames", "-U3", ...(hasHead ? ["HEAD"] : ["--cached"]), ...(rel ? ["--", rel] : [])]);
    if (!rel) {
      // New files count as part of "everything", so a review sees them too.
      const fresh = (await run(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean).slice(0, 40);
      for (const f of fresh) {
        const abs = path.join(root, f);
        const buf = fs.statSync(abs).size < 200_000 ? fs.readFileSync(abs) : undefined;
        if (!buf || buf.includes(0)) continue;
        const body = buf.toString("utf8").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
        text += `diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${body.length} @@\n${body.map((l) => "+" + l).join("\n")}\n`;
      }
    }
  }
  return { ...parseDiff(text), text };
}

/** Commits the chosen files (all changes when none are named). Returns the new commit's short hash. */
export async function gitCommit(cwd: string, message: string, paths?: string[]): Promise<{ hash: string }> {
  const root = await need(cwd);
  const msg = message.trim();
  if (!msg) throw new GitError("Write a short message saying what changed.");
  const rel = paths?.length ? paths.map((p) => inside(root, p)) : undefined;
  await run(root, ["add", "-A", ...(rel ? ["--", ...rel] : [])]);
  const staged = (await run(root, ["diff", "--cached", "--name-only", "-z", ...(rel ? ["--", ...rel] : [])])).split("\0").filter(Boolean);
  if (!staged.length) throw new GitError("Nothing to commit.");
  try {
    await run(root, ["commit", "-m", msg, ...(rel ? ["--", ...rel] : [])]);
  } catch (e) {
    const m = (e as Error).message;
    if (/user\.(name|email)|empty ident|tell me who you are/i.test(m)) throw new GitError('Git does not know who you are yet. Run: git config --global user.name "Your Name" and git config --global user.email you@example.com');
    throw e;
  }
  return { hash: (await run(root, ["rev-parse", "--short", "HEAD"])).trim() };
}

export async function gitInit(cwd: string): Promise<void> {
  if ((await repoRoot(cwd)).root) throw new GitError("This folder is already tracked by git.");
  await run(cwd, ["init"]);
}

export async function gitBranch(cwd: string, name: string): Promise<void> {
  const root = await need(cwd);
  await run(root, ["checkout", "-b", checkBranchName(name)]);
}

export async function gitSwitch(cwd: string, name: string): Promise<void> {
  const root = await need(cwd);
  const n = checkBranchName(name);
  await run(root, ["checkout", n, "--"]);
}

/** Puts one file back as it was at the last commit; a new file is deleted. */
export async function gitDiscard(cwd: string, file: string): Promise<"restored" | "deleted"> {
  const root = await need(cwd);
  const rel = inside(root, file);
  const hasHead = await run(root, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
  // In the last commit: put it back. Staged as new but never committed: unstage it and delete it, like an untracked file.
  const committed = hasHead && (await run(root, ["cat-file", "-e", `HEAD:${rel}`]).then(() => true, () => false));
  if (committed) {
    await run(root, ["checkout", "HEAD", "--", rel]);
    return "restored";
  }
  const staged = await run(root, ["ls-files", "--error-unmatch", "--", rel]).then(() => true, () => false);
  if (staged) await run(root, ["rm", "-f", "--cached", "--", rel]);
  fs.rmSync(path.join(root, rel), { force: true });
  return "deleted";
}

/** Takes back the latest commit but keeps its changes (soft reset). Only for a commit that is not on a remote yet. */
export async function gitUndoCommit(cwd: string): Promise<{ subject: string }> {
  const root = await need(cwd);
  const state = await gitState(root);
  const top = state.log[0];
  if (!top) throw new GitError("There is no commit to undo.");
  if (!top.local) throw new GitError("That commit has already been pushed, so it cannot be taken back here.");
  const parent = await run(root, ["rev-parse", "--verify", "-q", "HEAD~1"]).then(() => true, () => false);
  if (!parent) throw new GitError("That is the first commit; there is nothing before it to go back to.");
  await run(root, ["reset", "--soft", "HEAD~1"]);
  return { subject: top.subject };
}
