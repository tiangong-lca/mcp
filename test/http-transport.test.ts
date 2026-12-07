import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { format } from 'node:util';
import { createHttpApp } from '../src/http_app.js';
import { createLocalHttpApp } from '../src/http_app_local.js';
import { startLocalHttpServer } from '../src/index_server_local.js';
import { withHttpServer } from './helpers/http-server.js';

const parseJson = async (response: Response): Promise<Record<string, unknown>> =>
  (await response.json()) as Record<string, unknown>;

const resourceMetadataUrl = 'http://localhost/.well-known/oauth-protected-resource/mcp';

function validTokenVerifier(): OAuthTokenVerifier {
  return {
    verifyAccessToken: async (token) => ({
      token,
      clientId: 'test-oauth-client',
      scopes: ['openid', 'email'],
      expiresAt: Math.floor(Date.now() / 1_000) + 300,
      resource: new URL('http://localhost/mcp'),
      extra: {
        authMethod: 'supabase_oauth_jwt',
      },
    }),
  };
}

describe('Streamable HTTP transport', () => {
  it('serves health and stable method-not-allowed envelopes without starting on import', async () => {
    await withHttpServer(createLocalHttpApp(), async (baseUrl) => {
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);
      assert.match(health.headers.get('content-type') ?? '', /^application\/json/u);
      const healthBody = await parseJson(health);
      assert.equal(healthBody.status, 'ok');
      assert.equal(typeof healthBody.timestamp, 'string');

      for (const method of ['GET', 'DELETE']) {
        const response = await fetch(`${baseUrl}/mcp`, { method });
        assert.equal(response.status, 405);
        assert.deepEqual(await parseJson(response), {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null,
        });
      }
    });
  });

  it('binds the local HTTP server to 127.0.0.1 by default and restricts CORS to loopback origins', async () => {
    const previousHost = process.env.HOST;
    const previousPort = process.env.PORT;
    const originalConsoleLog = console.log;
    console.log = () => {};
    delete process.env.HOST;
    process.env.PORT = '0';

    const server = startLocalHttpServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const address = server.address() as AddressInfo | null;
      assert.ok(address && typeof address === 'object');
      assert.equal(address.address, '127.0.0.1');
    } finally {
      console.log = originalConsoleLog;
      if (previousHost === undefined) {
        delete process.env.HOST;
      } else {
        process.env.HOST = previousHost;
      }
      if (previousPort === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = previousPort;
      }
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }

    await withHttpServer(createLocalHttpApp(), async (baseUrl) => {
      const noOrigin = await fetch(`${baseUrl}/health`);
      assert.equal(noOrigin.status, 200);
      assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);

      for (const loopbackOrigin of [
        'http://localhost:6274',
        'http://127.0.0.1:6274',
        'http://[::1]:6274',
      ]) {
        const preflight = await fetch(`${baseUrl}/mcp`, {
          method: 'OPTIONS',
          headers: { origin: loopbackOrigin },
        });
        assert.equal(preflight.status, 200, loopbackOrigin);
        assert.equal(preflight.headers.get('access-control-allow-origin'), loopbackOrigin);
        assert.match(preflight.headers.get('vary') ?? '', /Origin/iu);
      }

      for (const blockedOrigin of [
        'https://evil.example',
        'http://localhost.evil.example',
        'http://192.168.1.50:8080',
        'null',
      ]) {
        const preflight = await fetch(`${baseUrl}/mcp`, {
          method: 'OPTIONS',
          headers: { origin: blockedOrigin },
        });
        assert.equal(preflight.status, 403, blockedOrigin);
        assert.equal((await parseJson(preflight)).error, 'origin_not_allowed');

        const post = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            origin: blockedOrigin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(post.status, 403, blockedOrigin);
      }
    });
  });

  it('allows MCP protocol CORS request headers, verifies OPTIONS preflight, and rejects disallowed origins with 403', async () => {
    const allowedOrigin = 'https://client.example.com';
    let verifyCalls = 0;
    let serverCalls = 0;
    const baseVerifier = validTokenVerifier();
    const app = createHttpApp({
      allowedOrigins: [allowedOrigin],
      resourceMetadataUrl,
      tokenVerifier: {
        verifyAccessToken: async (token) => {
          verifyCalls += 1;
          return baseVerifier.verifyAccessToken(token);
        },
      },
      serverFactory: () => {
        serverCalls += 1;
        return new McpServer({ name: 'cors-origin-test', version: '1.0.0' });
      },
    });

    await withHttpServer(app, async (baseUrl) => {
      const preflight = await fetch(`${baseUrl}/mcp`, {
        method: 'OPTIONS',
        headers: {
          origin: allowedOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers':
            'content-type, authorization, accept, mcp-protocol-version, mcp-session-id, last-event-id',
        },
      });
      assert.equal(preflight.status, 200);
      assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
      assert.match(preflight.headers.get('vary') ?? '', /Origin/iu);
      const allowMethods = (preflight.headers.get('access-control-allow-methods') ?? '')
        .split(',')
        .map((method) => method.trim().toUpperCase());
      for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
        assert.ok(allowMethods.includes(method), `Missing allowed method: ${method}`);
      }
      const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase());
      for (const required of [
        'content-type',
        'authorization',
        'accept',
        'mcp-protocol-version',
        'mcp-session-id',
        'last-event-id',
      ]) {
        assert.ok(allowHeaders.includes(required), `Missing allowed header: ${required}`);
      }
      const exposeHeaders = (preflight.headers.get('access-control-expose-headers') ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase());
      assert.ok(exposeHeaders.includes('www-authenticate'));
      assert.ok(exposeHeaders.includes('mcp-session-id'));

      for (const disallowedOrigin of [
        'https://evil.example',
        'https://client.example.com.evil.example',
        'http://client.example.com',
        'null',
      ]) {
        const blockedPreflight = await fetch(`${baseUrl}/mcp`, {
          method: 'OPTIONS',
          headers: {
            origin: disallowedOrigin,
            'access-control-request-method': 'POST',
          },
        });
        assert.equal(blockedPreflight.status, 403, `OPTIONS ${disallowedOrigin}`);
        assert.equal(blockedPreflight.headers.get('access-control-allow-origin'), null);
        assert.deepEqual(await parseJson(blockedPreflight), {
          error: 'origin_not_allowed',
          error_description: 'The request origin is not allowed',
        });

        const blockedPost = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            origin: disallowedOrigin,
            authorization: 'Bearer valid-token',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(blockedPost.status, 403, `POST ${disallowedOrigin}`);
        assert.equal(blockedPost.headers.get('access-control-allow-origin'), null);
        assert.deepEqual(await parseJson(blockedPost), {
          error: 'origin_not_allowed',
          error_description: 'The request origin is not allowed',
        });
      }
      assert.equal(verifyCalls, 0, 'Disallowed origins must be rejected before bearer auth');
      assert.equal(serverCalls, 0, 'Disallowed origins must be rejected before server creation');

      const unauthorized = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          origin: allowedOrigin,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(unauthorized.status, 401);
      assert.ok(unauthorized.headers.get('www-authenticate'));
      const challengeExpose = (unauthorized.headers.get('access-control-expose-headers') ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase());
      assert.ok(challengeExpose.includes('www-authenticate'));
      assert.ok(challengeExpose.includes('mcp-session-id'));
    });
  });

  it('returns the protocol parse-error envelope for malformed JSON-RPC', async () => {
    await withHttpServer(createLocalHttpApp(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });

      assert.equal(response.status, 400);
      assert.deepEqual(await parseJson(response), {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error: Invalid JSON-RPC message' },
        id: null,
      });
    });
  });

  it('supports an offline client handshake and tool discovery', async () => {
    await withHttpServer(createLocalHttpApp(), async (baseUrl) => {
      const client = new Client({ name: 'http-transport-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
          'OpenLCA_Impact_Assessment_Tool',
          'OpenLCA_List_LCIA_Methods_Tool',
          'OpenLCA_List_System_Processes_Tool',
          'Tidas_Data_Validate_Tool',
        ]);
      } finally {
        await client.close();
      }
    });
  });

  it(
    'closes request-scoped servers and returns a cancellation error',
    { timeout: 5_000 },
    async () => {
      let resolveStarted: (() => void) | undefined;
      let resolveHandler: (() => void) | undefined;
      let resolveHandlerFinished: (() => void) | undefined;
      let resolveRequestClosed: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const handlerFinished = new Promise<void>((resolve) => {
        resolveHandlerFinished = resolve;
      });
      const requestClosed = new Promise<void>((resolve) => {
        resolveRequestClosed = resolve;
      });

      const app = createLocalHttpApp({
        serverFactory: () => {
          const server = new McpServer({ name: 'cancellation-test', version: '1.0.0' });
          const close = server.close.bind(server);
          let waitHandlerStarted = false;
          server.close = async () => {
            if (waitHandlerStarted) {
              resolveRequestClosed?.();
            }
            await close();
          };
          server.registerTool('Wait_Tool', {}, async () => {
            waitHandlerStarted = true;
            resolveStarted?.();
            await new Promise<void>((resolve) => {
              resolveHandler = resolve;
            });
            resolveHandlerFinished?.();
            return { content: [{ type: 'text', text: 'finished' }] };
          });
          return server;
        },
      });

      await withHttpServer(app, async (baseUrl) => {
        const client = new Client({ name: 'cancellation-client', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
        await client.connect(transport);
        const controller = new AbortController();
        const call = client.callTool({ name: 'Wait_Tool', arguments: {} }, undefined, {
          signal: controller.signal,
        });
        await started;
        controller.abort();

        let assertionError: unknown;
        try {
          await assert.rejects(call, /MCP error -32001: AbortError/u);
        } catch (error) {
          assertionError = error;
        }
        resolveHandler?.();
        await handlerFinished;
        await requestClosed;
        await client.close();
        if (assertionError) {
          throw assertionError;
        }
      });
    },
  );
});

