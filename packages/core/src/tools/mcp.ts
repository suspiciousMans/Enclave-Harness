import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig, ToolPolicy } from "../template.js";
import type { Tool } from "./builtin.js";

export interface McpTool extends Tool {
  server: string;
  policy: ToolPolicy;
}

/** Connects to the template's MCP servers and exposes their tools as `server__tool`. */
export class McpManager {
  private clients = new Map<string, Client>();
  readonly errors: Record<string, string> = {};

  async connect(servers: Record<string, McpServerConfig>): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    await Promise.all(
      Object.entries(servers).map(async ([name, cfg]) => {
        try {
          const client = new Client({ name: "enclave-harness", version: "0.1.0" });
          const transport = cfg.url
            ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers } })
            : new StdioClientTransport({
                command: cfg.command!,
                args: cfg.args ?? [],
                env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
              });
          await client.connect(transport);
          this.clients.set(name, client);
          const { tools: list } = await client.listTools();
          for (const t of list) {
            tools.push({
              server: name,
              policy: cfg.tools?.[t.name] ?? cfg.policy ?? "ask",
              spec: {
                name: `${name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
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
