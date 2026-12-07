import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { regHybridSearchTool } from '../_shared/hybrid_search.js';

export function regFlowSearchTool(server: McpServer, bearerKey?: string): void {
  regHybridSearchTool(
    server,
    {
      name: 'Search_Flows_Tool',
      description: 'Search LCA flows data.',
      endpoint: 'flow_hybrid_search',
    },
    bearerKey,
  );
}
