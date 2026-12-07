import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import cleanObject from '../_shared/clean_object.js';
import { requireSupabaseBaseUrl, x_region } from '../_shared/config.js';
import { createRequestSignal, readBoundedText } from '../_shared/remote_fetch.js';

const SEARCH_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

const input_schema = {
  query: z.string().min(1).describe('Queries from user'),
};

async function searchLifecycleModels(
  { query }: { query: string },
  bearerKey?: string,
  signal?: AbortSignal,
): Promise<string> {
  const url = `${requireSupabaseBaseUrl()}/functions/v1/lifecyclemodel_hybrid_search`;
  const requestSignal = createRequestSignal(signal);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerKey}`,
        'x-region': x_region,
      },
      body: JSON.stringify(
        cleanObject({
          query,
        }),
      ),
      redirect: 'error',
      signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP error: ${response.status} ${response.statusText}`);
    }
    const text = await readBoundedText(
      response,
      SEARCH_RESPONSE_MAX_BYTES,
      requestSignal,
      'Search response exceeded the byte limit.',
    );
    const data: unknown = JSON.parse(text);
    return JSON.stringify(data);
  } catch (error) {
    console.error('Error making the request:', error);
    throw error;
  }
}

export function regLifecycleModelSearchTool(server: McpServer, bearerKey?: string): void {
  server.tool(
    'Search_Life_Cycle_Models_Tool',
    'Search LCA life cycle models data.',
    input_schema,
    async ({ query }, extra) => {
      const result = await searchLifecycleModels(
        {
          query,
        },
        bearerKey,
        extra.signal,
      );
      return {
        content: [
          {
            type: 'text',
            text: result,
          },
        ],
      };
    },
  );
}
