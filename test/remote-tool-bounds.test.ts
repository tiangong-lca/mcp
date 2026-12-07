import './helpers/backend-env.js';
import './helpers/glad-env.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { format } from 'node:util';
import { initializeServer as initializeStdioServer } from '../src/_shared/init_server.js';
import { initializeServer as initializeHttpServer } from '../src/_shared/init_server_http.js';
import { regCrudTool } from '../src/tools/db_crud.js';
import { regGladDatasetTools } from '../src/tools/glad_dataset_search.js';
import { prepareLifecycleModelFile } from '../src/tools/life_cycle_model_file_tools.js';
import { connectInMemory } from './helpers/mcp-client.js';

type TextToolResult = {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

const responseText = (result: unknown): string =>
  ((result as TextToolResult).content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n');

function createOversizedStream(
  chunkSize: number,
  totalChunks: number,
): { stream: ReadableStream<Uint8Array>; pulledChunks: () => number; cancelled: () => boolean } {
  let pulled = 0;
  let wasCancelled = false;
  const chunk = new Uint8Array(chunkSize).fill(65);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= totalChunks) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    stream,
    pulledChunks: () => pulled,
    cancelled: () => wasCancelled,
  };
}

function validStrictLifecycleModel() {
  const ref = (type: string, id: string) => ({
    '@type': type,
    '@refObjectId': id,
    '@version': '01.00.000',
    '@uri': `../${id}.xml`,
    'common:shortDescription': [{ '@xml:lang': 'en', '#text': 'Ref' }],
  });
  return {
    lifeCycleModelDataSet: {
      '@xmlns': 'http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017',
      '@xmlns:acme': 'http://acme.com/custom',
      '@xmlns:common': 'http://lca.jrc.it/ILCD/Common',
      '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@locations': '../ILCDLocations.xml',
      '@version': '1.1',
      '@xsi:schemaLocation':
        'http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017 ../../schemas/ILCD_LifeCycleModelDataSet.xsd',
      lifeCycleModelInformation: {
        dataSetInformation: {
          'common:UUID': '12345678-1234-4234-8234-123456789abc',
          name: {
            baseName: [{ '@xml:lang': 'en', '#text': 'Test model' }],
            treatmentStandardsRoutes: [{ '@xml:lang': 'en', '#text': 'Standard' }],
            mixAndLocationTypes: [{ '@xml:lang': 'en', '#text': 'Production mix' }],
          },
          classificationInformation: {
            'common:classification': {
              'common:class': [
                { '@level': '0', '@classId': 'A', '#text': 'Agriculture, forestry and fishing' },
              ],
            },
          },
        },
        quantitativeReference: { referenceToReferenceProcess: 0 },
        technology: {
          processes: {
            processInstance: [
              {
                '@dataSetInternalID': '0',
                '@multiplicationFactor': '1',
                referenceToProcess: ref('process data set', '22345678-1234-4234-8234-123456789abc'),
              },
            ],
          },
        },
      },
      modellingAndValidation: {
        dataSourcesTreatmentEtc: {
          useAdviceForDataSet: [{ '@xml:lang': 'en', '#text': 'None' }],
        },
        validation: {
          review: {
            '@type': 'Independent external review',
            'common:reviewDetails': [{ '@xml:lang': 'en', '#text': 'OK' }],
            'common:referenceToNameOfReviewerAndInstitution': ref(
              'contact data set',
              '42345678-1234-4234-8234-123456789abc',
            ),
          },
        },
        complianceDeclarations: {
          compliance: {
            'common:referenceToComplianceSystem': ref(
              'source data set',
              '32345678-1234-4234-8234-123456789abc',
            ),
            'common:approvalOfOverallCompliance': 'Fully compliant',
            'common:nomenclatureCompliance': 'Fully compliant',
            'common:methodologicalCompliance': 'Fully compliant',
            'common:reviewCompliance': 'Fully compliant',
            'common:documentationCompliance': 'Fully compliant',
            'common:qualityCompliance': 'Fully compliant',
          },
        },
      },
      administrativeInformation: {
        'common:commissionerAndGoal': {
          'common:referenceToCommissioner': ref(
            'contact data set',
            '42345678-1234-4234-8234-123456789abc',
          ),
          'common:intendedApplications': [{ '@xml:lang': 'en', '#text': 'Testing' }],
        },
        dataGenerator: {
          'common:referenceToPersonOrEntityGeneratingTheDataSet': ref(
            'contact data set',
            '42345678-1234-4234-8234-123456789abc',
          ),
        },
        dataEntryBy: {
          'common:timeStamp': '2026-01-01T00:00:00Z',
          'common:referenceToDataSetFormat': ref(
            'source data set',
            '52345678-1234-4234-8234-123456789abc',
          ),
          'common:referenceToPersonOrEntityEnteringTheData': ref(
            'contact data set',
            '42345678-1234-4234-8234-123456789abc',
          ),
        },
        publicationAndOwnership: {
          'common:dataSetVersion': '01.00.000',
          'common:permanentDataSetURI': 'https://example.com/models/1',
          'common:referenceToOwnershipOfDataSet': ref(
            'contact data set',
            '42345678-1234-4234-8234-123456789abc',
          ),
          'common:copyright': 'false',
          'common:licenseType': 'Free of charge for all users and uses',
        },
      },
    },
  };
}

