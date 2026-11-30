import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig, ToolPolicy } from "../template.js";
import type { Tool } from "./builtin.js";

export interface McpToolInfo {
  name: string;
  description: string;
}

/** The name the model sees for a server's tool. */
export const mcpToolName = (server: string, tool: string) => `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

const CONNECT_MS = 20_000;
const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });

function makeTransport(cfg: McpServerConfig) {
  return cfg.url
    ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers } })
    : new StdioClientTransport({ command: cfg.command!, args: cfg.args ?? [], env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) } });
}

/** Tries a server once without keeping it: connects, lists its tools, disconnects. Throws a readable error. */
export async function testMcpServer(cfg: McpServerConfig): Promise<McpToolInfo[]> {
  if (!cfg.url && !cfg.command) throw new Error("Give a command to run or an address (https://…).");
  const client = new Client({ name: "enclave-harness", version: "0.1.0" });
  try {
    await withTimeout(client.connect(makeTransport(cfg)), CONNECT_MS, "Connecting");
    const { tools } = await withTimeout(client.listTools(), CONNECT_MS, "Listing tools");
    return tools.map((t) => ({ name: t.name, description: t.description ?? "" }));
  } catch (e) {
    const m = (e as Error).message;
    // A program that is not installed fails as ENOENT, or on Windows as a connection that closed at once.
    if (cfg.command && (/ENOENT/.test(m) || /Connection closed/i.test(m))) throw new Error(`Could not start "${cfg.command}". Is it installed? (${m})`);
    throw new Error(m);
  } finally {
    await client.close().catch(() => {});
  }
}

export interface McpTool extends Tool {
  server: string;
  policy: ToolPolicy;
}

/** Connects to the template's MCP servers and exposes their tools as `server__tool`. */
export class McpManager {
  private clients = new Map<string, Client>();
  readonly errors: Record<string, string> = {};
  /** What each connected server offers, by server name. */
  readonly offered: Record<string, McpToolInfo[]> = {};

  async connect(servers: Record<string, McpServerConfig>): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    await Promise.all(
      Object.entries(servers).map(async ([name, cfg]) => {
        if (cfg.disabled) return;
        const client = new Client({ name: "enclave-harness", version: "0.1.0" });
        try {
          await withTimeout(client.connect(makeTransport(cfg)), CONNECT_MS, "Connecting");
          this.clients.set(name, client);
          const { tools: list } = await withTimeout(client.listTools(), CONNECT_MS, "Listing tools");
          this.offered[name] = list.map((t) => ({ name: t.name, description: t.description ?? "" }));
          for (const t of list) {
            tools.push({
              server: name,
              policy: cfg.tools?.[t.name] ?? cfg.policy ?? "ask",
              spec: {
                name: mcpToolName(name, t.name),
                description: t.description ?? "",
                inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object" },
              },
              run: async (input) => {
                const res = await client.callTool({ name: t.name, arguments: input });
                const parts = (res.content as any[]) ?? [];
                const text = parts.map((p) => (p.type === "text" ? p.text : JSON.stringify(p))).join("\n");
                if (res.isError) throw new Error(text || "MCP tool error");
                return text;
              },
            });
          }
        } catch (e) {
          this.errors[name] = (e as Error).message;
          await client.close().catch(() => {});
        }
      }),
    );
    return tools;
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})));
    this.clients.clear();
  }
}

/**
 * Serves tools over MCP on stdin/stdout, so another MCP client (Claude Desktop, an IDE) can use
 * the built-in connectors: `enclave mcp serve email`.
 */
export async function serveToolsOverStdio(name: string, tools: Tool[], workspace: string): Promise<void> {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const server = new Server({ name: `enclave-${name}`, version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.spec.name, description: t.spec.description, inputSchema: t.spec.inputSchema as { type: "object" } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = tools.find((x) => x.spec.name === req.params.name);
    if (!t) return { content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }], isError: true };
    try {
      return { content: [{ type: "text", text: await t.run((req.params.arguments ?? {}) as Record<string, unknown>, { workspace }) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}
