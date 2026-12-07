import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LCA_CALCULATION_GUIDANCE } from '../_shared/openlca.js';

export function regOpenLcaPrompts(server: McpServer) {
  server.prompt('openlca', `The workflow for LCA calculation`, () => {
    return {
      messages: [
        {
          role: 'assistant',
          content: {
            type: 'text',
            text: `I am an expert in Life Cycle Assessment (LCA) and use the MCP tool to perform LCA calculations.\n${LCA_CALCULATION_GUIDANCE}`,
          },
        },
      ],
    };
  });
}
