import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { requireSupabaseBaseUrl, x_region } from './config.js';
import { createRequestSignal, readBoundedText } from './remote_fetch.js';

const SEARCH_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

const hybridSearchInputSchema = {
  query: z.string().min(1).describe('Queries from user'),
};

export type HybridSearchToolSpec = {
  name: string;
  description: string;
  endpoint: string;
};

async function runHybridSearch(
  endpoint: string,
  { query }: { query: string },
  bearerKey?: string,
  signal?: AbortSignal,
): Promise<string> {
  const url = `${requireSupabaseBaseUrl()}/functions/v1/${endpoint}`;
  const requestSignal = createRequestSignal(signal);
  const accessToken = bearerKey?.trim() || undefined;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-region': x_region,
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query }),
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
    console.error('HYBRID_SEARCH_FAILED', {
      endpoint,
      category: error instanceof SyntaxError ? 'parse' : 'request',
    });
    throw error;
  }
}

export function regHybridSearchTool(
  server: McpServer,
  spec: HybridSearchToolSpec,
  bearerKey?: string,
): void {
  server.tool(spec.name, spec.description, hybridSearchInputSchema, async ({ query }, extra) => {
    const result = await runHybridSearch(spec.endpoint, { query }, bearerKey, extra.signal);
    return {
      content: [
        {
          type: 'text',
          text: result,
        },
      ],
    };
  });
}
