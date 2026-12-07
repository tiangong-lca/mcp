import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LCA_CALCULATION_GUIDANCE } from '../_shared/openlca.js';

export function regOpenLcaResources(server: McpServer) {
  server.resource('Guidence for LCA calculation', `resource://openlca`, (_request) => {
    return {
      contents: [
        {
          uri: 'resource://openlca',
          mimeType: 'text/plain',
          text: LCA_CALCULATION_GUIDANCE,
        },
      ],
    };
  });
}
