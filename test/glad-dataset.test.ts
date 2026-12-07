import './helpers/glad-env.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { regGladDatasetTools } from '../src/tools/glad_dataset_search.js';
import { connectInMemory } from './helpers/mcp-client.js';

type TextToolResult = {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

const responseText = (result: unknown): string =>
  ((result as TextToolResult).content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n');

describe('GLAD dataset tool behavior, error redaction, and path safety', () => {
  it('serializes scalar, array, and extraFilters query parameters and fetches single datasets', async () => {
    const originalFetch = globalThis.fetch;
    const captured: Array<{ url: URL; headers: Headers }> = [];

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      captured.push({ url, headers: new Headers(request.headers) });

      if (url.pathname.endsWith('/search')) {
        return new Response(
          JSON.stringify({
            resultInfo: { currentPage: 2, pageSize: 25, totalCount: 1 },
            data: [{ refId: 'ds-1', name: 'Steel sheet' }],
            aggregations: [{ field: 'sectors', buckets: [] }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({ refId: 'ref-123', dataProvider: 'ecoinvent 3.9', name: 'Steel' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const server = new McpServer({ name: 'glad-behavior-test', version: '1.0.0' });
    regGladDatasetTools(server);
    const connection = await connectInMemory(server);

    try {
      const searchResult = (await connection.client.callTool({
        name: 'Search_GLAD_Datasets_Tool',
        arguments: {
          query: 'steel',
          page: 2,
          pageSize: 25,
          sortBy: 'name',
          sortOrder: 'DESC',
          sectors: ['Metals', 'Energy'],
          format: ['ILCD', 'ECOSPOLD2'],
          location: ['DE', 'CN'],
          dataprovider: ['ecoinvent'],
          category: ['2410'],
          contact: 'alice@example.com',
          validFromYear: 2020,
          validUntilYear: 2026,
          copyrightProtected: false,
          free: true,
          publiclyAccessible: true,
          extraFilters: {
            customFlag: 'yes',
            tags: ['alpha', 'beta'],
          },
        },
      })) as TextToolResult;

      assert.notEqual(searchResult.isError, true);
      assert.equal(captured.length, 1);
      const searchReq = captured[0];
      assert.ok(searchReq);
      assert.equal(searchReq.url.pathname, '/api/v1/search');
      assert.equal(searchReq.headers.get('api-key'), 'offline-test-glad-key');
      assert.equal(searchReq.headers.get('accept'), 'application/json');

      const params = searchReq.url.searchParams;
      assert.equal(params.get('query'), 'steel');
      assert.equal(params.get('page'), '2');
      assert.equal(params.get('pageSize'), '25');
      assert.equal(params.get('sortBy'), 'name');
      assert.equal(params.get('sortOrder'), 'DESC');
      assert.equal(params.get('contact'), 'alice@example.com');
      assert.equal(params.get('validFromYear'), '2020');
      assert.equal(params.get('validUntilYear'), '2026');
      assert.equal(params.get('copyrightProtected'), 'false');
      assert.equal(params.get('free'), 'true');
      assert.equal(params.get('publiclyAccessible'), 'true');
      assert.deepEqual(params.getAll('sectors[]'), ['Metals', 'Energy']);
      assert.deepEqual(params.getAll('format[]'), ['ILCD', 'ECOSPOLD2']);
      assert.deepEqual(params.getAll('location[]'), ['DE', 'CN']);
      assert.deepEqual(params.getAll('dataprovider[]'), ['ecoinvent']);
      assert.deepEqual(params.getAll('category[]'), ['2410']);
      assert.equal(params.get('customFlag'), 'yes');
      assert.deepEqual(params.getAll('tags'), ['alpha', 'beta']);

      const structuredSearch = searchResult.structuredContent as {
        request: { endpoint: string; page: number; pageSize: number };
        data: Array<{ refId: string }>;
      };
      assert.equal(
        structuredSearch.request.endpoint,
        'https://www.globallcadataaccess.org/api/v1/search',
      );
      assert.equal(structuredSearch.request.page, 2);
      assert.equal(structuredSearch.request.pageSize, 25);
      assert.equal(structuredSearch.data[0]?.refId, 'ds-1');

      const getResult = (await connection.client.callTool({
        name: 'Get_GLAD_Dataset_Tool',
        arguments: { refId: 'ref-123', dataProvider: 'ecoinvent 3.9' },
      })) as TextToolResult;

      assert.notEqual(getResult.isError, true);
      assert.equal(captured.length, 2);
      assert.equal(captured[1]?.url.pathname, '/api/v1/search/index/ref-123/ecoinvent%203.9');
      const structuredDataset = getResult.structuredContent as {
        dataSet: { refId: string; dataProvider: string };
      };
      assert.equal(structuredDataset.dataSet.refId, 'ref-123');
      assert.equal(structuredDataset.dataSet.dataProvider, 'ecoinvent 3.9');
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('redacts upstream error bodies, HTML pages, parse errors, and GLAD API keys', async () => {
    const originalFetch = globalThis.fetch;
    const secretSentinel = 'SENTINEL_INTERNAL_UPSTREAM_DETAIL';
    const apiKey = 'offline-test-glad-key';

    const server = new McpServer({ name: 'glad-redaction-test', version: '1.0.0' });
    regGladDatasetTools(server);
    const connection = await connectInMemory(server);

    const cases: Array<{
      name: string;
      handler: typeof fetch;
      expectedMatch: RegExp;
    }> = [
      {
        name: 'JSON error echoing API key and internal host',
        handler: async () =>
          new Response(JSON.stringify({ message: `Rejected ${apiKey} on ${secretSentinel}` }), {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'content-type': 'application/json' },
          }),
        expectedMatch: /GLAD API request failed \(HTTP 401 Unauthorized\)\./u,
      },
      {
        name: 'plain-text error containing stack trace and API key',
        handler: async () =>
          new Response(`Error: ${secretSentinel} key=${apiKey} at /srv/glad/app.js:42`, {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/plain' },
          }),
        expectedMatch: /GLAD API request failed \(HTTP 502 Bad Gateway\)\./u,
      },
      {
        name: 'lowercase HTML challenge page with embedded secret',
        handler: async () =>
          new Response(`<!doctype html><html><body>${secretSentinel} ${apiKey}</body></html>`, {
            status: 403,
            statusText: 'Forbidden',
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        expectedMatch: /GLAD API returned an HTML page instead of JSON \(HTTP 403 Forbidden\)/u,
      },
      {
        name: 'non-JSON 200 success body with secret snippet',
        handler: async () =>
          new Response(`${secretSentinel} ${apiKey}`, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        expectedMatch: /GLAD API returned a non-JSON success response from \/api\/v1\/search\./u,
      },
      {
        name: 'network error embedding GLAD API key',
        handler: async () => {
          throw new Error(`connect failed using ${apiKey}`);
        },
        expectedMatch: /connect failed using \[REDACTED\]/u,
      },
    ];

    try {
      for (const testCase of cases) {
        globalThis.fetch = testCase.handler;
        const result = await connection.client.callTool({
          name: 'Search_GLAD_Datasets_Tool',
          arguments: { query: 'steel' },
        });
        assert.equal(result.isError, true, testCase.name);
        const text = responseText(result);
        assert.match(text, testCase.expectedMatch, testCase.name);
        assert.doesNotMatch(text, new RegExp(apiKey, 'u'), testCase.name);
        assert.doesNotMatch(text, new RegExp(secretSentinel, 'u'), testCase.name);
      }
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('rejects path traversal and separator segments in Get_GLAD_Dataset_Tool before any fetch', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('path traversal must never reach fetch');
    };

    const server = new McpServer({ name: 'glad-traversal-test', version: '1.0.0' });
    regGladDatasetTools(server);
    const connection = await connectInMemory(server);

    const rejectedInputs = [
      { refId: '..', dataProvider: 'ecoinvent' },
      { refId: 'abc', dataProvider: '..' },
      { refId: '../admin', dataProvider: 'ecoinvent' },
      { refId: 'abc', dataProvider: '../../secret' },
      { refId: '.', dataProvider: 'ecoinvent' },
      { refId: 'abc', dataProvider: '.' },
      { refId: 'a..b', dataProvider: 'ecoinvent' },
      { refId: 'abc/def', dataProvider: 'ecoinvent' },
      { refId: 'abc', dataProvider: 'eco\\invent' },
      { refId: '   ', dataProvider: 'ecoinvent' },
    ];

    try {
      for (const args of rejectedInputs) {
        const result = await connection.client.callTool({
          name: 'Get_GLAD_Dataset_Tool',
          arguments: args,
        });
        assert.equal(result.isError, true, JSON.stringify(args));
        assert.match(responseText(result), /path traversal/iu, JSON.stringify(args));
      }
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });
});