describe('non-Study remote tool bounds, timeouts, and cancellation', () => {
  it('applies default limit 20 and rejects limit > 100 on Database_CRUD_Tool select', async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: URL[] = [];
    const receivedSignals: Array<AbortSignal | undefined> = [];

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requestedUrls.push(new URL(request.url));
      receivedSignals.push(init?.signal ?? request.signal);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const connection = await connectInMemory(initializeHttpServer('test-token'));
    try {
      const defaultRes = await connection.client.callTool({
        name: 'Database_CRUD_Tool',
        arguments: { operation: 'select', table: 'processes' },
      });
      assert.notEqual(defaultRes.isError, true);
      assert.equal(requestedUrls.length, 1);
      assert.equal(requestedUrls[0]?.searchParams.get('limit'), '20');
      assert.ok(
        receivedSignals[0] instanceof AbortSignal,
        'select fetch must carry an AbortSignal',
      );

      const overMaxRes = await connection.client.callTool({
        name: 'Database_CRUD_Tool',
        arguments: { operation: 'select', table: 'processes', limit: 101 },
      });
      assert.equal(overMaxRes.isError, true);
      assert.equal(requestedUrls.length, 1, 'limit > 100 must be rejected before fetch');
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('aborts oversized streaming Database_CRUD_Tool edge responses before draining the stream', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    console.error = () => {};

    const id = '12345678-1234-4234-8234-123456789abc';
    const oversized = createOversizedStream(256 * 1024, 20);

    globalThis.fetch = async () =>
      new Response(oversized.stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const server = new McpServer({ name: 'crud-stream-cap-test', version: '1.0.0' });
    regCrudTool(server, 'test-token');
    const connection = await connectInMemory(server);
    try {
      const result = await connection.client.callTool({
        name: 'Database_CRUD_Tool',
        arguments: { operation: 'delete', table: 'sources', id, version: '01.00.000' },
      });
      assert.equal(result.isError, true);
      assert.match(responseText(result), /byte limit/iu);
      assert.ok(
        oversized.pulledChunks() <= 6,
        `Expected early stream abort, pulled ${oversized.pulledChunks()} chunks`,
      );
      assert.equal(oversized.cancelled(), true);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalConsoleError;
      await connection.close();
    }
  });

  it('passes timeout/cancellation signals and enforces byte caps across hybrid search tools', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    console.error = () => {};

    const seenInits: Array<{ tool: string; signal?: AbortSignal | null; redirect?: string }> = [];
    let currentTool = '';

    globalThis.fetch = async (_input, init) => {
      seenInits.push({ tool: currentTool, signal: init?.signal, redirect: init?.redirect });
      return new Response(JSON.stringify({ rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const connection = await connectInMemory(initializeHttpServer('test-token'));
    try {
      for (const toolName of [
        'Search_Flows_Tool',
        'Search_Processes_Tool',
        'Search_Life_Cycle_Models_Tool',
      ]) {
        currentTool = toolName;
        const res = await connection.client.callTool({
          name: toolName,
          arguments: { query: 'steel' },
        });
        assert.notEqual(res.isError, true, toolName);
      }

      assert.equal(seenInits.length, 3);
      for (const entry of seenInits) {
        assert.ok(entry.signal instanceof AbortSignal, `${entry.tool} must pass AbortSignal`);
        assert.equal(entry.redirect, 'error', `${entry.tool} must disable redirects`);
      }

      // Streaming byte cap aborts early on hybrid search.
      const oversized = createOversizedStream(256 * 1024, 20);
      globalThis.fetch = async () =>
        new Response(oversized.stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const bigSearch = await connection.client.callTool({
        name: 'Search_Processes_Tool',
        arguments: { query: 'huge' },
      });
      assert.equal(bigSearch.isError, true);
      assert.match(responseText(bigSearch), /byte limit/iu);
      assert.equal(oversized.cancelled(), true);
      assert.ok(oversized.pulledChunks() <= 10);

      // Caller cancellation aborts an in-flight hybrid search fetch.
      let observedSignal: AbortSignal | undefined;
      let fetchStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      globalThis.fetch = async (_input, init) => {
        observedSignal = init?.signal ?? undefined;
        fetchStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          observedSignal?.addEventListener('abort', () => {
            reject(observedSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
          });
        });
      };

      const controller = new AbortController();
      const pending = connection.client.callTool(
        { name: 'Search_Flows_Tool', arguments: { query: 'stall' } },
        undefined,
        { signal: controller.signal },
      );
      await started;
      controller.abort();
      await assert.rejects(pending);
      assert.equal(observedSignal?.aborted, true, 'MCP cancellation must abort upstream fetch');
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalConsoleError;
      await connection.close();
    }
  });

  it('omits Authorization header when unauthenticated in STDIO and redacts hybrid search failure logs', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleLog = console.log;
    const originalConsoleError = console.error;
    const stdoutLogs: unknown[][] = [];
    const stderrLogs: string[] = [];
    const seenHeaders: Array<{ url: string; authorization: string | null }> = [];

    console.log = (...args: unknown[]) => {
      stdoutLogs.push(args);
    };
    console.error = (...args: unknown[]) => {
      stderrLogs.push(format(...args));
    };

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      seenHeaders.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
      });
      return new Response(JSON.stringify({ rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const connection = await connectInMemory(initializeStdioServer());
    const blankTokenConnection = await connectInMemory(initializeStdioServer('   '));
    try {
      for (const toolName of [
        'Search_Flows_Tool',
        'Search_Processes_Tool',
        'Search_Life_Cycle_Models_Tool',
      ]) {
        const res = await connection.client.callTool({
          name: toolName,
          arguments: { query: 'steel' },
        });
        assert.notEqual(res.isError, true, toolName);
      }

      const blankRes = await blankTokenConnection.client.callTool({
        name: 'Search_Flows_Tool',
        arguments: { query: 'steel' },
      });
      assert.notEqual(blankRes.isError, true);

      assert.equal(seenHeaders.length, 4);
      for (const entry of seenHeaders) {
        assert.equal(
          entry.authorization,
          null,
          `${entry.url} must omit Authorization instead of sending Bearer undefined`,
        );
      }

      const secretErrorSentinel = 'SENTINEL_HYBRID_RAW_ERROR_DETAIL';
      globalThis.fetch = async () => {
        throw new Error(secretErrorSentinel);
      };
      const failedRes = await connection.client.callTool({
        name: 'Search_Processes_Tool',
        arguments: { query: 'steel' },
      });
      assert.equal(failedRes.isError, true);
      assert.equal(stdoutLogs.length, 0);
      const renderedErrors = stderrLogs.join('\n');
      assert.match(renderedErrors, /HYBRID_SEARCH_FAILED/u);
      assert.match(renderedErrors, /process_hybrid_search/u);
      assert.doesNotMatch(renderedErrors, new RegExp(secretErrorSentinel, 'u'));
      assert.doesNotMatch(renderedErrors, /Error:|at .*\.(?:ts|js):\d+/u);
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalConsoleLog;
      console.error = originalConsoleError;
      await Promise.all([connection.close(), blankTokenConnection.close()]);
    }
  });

  it('prevents GLAD extraFilters pageSize bypass, disables redirects, and bounds streaming responses', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    const server = new McpServer({ name: 'glad-bounds-test', version: '1.0.0' });
    regGladDatasetTools(server);
    const connection = await connectInMemory(server);

    try {
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new Error('must not fetch when extraFilters overrides pageSize');
      };

      for (const extraFilters of [
        { pageSize: 100000 },
        { pagesize: 99999 },
        { 'pageSize[]': 500 },
      ]) {
        const res = await connection.client.callTool({
          name: 'Search_GLAD_Datasets_Tool',
          arguments: { query: 'steel', extraFilters },
        });
        assert.equal(res.isError, true);
        assert.match(responseText(res), /pageSize/iu);
      }
      assert.equal(fetchCalls, 0);

      // Verify redirect: 'error', AbortSignal, and 3xx fail-closed.
      let capturedInit: RequestInit | undefined;
      globalThis.fetch = async (_input, init) => {
        capturedInit = init;
        return new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example/leak' },
        });
      };
      const redirectRes = await connection.client.callTool({
        name: 'Get_GLAD_Dataset_Tool',
        arguments: { refId: 'abc', dataProvider: 'ecoinvent' },
      });
      assert.equal(redirectRes.isError, true);
      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);

      // Verify streaming byte limit cancels reader early.
      const oversized = createOversizedStream(256 * 1024, 30);
      globalThis.fetch = async () =>
        new Response(oversized.stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const bigRes = await connection.client.callTool({
        name: 'Search_GLAD_Datasets_Tool',
        arguments: { query: 'steel' },
      });
      assert.equal(bigRes.isError, true);
      assert.match(responseText(bigRes), /byte limit/iu);
      assert.equal(oversized.cancelled(), true);
      assert.ok(oversized.pulledChunks() <= 10);
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('threads AbortSignal into prepareLifecycleModelFile Supabase process lookup', async () => {
    const originalFetch = globalThis.fetch;
    let observedSignal: AbortSignal | undefined;
    let observedRedirect: RequestRedirect | undefined;
    let fetchStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });

    globalThis.fetch = async (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      observedRedirect = init?.redirect;
      fetchStarted?.();
      return await new Promise<Response>((_resolve, reject) => {
        if (observedSignal?.aborted) {
          reject(observedSignal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        observedSignal?.addEventListener('abort', () => {
          reject(observedSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      });
    };

    try {
      const controller = new AbortController();
      const pending = prepareLifecycleModelFile(
        { payload: validStrictLifecycleModel() },
        'test-token',
        controller.signal,
      );
      await started;
      assert.ok(observedSignal instanceof AbortSignal);
      assert.equal(observedRedirect, 'error');
      controller.abort();
      await assert.rejects(pending, /Failed to load referenced processes/u);
      assert.equal(observedSignal.aborted, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
