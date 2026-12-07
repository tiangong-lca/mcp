import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { regHybridSearchTool } from '../_shared/hybrid_search.js';

export function regLifecycleModelSearchTool(server: McpServer, bearerKey?: string): void {
  regHybridSearchTool(
    server,
    {
      name: 'Search_Life_Cycle_Models_Tool',
      description: 'Search LCA life cycle models data.',
      endpoint: 'lifecyclemodel_hybrid_search',
    },
    bearerKey,
  );
}
