import type { Harness } from "@enclave/core";
import * as ui from "./ui.js";

/**
 * `enclave memory` and `/memory`: view and edit what the assistant remembers.
 *   (none)             list what applies here (global facts + this folder's)
 *   add [--folder] t   remember a fact, for every chat or just this folder
 *   edit <n> <text>    change fact n          move <n> global|folder
 *   remove <n|text>    forget it              clear   forget everything
 *   auto on|off        let the assistant pick up facts from chats by itself
 * Returns the lines to print.
 */
export function memoryLines(harness: Harness, args: string[], setAuto?: (on: boolean) => void): string[] {
  const mem = harness.memory;
  const [sub, ...rest] = args;
  const here = () => mem.list(harness.workspace);
  const pick = (s: string) => {
    const e = here()[Number(s) - 1];
    if (!e) throw new Error(`no memory number ${s}`);
    return e;
  };
  const out: string[] = [];
  try {
    if (sub === "add") {
      const folder = rest[0] === "--folder" || rest[0] === "-f";
      mem.add((folder ? rest.slice(1) : rest).join(" "), { scope: folder ? "folder" : "global", folder: harness.workspace, source: "user" });
    } else if (sub === "edit" && rest[0]) mem.update(pick(rest[0]).id, { text: rest.slice(1).join(" ") });
    else if (sub === "move" && rest[0]) mem.update(pick(rest[0]).id, { scope: rest[1] === "folder" ? "folder" : "global", folder: harness.workspace });
    else if (sub === "remove" && rest.length) mem.remove(/^\d+$/.test(rest[0]) ? pick(rest[0]).id : rest.join(" "));
    else if (sub === "clear") mem.clear();
    else if (sub === "auto" && (rest[0] === "on" || rest[0] === "off")) {
      harness.memoryAuto = rest[0] === "on";
      setAuto?.(harness.memoryAuto);
    } else if (sub && !["list", "show"].includes(sub)) out.push(ui.red(`unknown: memory ${sub}  (add, edit, move, remove, clear, auto)`));
  } catch (e) {
    out.push(ui.red((e as Error).message));
  }
  const list = here();
  if (!list.length) out.push(ui.mute(" Nothing saved yet. Add one with: memory add <fact>"));
  list.forEach((e, i) =>
    out.push(` ${ui.mute(String(i + 1).padStart(2))} ${ui.ink("■")} ${e.text}  ${ui.mute(e.scope === "folder" ? "this folder" : "everywhere")}${e.source === "learned" ? ui.amber(" · learned") : ""}`),
  );
  out.push(ui.mute(`\n learning from chats: ${harness.memoryAuto ? "on" : "off"}  ·  ${mem.file}`));
  return out;
}
