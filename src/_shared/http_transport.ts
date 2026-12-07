import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Express, Request, Response } from 'express';

const LOOPBACK_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.origin === origin &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === '/' &&
    LOOPBACK_ORIGIN_HOSTS.has(url.hostname)
  );
}

export function installCors(
  app: Express,
  allowedOrigins?: ReadonlySet<string> | ((origin: string) => boolean),
): void {
  const isAllowed =
    typeof allowedOrigins === 'function'
      ? allowedOrigins
      : allowedOrigins
        ? (origin: string) => allowedOrigins.has(origin)
        : undefined;

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isAllowed && !isAllowed(origin)) {
      res.status(403).json({
        error: 'origin_not_allowed',
        error_description: 'The request origin is not allowed',
      });
      return;
    }
    if (origin) {
      res.header('Access-Control-Allow-Origin', isAllowed ? origin : '*');
      res.vary('Origin');
    } else if (!isAllowed) {
      res.header('Access-Control-Allow-Origin', '*');
    }
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-Id',
    );
    res.header('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    next();
  });
}

export async function handleStatelessMcpRequest(
  req: Request,
  res: Response,
  serverFactory: () => McpServer,
): Promise<void> {
  let server: McpServer | undefined;
  let transport: StreamableHTTPServerTransport | undefined;
  let failureCategory: 'factory' | 'transport' = 'factory';
  let closing = false;
  const close = () => {
    if (closing) {
      return;
    }
    closing = true;
    const closeTasks: Array<Promise<void>> = [];
    if (transport) {
      closeTasks.push(transport.close());
    }
    if (server) {
      closeTasks.push(server.close());
    }
    void Promise.allSettled(closeTasks);
  };

  res.once('close', close);

  try {
    server = serverFactory();
    failureCategory = 'transport';
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    console.error('MCP_REQUEST_FAILED', { category: failureCategory });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal server error',
        },
        id: null,
      });
    }
  }
}

export function installMcpMethodGuards(app: Express): void {
  const reject = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed.',
      },
      id: null,
    });
  };

  app.get('/mcp', reject);
  app.delete('/mcp', reject);
}

export function installHealthRoute(app: Express): void {
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });
}
