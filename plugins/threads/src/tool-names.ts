const codexSpelling = 'notrecode/'

export class ToolNames {
  /** The kernel's name of a tool Codex calls through NOTREcode's MCP server (`notrecode/agents.send`): its view and card are under that name. */
  static readonly kernel = (tool: string): string => (tool.startsWith(codexSpelling) ? tool.slice(codexSpelling.length) : tool)
}
