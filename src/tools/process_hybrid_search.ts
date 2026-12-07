import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { regHybridSearchTool } from '../_shared/hybrid_search.js';

export function regProcessSearchTool(server: McpServer, bearerKey?: string): void {
  regHybridSearchTool(
    server,
    {
      name: 'Search_Processes_Tool',
      description: 'Search LCA processes data.',
      endpoint: 'process_hybrid_search',
    },
    bearerKey,
  );
}
