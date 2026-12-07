import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LCA_CALCULATION_GUIDANCE } from '../_shared/openlca.js';

async function getLcaCalculationGuidance() {
  return LCA_CALCULATION_GUIDANCE;
}

export function regLcaCalculationGuidanceTool(server: McpServer) {
  server.tool(
    'LCA_Calculation_Guidance_Tool',
    'Get the workflow, which should be followed for Life Cycle Assessment (LCA) Calculations to Obtain Life Cycle Impact Assessment (LCIA) Results',
    async () => {
      return {
        content: [
          {
            type: 'text',
            text: await getLcaCalculationGuidance(),
          },
        ],
      };
    },
  );
}
