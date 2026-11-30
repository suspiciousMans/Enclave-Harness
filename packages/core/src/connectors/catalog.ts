import type { McpServerConfig } from "../template.js";

/** One thing the person fills in to add a catalog connector. */
export interface CatalogField {
  key: string;
  label: string;
  /** Where the value goes: appended to the command, an environment variable, or an HTTP header. */
  as: "arg" | "env" | "header";
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
}

export interface CatalogEntry {
  id: string;
  name: string;
  category: "Files" | "Email and calendar" | "Databases" | "Work tools" | "Web and data";
  description: string;
  /** Standard MCP servers run with npx or uvx; the person needs Node.js (npx) or uv (uvx). */
  runner: "npx" | "uvx";
  command: string;
  args: string[];
  fields: CatalogField[];
  /** Sensible default: reading is allowed, anything that changes things asks first. */
  policy: "ask" | "allow";
  note?: string;
}

/** Well-known MCP servers, so adding one is a few fields rather than a command line. */
export const CATALOG: CatalogEntry[] = [
  { id: "filesystem", name: "Folders", category: "Files", description: "Read and write files in extra folders outside the working folder.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"], fields: [{ key: "path", label: "Folder to share", as: "arg", placeholder: "C:\\Users\\you\\Documents" }], policy: "ask" },
  { id: "gmail", name: "Gmail", category: "Email and calendar", description: "Search, read and draft Gmail messages. A community server.", runner: "npx", command: "npx", args: ["-y", "@gongrzhe/server-gmail-autoauth-mcp"], fields: [], policy: "ask", note: "First run opens a browser to sign in to Google. Needs a Google Cloud OAuth key saved as ~/.gmail-mcp/gcp-oauth.keys.json." },
  { id: "google-calendar", name: "Google Calendar", category: "Email and calendar", description: "List, create and change events. A community server.", runner: "npx", command: "npx", args: ["-y", "@cocal/google-calendar-mcp"], fields: [{ key: "GOOGLE_OAUTH_CREDENTIALS", label: "OAuth credentials file", as: "env", placeholder: "/path/to/gcp-oauth.keys.json" }], policy: "ask", note: "Needs a Google Cloud OAuth client; the first run opens a browser to sign in." },
  { id: "gdrive", name: "Google Drive", category: "Files", description: "Search and read files in Google Drive.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-gdrive"], fields: [{ key: "GDRIVE_CREDENTIALS_PATH", label: "Saved sign-in file", as: "env", placeholder: "/path/to/.gdrive-server-credentials.json", optional: true }], policy: "allow", note: "Needs a Google Cloud OAuth client; the first run opens a browser to sign in." },
  { id: "postgres", name: "PostgreSQL", category: "Databases", description: "Look at tables and run read-only queries.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"], fields: [{ key: "url", label: "Connection string", as: "arg", placeholder: "postgresql://user:pass@localhost:5432/mydb", secret: true }], policy: "allow" },
  { id: "sqlite", name: "SQLite", category: "Databases", description: "Query and analyse a SQLite database file.", runner: "uvx", command: "uvx", args: ["mcp-server-sqlite", "--db-path"], fields: [{ key: "db", label: "Database file", as: "arg", placeholder: "C:\\data\\sales.db" }], policy: "ask" },
  { id: "github", name: "GitHub", category: "Work tools", description: "Issues, pull requests, repositories and code search.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], fields: [{ key: "GITHUB_PERSONAL_ACCESS_TOKEN", label: "Personal access token", as: "env", secret: true, placeholder: "github_pat_…" }], policy: "ask" },
  { id: "slack", name: "Slack", category: "Work tools", description: "Read channels and post messages.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-slack"], fields: [{ key: "SLACK_BOT_TOKEN", label: "Bot token", as: "env", secret: true, placeholder: "xoxb-…" }, { key: "SLACK_TEAM_ID", label: "Team ID", as: "env", placeholder: "T0123456" }], policy: "ask" },
  { id: "notion", name: "Notion", category: "Work tools", description: "Search and edit pages and databases.", runner: "npx", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], fields: [{ key: "NOTION_TOKEN", label: "Integration token", as: "env", secret: true, placeholder: "ntn_…" }], policy: "ask" },
  { id: "brave-search", name: "Web search", category: "Web and data", description: "Search the web with Brave Search.", runner: "npx", command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"], fields: [{ key: "BRAVE_API_KEY", label: "Brave API key", as: "env", secret: true }], policy: "allow" },
  { id: "fetch", name: "Web pages", category: "Web and data", description: "Fetch a web page and turn it into text.", runner: "uvx", command: "uvx", args: ["mcp-server-fetch"], fields: [], policy: "allow" },
  { id: "time", name: "Time zones", category: "Web and data", description: "Current time and time zone conversion.", runner: "uvx", command: "uvx", args: ["mcp-server-time"], fields: [], policy: "allow" },
];

/** The server settings for a catalog entry and the values the person typed. */
export function fromCatalog(entry: CatalogEntry, values: Record<string, string>): McpServerConfig {
  const args = [...entry.args];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  for (const f of entry.fields) {
    const v = (values[f.key] ?? "").trim();
    if (!v) {
      if (f.optional) continue;
      throw new Error(`${f.label} is required.`);
    }
    if (f.as === "arg") args.push(v);
    else if (f.as === "env") env[f.key] = v;
    else headers[f.key] = v;
  }
  return { command: entry.command, args, ...(Object.keys(env).length ? { env } : {}), ...(Object.keys(headers).length ? { headers } : {}), policy: entry.policy, catalog: entry.id };
}
