import type { Harness, Session } from "@enclave/core";
import * as ui from "./ui.js";

/**
 * `/project` in a chat: show projects, move this chat into one, or take it out.
 *   (none)         the current project and the list
 *   <name|id>      this chat belongs to that project from now on (its instructions, files and memory apply)
 *   off            this chat is in no project
 * Returns the lines to print; changes `session.project` (the caller saves the session).
 */
export function projectLines(harness: Harness, session: Session, args: string[]): string[] {
  const list = harness.projects.list();
  const arg = args.join(" ").trim();
  const out: string[] = [];
  if (arg === "off") {
    delete session.project;
    out.push(ui.mute("This chat is in no project now."));
  } else if (arg) {
    const p = list.find((x) => x.id === arg || x.name.toLowerCase() === arg.toLowerCase());
    if (!p) return [ui.red(`No project "${arg}".`), ...(list.length ? [ui.mute(`Projects: ${list.map((x) => x.name).join(", ")}`)] : [ui.mute('Make one: enclave projects new "Acme rebrand"')])];
    session.project = p.id;
    out.push(`${ui.blue("■")} This chat is in ${ui.bold(p.name)}: its instructions, ${p.files} file${p.files === 1 ? "" : "s"} and ${p.memories} remembered fact${p.memories === 1 ? "" : "s"} apply.`);
    if (p.folder && p.folder.toLowerCase() !== harness.workspace.toLowerCase())
      out.push(ui.amber(`Its working folder is ${p.folder}, but this session is in ${harness.workspace}. Start with: enclave --project ${p.id}`));
  }
  const cur = session.project ? list.find((x) => x.id === session.project) : undefined;
  if (!arg) out.push(cur ? `In project ${ui.bold(cur.name)}${cur.folder ? ui.mute(` · ${cur.folder}`) : ""}` : ui.mute("This chat is in no project."));
  if (!arg) for (const p of list) out.push(` ${p.id === session.project ? ui.ink("■") : " "} ${ui.pad(p.name, 26)} ${ui.mute(`${p.files} files · ${p.memories} facts${p.folder ? " · " + ui.short(p.folder, 28) : ""}`)}`);
  if (!arg && !list.length) out.push(ui.mute('None yet. Make one: enclave projects new "Acme rebrand" --folder ~/clients/acme'));
  return out;
}
