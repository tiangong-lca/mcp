import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initializeServer as initializeStdioServer } from '../src/_shared/init_server.js';
import { initializeServer as initializeLocalHttpServer } from '../src/_shared/init_server_http_local.js';
import { connectInMemory } from './helpers/mcp-client.js';

type TextToolResult = {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

type RpcRequest = {
  id: number;
  method: string;
  params: Record<string, unknown>;
};

const responseText = (result: unknown): string =>
  ((result as TextToolResult).content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n');

const parseRpcBody = (body: BodyInit | null | undefined): RpcRequest =>
  JSON.parse(typeof body === 'string' ? body : '{}') as RpcRequest;

describe('OpenLCA IPC tools and LCA guidance regressions', () => {
  it('rejects non-loopback and malformed serverUrl values before any fetch', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('SSRF target must never be fetched');
    };

    const connection = await connectInMemory(initializeLocalHttpServer());
    const rejectedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1:8080',
      'http://192.168.1.10:8080',
      'https://evil.example',
      'file:///etc/passwd',
      'http://user:pass@localhost:8080',
      'http://localhost:8080?x=1',
      'http://localhost:8080#frag',
      'http://localhost:8080?',
      'http://localhost:8080#',
      'http://0.0.0.0:8080',
    ];

    try {
      for (const serverUrl of rejectedUrls) {
        const listMethods = await connection.client.callTool({
          name: 'OpenLCA_List_LCIA_Methods_Tool',
          arguments: { serverUrl },
        });
        assert.equal(listMethods.isError, true, `list methods: ${serverUrl}`);

        const listSystems = await connection.client.callTool({
          name: 'OpenLCA_List_System_Processes_Tool',
          arguments: { serverUrl },
        });
        assert.equal(listSystems.isError, true, `list systems: ${serverUrl}`);

        const calculate = await connection.client.callTool({
          name: 'OpenLCA_Impact_Assessment_Tool',
          arguments: {
            productSystem: 'ps-1',
            impactMethod: 'im-1',
            serverUrl,
          },
        });
        assert.equal(calculate.isError, true, `calculate: ${serverUrl}`);
      }
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('lists ProductSystems, runs LCIA without stdout output, and disposes result', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleLog = console.log;
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const stdoutLogs: unknown[][] = [];
    const stdoutChunks: string[] = [];
    const rpcCalls: RpcRequest[] = [];

    const withStdoutSpy = async <T>(fn: () => Promise<T>): Promise<T> => {
      console.log = (...args: unknown[]) => {
        stdoutLogs.push(args);
      };
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        return await fn();
      } finally {
        console.log = originalConsoleLog;
        process.stdout.write = originalStdoutWrite;
      }
    };

    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, 'http://127.0.0.1:8080');
      const body = parseRpcBody(init?.body);
      rpcCalls.push(body);

      switch (body.method) {
        case 'data/get/descriptors': {
          if (body.params['@type'] === 'ImpactMethod') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: [{ '@type': 'ImpactMethod', '@id': 'method-1', name: 'IPCC GWP 100' }],
              }),
            );
          }
          if (body.params['@type'] === 'ProductSystem') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: [{ '@type': 'ProductSystem', '@id': 'system-1', name: 'Steel System' }],
              }),
            );
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: [] }));
        }
        case 'data/get': {
          if (body.params['@type'] === 'ProductSystem' && body.params['@id'] === 'system-1') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { '@type': 'ProductSystem', '@id': 'system-1', name: 'Steel System' },
              }),
            );
          }
          if (body.params['@type'] === 'ImpactMethod' && body.params['@id'] === 'method-1') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { '@type': 'ImpactMethod', '@id': 'method-1', name: 'IPCC GWP 100' },
              }),
            );
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }));
        }
        case 'result/calculate':
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { '@id': 'result-1', isReady: true },
            }),
          );
        case 'result/state':
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { '@id': 'result-1', isReady: true },
            }),
          );
        case 'result/total-impacts':
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: [
                {
                  impactCategory: { name: 'Global warming', refUnit: 'kg CO2 eq' },
                  amount: 12.5,
                },
              ],
            }),
          );
        case 'result/dispose':
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'ok' }));
        default:
          throw new Error(`Unexpected RPC method: ${body.method}`);
      }
    };

    const connection = await connectInMemory(initializeStdioServer());
    try {
      const methodsRes = await withStdoutSpy(() =>
        connection.client.callTool({
          name: 'OpenLCA_List_LCIA_Methods_Tool',
          arguments: { serverUrl: 'http://127.0.0.1:8080' },
        }),
      );
      assert.notEqual(methodsRes.isError, true);
      const methods = JSON.parse(responseText(methodsRes)) as Array<{ id: string }>;
      assert.equal(methods[0]?.id, 'method-1');

      const systemsRes = await withStdoutSpy(() =>
        connection.client.callTool({
          name: 'OpenLCA_List_System_Processes_Tool',
          arguments: { serverUrl: 'http://127.0.0.1:8080' },
        }),
      );
      assert.notEqual(systemsRes.isError, true);
      const systems = JSON.parse(responseText(systemsRes)) as Array<{ id: string }>;
      assert.equal(systems[0]?.id, 'system-1');

      const calcRes = await withStdoutSpy(() =>
        connection.client.callTool({
          name: 'OpenLCA_Impact_Assessment_Tool',
          arguments: {
            productSystem: systems[0]!.id,
            impactMethod: methods[0]!.id,
            serverUrl: 'http://127.0.0.1:8080',
          },
        }),
      );
      assert.notEqual(calcRes.isError, true);
      assert.deepEqual(JSON.parse(responseText(calcRes)), [
        { name: 'Global warming', value: 12.5, unit: 'kg CO2 eq' },
      ]);
      assert.equal(stdoutLogs.length, 0, 'OpenLCA tools must not write to stdout via console.log');
      assert.equal(stdoutChunks.length, 0, 'OpenLCA tools must not write to process.stdout');
      assert.equal(
        rpcCalls.filter((call) => call.method === 'result/dispose').length,
        1,
        'Calculation must dispose its OpenLCA result',
      );
      const calculateCall = rpcCalls.find((call) => call.method === 'result/calculate');
      assert.deepEqual(calculateCall?.params, {
        target: { '@type': 'ProductSystem', '@id': 'system-1', name: 'Steel System' },
        impactMethod: { '@type': 'ImpactMethod', '@id': 'method-1', name: 'IPCC GWP 100' },
      });
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalConsoleLog;
      await connection.close();
    }
  });

  it('falls back to Process targets when ProductSystem lookup returns null', async () => {
    const originalFetch = globalThis.fetch;
    const rpcCalls: RpcRequest[] = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, 'http://[::1]:8080');
      const body = parseRpcBody(init?.body);
      rpcCalls.push(body);
      switch (body.method) {
        case 'data/get':
          if (body.params['@type'] === 'ProductSystem') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }));
          }
          if (body.params['@type'] === 'Process') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { '@type': 'Process', '@id': 'proc-1', name: 'System Process' },
              }),
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { '@type': 'ImpactMethod', '@id': 'method-1', name: 'IPCC' },
            }),
          );
        case 'result/calculate':
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { '@id': 'res-p', isReady: true },
            }),
          );
        case 'result/state':
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { '@id': 'res-p', isReady: true },
            }),
          );
        case 'result/total-impacts':
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: [] }));
        case 'result/dispose':
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'ok' }));
        default:
          throw new Error(`Unexpected RPC method: ${body.method}`);
      }
    };

    const connection = await connectInMemory(initializeLocalHttpServer());
    try {
      const res = await connection.client.callTool({
        name: 'OpenLCA_Impact_Assessment_Tool',
        arguments: {
          productSystem: 'proc-1',
          impactMethod: 'method-1',
          serverUrl: 'http://[::1]:8080',
        },
      });
      assert.notEqual(res.isError, true);
      const calcCall = rpcCalls.find((call) => call.method === 'result/calculate');
      assert.deepEqual(calcCall?.params.target, {
        '@type': 'Process',
        '@id': 'proc-1',
        name: 'System Process',
      });
    } finally {
      globalThis.fetch = originalFetch;
      await connection.close();
    }
  });

  it('disposes the OpenLCA result with zero stdout output even on calculation or disposal errors', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleLog = console.log;
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);

    for (const failureMode of ['state_error', 'impacts_error', 'dispose_error'] as const) {
      const disposedIds: string[] = [];
      const stdoutLogs: unknown[][] = [];
      const stdoutChunks: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const body = parseRpcBody(init?.body);
        switch (body.method) {
          case 'data/get':
            if (body.params['@type'] === 'ProductSystem') {
              return new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { '@type': 'ProductSystem', '@id': 'system-1', name: 'System' },
                }),
              );
            }
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { '@type': 'ImpactMethod', '@id': 'method-1', name: 'Method' },
              }),
            );
          case 'result/calculate':
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { '@id': `result-${failureMode}`, isReady: false },
              }),
            );
          case 'result/state':
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result:
                  failureMode === 'state_error' || failureMode === 'dispose_error'
                    ? { '@id': `result-${failureMode}`, isReady: false, error: 'solver boom' }
                    : { '@id': `result-${failureMode}`, isReady: true },
              }),
            );
          case 'result/total-impacts':
            throw new Error('impacts transport failure');
          case 'result/dispose': {
            const disposedId = body.params['@id'];
            disposedIds.push(typeof disposedId === 'string' ? disposedId : '');
            if (failureMode === 'dispose_error') {
              throw new Error('dispose transport failure');
            }
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'ok' }));
          }
          default:
            throw new Error(`Unexpected RPC method: ${body.method}`);
        }
      };

      const connection = await connectInMemory(initializeLocalHttpServer());
      try {
        console.log = (...args: unknown[]) => {
          stdoutLogs.push(args);
        };
        process.stdout.write = ((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
          );
          return true;
        }) as typeof process.stdout.write;
        let result;
        try {
          result = await connection.client.callTool({
            name: 'OpenLCA_Impact_Assessment_Tool',
            arguments: {
              productSystem: 'system-1',
              impactMethod: 'method-1',
              serverUrl: 'http://localhost:8080',
            },
          });
        } finally {
          console.log = originalConsoleLog;
          process.stdout.write = originalStdoutWrite;
        }
        assert.equal(result.isError, true, failureMode);
        assert.match(
          responseText(result),
          failureMode === 'impacts_error'
            ? /impacts transport failure/u
            : /Calculation failed: solver boom/u,
          failureMode,
        );
        assert.deepEqual(disposedIds, [`result-${failureMode}`], failureMode);
        assert.equal(stdoutLogs.length, 0, `${failureMode}: must not call console.log`);
        assert.equal(stdoutChunks.length, 0, `${failureMode}: must not write to stdout`);
      } finally {
        globalThis.fetch = originalFetch;
        console.log = originalConsoleLog;
        process.stdout.write = originalStdoutWrite;
        await connection.close();
      }
    }
  });

  it('uses OpenLCA_List_LCIA_Methods_Tool in step 1 across guidance tool, resource, and prompt', async () => {
    const connection = await connectInMemory(initializeStdioServer());
    try {
      const toolResult = await connection.client.callTool({
        name: 'LCA_Calculation_Guidance_Tool',
        arguments: {},
      });
      const resourceResult = await connection.client.readResource({ uri: 'resource://openlca' });
      const promptResult = await connection.client.getPrompt({ name: 'openlca' });

      const texts = [
        responseText(toolResult),
        String((resourceResult.contents[0] as { text?: string } | undefined)?.text ?? ''),
        String((promptResult.messages[0]?.content as { text?: string } | undefined)?.text ?? ''),
      ];

      for (const text of texts) {
        assert.match(text, /1\.\s+Use the OpenLCA_List_LCIA_Methods_Tool to list all LCIA/u);
        assert.doesNotMatch(text, /1\.\s+Use the OpenLCA_Impact_Assessment_Tool to list all LCIA/u);
        assert.match(text, /2\.\s+Use the OpenLCA_List_System_Processes_Tool/u);
        assert.match(text, /3\.\s+Use the OpenLCA_Impact_Assessment_Tool/u);
      }
    } finally {
      await connection.close();
    }
  });
});
