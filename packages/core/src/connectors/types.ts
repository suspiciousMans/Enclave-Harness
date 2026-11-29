import type { ToolPolicy } from "../template.js";
import type { Tool } from "../tools/builtin.js";

/** A built-in connector tool and the approval it starts with (reading allows, writing asks). */
export interface ConnectorTool extends Tool {
  policy: ToolPolicy;
}
