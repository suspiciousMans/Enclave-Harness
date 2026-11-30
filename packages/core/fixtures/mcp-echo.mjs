// A tiny MCP server for tests: two tools, over stdio.
import { serveToolsOverStdio } from "../dist/tools/mcp.js";
const spec = (name, description) => ({ name, description, inputSchema: { type: "object", properties: { text: { type: "string" } } } });
await serveToolsOverStdio(
  "echo",
  [
    { spec: spec("echo", "Repeat the text"), run: async (i) => String(i.text ?? "") },
    { spec: spec("wipe", "Pretend to delete things"), run: async () => "wiped" },
  ],
  process.cwd(),
);
