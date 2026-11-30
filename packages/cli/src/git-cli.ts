import { gitBranch, gitCommit, gitDiff, gitDiscard, gitInit, gitState, gitSwitch, gitUndoCommit, type GitDiffLine, type Harness } from "@enclave/core";
import * as ui from "./ui.js";

export const GIT_HELP = `  enclave git                         What changed in the folder, the branch, recent commits
  enclave git diff [file]             Read the changes (new files too)
  enclave git commit ["message"] [files…]   Commit all or some files; no message = the model writes one
  enclave git review                  The model reads the changes and flags problems
  enclave git branch <name> | switch <name> | undo | discard <file> | init`;

const MARK: Record<string, string> = { M: "~", A: "+", D: "-", R: "→", "?": "?", U: "!" };

export function diffLines(lines: GitDiffLine[], max = 200): string[] {
  const out = lines.slice(0, max).map((l) => (l.op === "+" ? ui.green(`+ ${l.text}`) : l.op === "-" ? ui.red(`- ${l.text}`) : l.op === "…" ? ui.mute(`⋯ ${l.text}`) : `  ${ui.mute(l.text)}`));
  if (lines.length > max) out.push(ui.mute(`⋯ ${lines.length - max} more lines`));
  return out;
}

/** `enclave git …` and `/git …`: returns the lines to print. Errors come back as red lines, not exceptions. */
export async function gitLines(harness: Harness, args: string[]): Promise<string[]> {
  const ws = harness.workspace;
  const [sub, ...rest] = args;
  try {
    if (sub === "init") await gitInit(ws);
    else if (sub === "branch" && rest[0]) await gitBranch(ws, rest[0]);
    else if (sub === "switch" && rest[0]) await gitSwitch(ws, rest[0]);
    else if (sub === "discard" && rest[0]) return [ui.mute(` ${await gitDiscard(ws, rest[0])} ${rest[0]}`)];
    else if (sub === "undo") return [ui.mute(` Took back "${(await gitUndoCommit(ws)).subject}". Its changes are still in the folder.`)];
    else if (sub === "diff") return diffLines((await gitDiff(ws, rest[0])).lines, 400);
    else if (sub === "review") {
      const d = await gitDiff(ws);
      if (!d.text.trim()) return [ui.mute(" There are no changes to review.")];
      return (await harness.reviewDiff(d.text)).split("\n");
    } else if (sub === "commit") {
      // The first argument is the message when it has a space or the rest are not files.
      let [msg, ...files] = rest;
      if (!msg) {
        const d = await gitDiff(ws);
        msg = await harness.suggestCommitMessage(d.text);
        files = [];
        if (!msg) return [ui.red(" Could not write a message. Pass one: enclave git commit \"Fix the totals\"")];
      }
      const r = await gitCommit(ws, msg, files.length ? files : undefined);
      return [`${ui.green("Committed")} ${ui.bold(r.hash)} ${msg.split("\n")[0]}`];
    } else if (sub && sub !== "status") return [ui.red(` unknown: git ${sub}`), ...GIT_HELP.split("\n").map(ui.mute)];
  } catch (e) {
    return [ui.red((e as Error).message)];
  }
  const st = await gitState(ws);
  if (!st.installed) return [ui.red(" Git is not installed. Install it from git-scm.com.")];
  if (!st.repo) return [ui.mute(" This folder is not tracked by git yet. Start with: enclave git init")];
  const out = [` ${ui.label("branch")} ${ui.bold(st.detached ? "(detached)" : st.branch ?? "?")}${st.upstream ? ui.mute(`  ${st.upstream} ↑${st.ahead} ↓${st.behind}`) : ui.mute("  no remote")}`];
  if (!st.files.length) out.push(ui.mute(" Nothing changed since the last commit."));
  for (const f of st.files) out.push(` ${ui.ink(MARK[f.status])} ${ui.pad(f.path, 50)} ${ui.mute(f.status === "?" ? "new" : f.staged && f.unstaged ? "partly staged" : f.staged ? "staged" : "changed")}`);
  if (st.log.length) {
    out.push("", ` ${ui.label("recent")}`);
    for (const c of st.log.slice(0, 6)) out.push(` ${ui.mute(c.hash.slice(0, 7))} ${ui.short(c.subject, 60)}${c.local ? ui.mute("  not pushed") : ""}`);
  }
  return out;
}