describe('authenticated HTTP boundary', () => {
  it('rejects missing and invalid bearer credentials before server creation', async () => {
    let verifyCalls = 0;
    let serverCalls = 0;
    const app = createHttpApp({
      resourceMetadataUrl,
      tokenVerifier: {
        verifyAccessToken: async () => {
          verifyCalls += 1;
          throw new InvalidTokenError('Access token is invalid');
        },
      },
      serverFactory: () => {
        serverCalls += 1;
        return new McpServer({ name: 'should-not-start', version: '1.0.0' });
      },
    });

    await withHttpServer(app, async (baseUrl) => {
      const request = {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      } satisfies RequestInit;

      const missing = await fetch(`${baseUrl}/mcp`, request);
      assert.equal(missing.status, 401);
      assert.equal((await parseJson(missing)).error, 'invalid_token');
      assert.match(
        missing.headers.get('www-authenticate') ?? '',
        /resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/mcp"/u,
      );

      const denied = await fetch(`${baseUrl}/mcp`, {
        ...request,
        headers: { ...request.headers, authorization: 'Bearer denied-token' },
      });
      assert.equal(denied.status, 401);
      const deniedBody = await parseJson(denied);
      assert.equal(deniedBody.error, 'invalid_token');
      assert.equal(verifyCalls, 1);
      assert.equal(serverCalls, 0);
    });
  });

  it('passes only the verified inbound Supabase token and auth context to tools', async () => {
    let seenToken: string | undefined;
    let seenClientId: string | undefined;
    const app = createHttpApp({
      resourceMetadataUrl,
      tokenVerifier: validTokenVerifier(),
      serverFactory: (accessToken, authInfo) => {
        seenToken = accessToken;
        seenClientId = authInfo?.clientId;
        return new McpServer({ name: 'direct-token-test', version: '1.0.0' });
      },
    });

    await withHttpServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer direct-supabase-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(response.status, 400);
      assert.equal(seenToken, 'direct-supabase-token');
      assert.equal(seenClientId, 'test-oauth-client');
    });
  });

  it('converts unexpected verifier failures into a redacted OAuth denial', async () => {
    const originalConsoleError = console.error;
    const logs: string[] = [];
    console.error = (...values) => {
      logs.push(format(...values));
    };
    const app = createHttpApp({
      resourceMetadataUrl,
      tokenVerifier: {
        verifyAccessToken: async () => {
          throw new Error('secret verifier detail');
        },
      },
      serverFactory: () => {
        throw new Error('server must not be created after auth failure');
      },
    });

    try {
      await withHttpServer(app, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer test-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        });

        assert.equal(response.status, 401);
        const body = await parseJson(response);
        assert.equal(body.error, 'invalid_token');
        assert.doesNotMatch(JSON.stringify(body), /secret verifier detail/u);
        assert.doesNotMatch(logs.join('\n'), /secret verifier detail/u);
        assert.match(logs.join('\n'), /MCP_AUTHENTICATION_FAILED/u);
        assert.match(logs.join('\n'), /verifier/u);
      });
    } finally {
      console.error = originalConsoleError;
    }
  });
});

