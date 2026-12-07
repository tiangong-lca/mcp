import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { createRequestSignal, readBoundedText } from './remote_fetch.js';
import { SupabaseJwtTokenVerifier } from './supabase_jwt_verifier.js';

const ClientIdsSchema = z.array(z.string().uuid()).min(1);
const OriginsSchema = z.array(z.url());
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_RESPONSE_MAX_BYTES = 256 * 1024;
const JWKS_REFETCH_COOLDOWN_MS = 30_000;

export type McpProtectedResourceMetadata = {
  authorization_servers: string[];
  bearer_methods_supported: string[];
  resource: string;
  resource_documentation: string;
  resource_name: string;
  scopes_supported: string[];
};

export type SupabaseJwtRuntime = {
  allowedOrigins: string[];
  resourceMetadata: McpProtectedResourceMetadata;
  resourceMetadataUrl: string;
  verifier: OAuthTokenVerifier;
};

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required by Supabase JWT authentication`);
  }
  return value;
}

function parseJsonEnv<T>(name: string, schema: z.ZodType<T>, fallback?: T): T {
  const value = process.env[name]?.trim();
  if (!value) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error(`${name} is required by Supabase JWT authentication`);
  }
  return schema.parse(JSON.parse(value));
}

function normalizedOrigin(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(
      'MCP_PUBLIC_ORIGIN must be an origin without credentials, path, query, or hash',
    );
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('MCP_PUBLIC_ORIGIN must use HTTPS except on loopback development hosts');
  }
  return url;
}

function normalizedSupabaseBaseUrl(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(
      'SUPABASE_BASE_URL must be an origin without credentials, path, query, or hash',
    );
  }
  if (url.protocol !== 'https:') {
    throw new Error('SUPABASE_BASE_URL must use HTTPS');
  }
  return url;
}

function normalizeAllowedOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('MCP_ALLOWED_ORIGINS_JSON entries must be origins');
  }
  return url.origin;
}

function createJwksOnlyFetch(jwksUrl: string): typeof fetch {
  let cachedBody: string | undefined;
  let cachedAt = 0;
  let inFlight: Promise<string> | undefined;

  return async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error('Blocked invalid Supabase auth request URL');
    }
    if (method !== 'GET' || parsedUrl.href !== jwksUrl) {
      throw new Error('Blocked non-JWKS Supabase auth request');
    }

    const now = Date.now();
    if (cachedBody !== undefined && now - cachedAt < JWKS_REFETCH_COOLDOWN_MS) {
      return new Response(cachedBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (!inFlight) {
      const requestSignal = createRequestSignal(undefined, JWKS_FETCH_TIMEOUT_MS);
      inFlight = (async () => {
        const response = await fetch(jwksUrl, {
          ...init,
          method: 'GET',
          redirect: 'error',
          signal: requestSignal,
        });
        if (response.redirected || !response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
        }
        const bodyText = await readBoundedText(
          response,
          JWKS_RESPONSE_MAX_BYTES,
          requestSignal,
          'JWKS response exceeded the byte limit.',
        );
        cachedBody = bodyText;
        cachedAt = Date.now();
        return bodyText;
      })().finally(() => {
        inFlight = undefined;
      });
    }

    const bodyText = await inFlight;
    return new Response(bodyText, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

export function createSupabaseJwtRuntimeFromEnv(): SupabaseJwtRuntime {
  const publicOrigin = normalizedOrigin(requireEnv('MCP_PUBLIC_ORIGIN'));
  const resourceUrl = new URL('/mcp', publicOrigin);
  const supabaseBaseUrl = normalizedSupabaseBaseUrl(requireEnv('SUPABASE_BASE_URL'));
  const issuer = new URL('/auth/v1', supabaseBaseUrl).href.replace(/\/$/u, '');
  const jwksUrl = new URL('/auth/v1/.well-known/jwks.json', supabaseBaseUrl).href;
  const allowedClientIds = new Set(
    parseJsonEnv('MCP_OAUTH_ALLOWED_CLIENT_IDS_JSON', ClientIdsSchema),
  );
  const configuredOrigins = parseJsonEnv('MCP_ALLOWED_ORIGINS_JSON', OriginsSchema, [] as string[]);
  const allowedOrigins = [
    publicOrigin.origin,
    ...configuredOrigins.map(normalizeAllowedOrigin),
  ].filter((origin, index, values) => values.indexOf(origin) === index);
  const supabase = createClient(supabaseBaseUrl.href, requireEnv('SUPABASE_PUBLISHABLE_KEY'), {
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: false,
    },
    global: {
      fetch: createJwksOnlyFetch(jwksUrl),
    },
  });
  const verifier = new SupabaseJwtTokenVerifier({
    allowedClientIds,
    audience: 'authenticated',
    getClaims: (token) => supabase.auth.getClaims(token),
    issuer,
    resource: resourceUrl,
  });
  const resourceMetadata: McpProtectedResourceMetadata = {
    resource: resourceUrl.href,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
    resource_name: 'TianGong LCA MCP',
    resource_documentation: 'https://docs.tiangong.earth/',
  };

  return {
    allowedOrigins,
    resourceMetadata,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', publicOrigin).href,
    verifier,
  };
}
