import { CATALOG, fromCatalog, mcpToolName, readConfig, testMcpServer, writeConfig, type Harness, type McpServerConfig } from "@enclave/core";
import * as ui from "./ui.js";

export const CONNECTOR_HELP = `  enclave connectors catalog                  Ready-made MCP connectors (databases, Slack, GitHub, …)
  enclave connectors add <catalog-id|name> [--<field> value]   Add one; or --command "npx -y pkg" / --url https://…
  enclave connectors tools|test <name>        List a connector's tools; try a connection
  enclave connectors policy <name> allow|ask|deny [tool]   What the assistant may do without asking
  enclave connectors enable|disable|remove <name>`;

const POLICIES = ["allow", "ask", "deny"];
const clean = (n: string) => n.replace(/[^\w-]/g, "_");

/**
 * MCP connector management for the terminal. Returns true when the sub-command was one of these
 * (the built-in email/calendar/drive listing is handled by the caller).
 */
export async function mcpConnectorsCommand(harness: Harness, positional: string[], flags: Record<string, string | boolean>): Promise<boolean> {
  const [, sub, a, b, c] = positional;
  const cfg = readConfig();
  const save = (mcp: Record<string, McpServerConfig>) => writeConfig({ ...cfg, mcp });
  const mine = () => ({ ...(cfg.mcp ?? {}) });
  const known = (n: string) => cfg.mcp?.[n] ?? harness.template.mcp[n];
  const need = (n?: string) => {
    if (!n || !known(clean(n))) throw new Error(`no connector named "${n ?? ""}" (see: enclave connectors)`);
    return clean(n);
  };
  if (sub === "catalog") {
    console.log(ui.rule(ui.bold("Connector catalog")));
    let cat = "";
    for (const e of CATALOG) {
      if (e.category !== cat) console.log(`\n ${ui.label((cat = e.category))}`);
      const fields = e.fields.map((f) => `--${f.key}${f.optional ? "?" : ""}`).join(" ");
      console.log(` ${ui.pad(ui.bold(e.id), 16)} ${ui.pad(e.description, 62)} ${ui.mute(fields)}`);
    }
    console.log(ui.mute("\n Add one: enclave connectors add postgres --url postgresql://… · needs Node.js (npx) or uv (uvx)."));
    return true;
  }
  if (sub === "add") {
    if (!a) throw new Error("usage: enclave connectors add <catalog-id|name> [--field value]");
    const entry = CATALOG.find((e) => e.id === a);
    let conf: McpServerConfig;
    if (entry) {
      const values: Record<string, string> = {};
      for (const f of entry.fields) {
        const v = flags[f.key] ?? (f.as === "arg" && f.key === "url" ? flags.url : undefined);
        if (typeof v === "string") values[f.key] = v;
      }
      // A single positional value fills the first field: `add sqlite sales.db`.
      if (b && entry.fields[0] && !values[entry.fields[0].key]) values[entry.fields[0].key] = b;
      conf = fromCatalog(entry, values);
    } else if (typeof flags.url === "string") conf = { url: flags.url, policy: "ask" };
    else if (typeof flags.command === "string") {
      const [command, ...args] = flags.command.split(/\s+/);
      conf = { command, args, policy: "ask" };
    } else throw new Error(`"${a}" is not in the catalog. For your own: enclave connectors add ${a} --command "npx -y your-server"  or  --url https://…`);
    const name = clean(entry && b && !entry.fields.length ? b : a);
    const tools = await testMcpServer(conf).catch((e: Error) => {
      throw new Error(`Not saved: ${e.message}`);
    });
    save({ ...mine(), [name]: conf });
    console.log(`${ui.green("Added")} ${ui.bold(name)} ${ui.mute(`${tools.length} tools: ${tools.map((t) => t.name).join(", ").slice(0, 100)}`)}`);
    if (entry?.note) console.log(ui.mute(` ${entry.note}`));
    console.log(ui.mute(` Tools ask before they run (${conf.policy}); change with: enclave connectors policy ${name} allow`));
    return true;
  }
  if (sub === "remove") {
    const n = need(a);
    if (!cfg.mcp?.[n]) throw new Error("Only connectors you added can be removed. Use disable for a template's.");
    const { [n]: _x, ...rest } = mine();
    save(rest);
    console.log(`Removed ${n}.`);
    return true;
  }
  if (sub === "enable" || sub === "disable") {
    const n = need(a);
    const conf = { ...known(n) } as McpServerConfig;
    if (sub === "disable") conf.disabled = true;
    else delete conf.disabled;
    save({ ...mine(), [n]: conf });
    console.log(`${sub === "disable" ? "Disabled" : "Enabled"} ${n}.`);
    return true;
  }
  if (sub === "policy") {
    const n = need(a);
    if (!POLICIES.includes(b ?? "")) throw new Error("usage: enclave connectors policy <name> allow|ask|deny [tool]");
    const conf = { ...known(n) } as McpServerConfig;
    if (c) conf.tools = { ...(conf.tools ?? {}), [c]: b as McpServerConfig["policy"] & string };
    else (conf.policy = b as "allow" | "ask" | "deny"), delete conf.tools;
    save({ ...mine(), [n]: conf });
    console.log(`${n}${c ? `.${c}` : ""}: ${b}`);
    return true;
  }
  if ((sub === "tools" || sub === "test") && a && known(clean(a))) {
    const n = clean(a);
    const conf = known(n)!;
    try {
      const tools = await testMcpServer({ ...conf, disabled: undefined });
      console.log(`${ui.green("Connected")} ${ui.mute(`${tools.length} tool${tools.length === 1 ? "" : "s"}`)}`);
      for (const t of tools) {
        const pol = conf.tools?.[t.name] ?? conf.policy ?? "ask";
        console.log(` ${ui.pad(ui.bold(mcpToolName(n, t.name)), 34)} ${ui.pad(ui.mute(pol), 6)} ${ui.mute(t.description.split("\n")[0].slice(0, 60))}`);
      }
    } catch (e) {
      console.log(ui.red((e as Error).message));
      process.exitCode = 1;
    }
    return true;
  }
  return false;
}