describe('request-scoped MCP server factory failures', () => {
  it(
    'normalizes local and authenticated factory throws without leaking or hanging',
    { timeout: 5_000 },
    async () => {
      const sentinel = 'SENTINEL_FACTORY_SECRET_STACK';
      const originalConsoleError = console.error;
      const logs: string[] = [];
      console.error = (...values) => {
        logs.push(format(...values));
      };
      const cases = [
        {
          name: 'local',
          app: createLocalHttpApp({
            serverFactory: () => {
              throw new Error(sentinel);
            },
          }),
          headers: new Headers(),
        },
        {
          name: 'authenticated',
          app: createHttpApp({
            resourceMetadataUrl,
            tokenVerifier: validTokenVerifier(),
            serverFactory: () => {
              throw new Error(sentinel);
            },
          }),
          headers: new Headers({ authorization: 'Bearer test-token' }),
        },
      ];

      try {
        for (const testCase of cases) {
          await withHttpServer(testCase.app, async (baseUrl) => {
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const headers = new Headers(testCase.headers);
              headers.set('accept', 'application/json, text/event-stream');
              headers.set('content-type', 'application/json');
              const response = await fetch(`${baseUrl}/mcp`, {
                method: 'POST',
                headers,
                body: JSON.stringify({}),
              });
              const text = await response.text();

              assert.equal(response.status, 500, testCase.name);
              assert.match(
                response.headers.get('content-type') ?? '',
                /^application\/json/u,
                testCase.name,
              );
              assert.doesNotMatch(text, new RegExp(sentinel, 'u'), testCase.name);
              assert.doesNotMatch(text, /Error:|at .*\.(?:ts|js):\d+/u, testCase.name);
              assert.deepEqual(JSON.parse(text), {
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal server error' },
                id: null,
              });
            }
          });
        }
        assert.doesNotMatch(logs.join('\n'), new RegExp(sentinel, 'u'));
        assert.match(logs.join('\n'), /MCP_REQUEST_FAILED/u);
        assert.match(logs.join('\n'), /factory/u);
      } finally {
        console.error = originalConsoleError;
      }
    },
  );
});
