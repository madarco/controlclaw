import type { RegisteredTool } from "@mcp-b/webmcp-types";

export type ToolDescriptor = Pick<
  RegisteredTool,
  "name" | "title" | "description" | "inputSchema"
> & {
  annotations?: RegisteredTool["annotations"] & { consequentialHint?: boolean };
};

/** Explicit projection excludes window, execution functions and runtime internals. */
export function toolDescriptor(tool: ToolDescriptor): ToolDescriptor {
  let inputSchema = tool.inputSchema;
  if (typeof inputSchema === "string") {
    try {
      inputSchema = JSON.parse(inputSchema);
    } catch {
      /* Preserve older malformed schemas as text. */
    }
  }
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(tool.annotations
      ? {
          annotations: {
            readOnlyHint: tool.annotations.readOnlyHint,
            consequentialHint: tool.annotations.consequentialHint,
            untrustedContentHint: tool.annotations.untrustedContentHint,
          },
        }
      : {}),
  };
}

const areas: Record<string, string> = {
  agentmail: "AgentMail",
  auth: "Authentication",
  change: "Confirmation",
  console: "Console",
  drive: "Drive folders",
  egress: "Internet rules",
  exit: "Internet exit",
  home: "Home page",
  kill_switch: "Kill switch",
  models: "AI models",
  orgs: "Organizations",
  web_search: "Web search",
  content_rules: "Content rules",
  logins: "Website logins",
  usage: "Usage",
};
export function toolArea(name: string) {
  const prefix =
    ["kill_switch", "web_search", "content_rules"].find((area) => name.startsWith(`${area}_`)) ??
    name.split("_")[0];
  return areas[prefix] ?? prefix.charAt(0).toUpperCase() + prefix.slice(1);
}

export function groupTools(tools: ToolDescriptor[], search: string) {
  const query = search.trim().toLowerCase();
  const groups = new Map<string, ToolDescriptor[]>();
  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const area = toolArea(tool.name);
    if (
      !`${area} ${tool.name} ${tool.description}`.toLowerCase().includes(query)
    )
      continue;
    groups.set(area, [...(groups.get(area) ?? []), tool]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

export function toolIsReadOnly(tool: ToolDescriptor) {
  return (
    tool.annotations?.readOnlyHint === true &&
    tool.annotations?.consequentialHint !== true
  );
}
