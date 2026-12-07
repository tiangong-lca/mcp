import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createSupabaseJwtRuntimeFromEnv } from '../src/_shared/oauth_runtime.js';
import {
  SupabaseJwtTokenVerifier,
  type SupabaseClaimsVerifier,
} from '../src/_shared/supabase_jwt_verifier.js';
import { createHttpApp } from '../src/http_app.js';
import { withHttpServer } from './helpers/http-server.js';

const ISSUER = 'https://project.supabase.co/auth/v1';
const RESOURCE = new URL('https://mcp.example.com/mcp');
const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const NOW = 2_000_000_000_000;

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aud: 'authenticated',
    client_id: CLIENT_ID,
    exp: Math.floor(NOW / 1_000) + 300,
    iat: Math.floor(NOW / 1_000) - 30,
    iss: ISSUER,
    role: 'authenticated',
    scope: 'openid email offline_access',
    session_id: SESSION_ID,
    sub: USER_ID,
    ...overrides,
  };
}

function verifierFor(
  getClaims: SupabaseClaimsVerifier,
  allowedClientIds: ReadonlySet<string> = new Set([CLIENT_ID]),
): SupabaseJwtTokenVerifier {
  return new SupabaseJwtTokenVerifier({
    allowedClientIds,
    audience: 'authenticated',
    getClaims,
    issuer: ISSUER,
    now: () => NOW,
    resource: RESOURCE,
  });
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function makeJwt(
  payload: Record<string, unknown> = validClaims(),
  header: Record<string, unknown> = { alg: 'ES256', kid: 'kid-1', typ: 'JWT' },
  signature = 'c2lnbmF0dXJl',
): string {
  return [encodeBase64UrlJson(header), encodeBase64UrlJson(payload), signature].join('.');
}

async function signEs256Jwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${encodeBase64UrlJson(header)}.${encodeBase64UrlJson(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${Buffer.from(sig).toString('base64url')}`;
}

async function assertInvalid(getClaims: SupabaseClaimsVerifier, token = makeJwt()): Promise<void> {
  await assert.rejects(
    verifierFor(getClaims).verifyAccessToken(token),
    (error: unknown) =>
      error instanceof InvalidTokenError && error.message === 'Access token is invalid',
  );
}

describe('Supabase JWT access-token verifier', () => {
  it('returns a minimal MCP auth context for an admitted OAuth client', async () => {
    const token = makeJwt();
    const verifier = verifierFor(async () => ({ data: { claims: validClaims() }, error: null }));
    const result = await verifier.verifyAccessToken(token);

    assert.equal(result.token, token);
    assert.equal(result.clientId, CLIENT_ID);
    assert.deepEqual(result.scopes, ['openid', 'email', 'offline_access']);
    assert.equal(result.expiresAt, Math.floor(NOW / 1_000) + 300);
    assert.equal(result.resource?.href, RESOURCE.href);
    assert.deepEqual(result.extra, {
      authMethod: 'supabase_oauth_jwt',
      sessionId: SESSION_ID,
      subject: USER_ID,
    });
    assert.equal(JSON.stringify(result.extra).includes(token), false);
  });

  it('accepts an audience array containing authenticated', async () => {
    const claims = validClaims({ aud: ['authenticated', RESOURCE.href] });
    const verifier = verifierFor(async () => ({
      data: { claims },
      error: null,
    }));
    assert.equal((await verifier.verifyAccessToken(makeJwt(claims))).clientId, CLIENT_ID);
  });

  it('fails closed on provider errors, malformed claims, and every required claim boundary', async () => {
    await assertInvalid(async () => ({ data: null, error: new Error('provider detail') }));
    await assertInvalid(async () => ({ data: { claims: null }, error: null }));
    await assertInvalid(async () => ({
      data: { claims: validClaims(), header: { alg: 'HS256', kid: 'kid-1' } },
      error: null,
    }));

    for (const overrides of [
      { iss: 'https://other.supabase.co/auth/v1' },
      { aud: 'other' },
      { aud: ['other'] },
      { exp: Math.floor(NOW / 1_000) },
      { iat: Math.floor(NOW / 1_000) + 61 },
      { sub: 'not-a-uuid' },
      { role: 'anon' },
      { session_id: 'not-a-uuid' },
      { client_id: OTHER_CLIENT_ID },
      { client_id: undefined },
    ]) {
      await assertInvalid(async () => ({ data: { claims: validClaims(overrides) }, error: null }));
    }
  });

  it('rejects empty, malformed, non-ES256, missing-kid, and invalid-claim JWTs before calling Supabase', async () => {
    let calls = 0;
    const verifier = verifierFor(async () => {
      calls += 1;
      return { data: { claims: validClaims() }, error: null };
    });

    const rejectedTokens = [
      '',
      'not-a-jwt',
      'a.b',
      'a.b.c.d',
      'invalid!.base64.sig',
      makeJwt(validClaims(), { alg: 'HS256', kid: 'kid-1' }),
      makeJwt(validClaims(), { alg: 'RS256', kid: 'kid-1' }),
      makeJwt(validClaims(), { alg: 'none', kid: 'kid-1' }),
      makeJwt(validClaims(), { kid: 'kid-1' }),
      makeJwt(validClaims(), { alg: 'ES256' }),
      makeJwt(validClaims(), { alg: 'ES256', kid: '   ' }),
      makeJwt(validClaims({ iss: 'https://other.supabase.co/auth/v1' })),
      makeJwt(validClaims({ aud: 'other' })),
      makeJwt(validClaims({ client_id: OTHER_CLIENT_ID })),
      makeJwt(validClaims({ exp: Math.floor(NOW / 1_000) })),
      makeJwt(validClaims({ iat: Math.floor(NOW / 1_000) + 61 })),
      makeJwt(validClaims({ role: 'anon' })),
    ];

    for (const token of rejectedTokens) {
      await assert.rejects(verifier.verifyAccessToken(token), InvalidTokenError);
    }
    assert.equal(calls, 0);
  });
});

describe('direct Supabase OAuth resource server', () => {
  it('publishes Supabase authorization metadata and no local authorization server routes', async () => {
    const metadataUrl = 'http://localhost/.well-known/oauth-protected-resource/mcp';
    const resourceMetadata = {
      resource: 'http://localhost/mcp',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
      resource_name: 'TianGong LCA MCP',
      resource_documentation: 'https://docs.tiangong.earth/',
    };
    const app = createHttpApp({
      resourceMetadata,
      resourceMetadataUrl: metadataUrl,
      tokenVerifier: verifierFor(async () => ({ data: { claims: validClaims() }, error: null })),
    });

    await withHttpServer(app, async (baseUrl) => {
      const metadata = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(metadata.status, 200);
      assert.deepEqual(await metadata.json(), resourceMetadata);

      for (const path of [
        '/.well-known/oauth-authorization-server',
        '/authorize',
        '/token',
        '/revoke',
        '/oauth/callback',
      ]) {
        assert.equal((await fetch(`${baseUrl}${path}`)).status, 404, path);
      }
    });
  });

  it('builds runtime metadata from public stateless configuration', () => {
    const names = [
      'MCP_ALLOWED_ORIGINS_JSON',
      'MCP_OAUTH_ALLOWED_CLIENT_IDS_JSON',
      'MCP_PUBLIC_ORIGIN',
      'SUPABASE_BASE_URL',
      'SUPABASE_PUBLISHABLE_KEY',
    ] as const;
    const before = new Map(names.map((name) => [name, process.env[name]]));
    try {
      process.env.MCP_PUBLIC_ORIGIN = 'https://mcp.example.com';
      process.env.MCP_OAUTH_ALLOWED_CLIENT_IDS_JSON = JSON.stringify([CLIENT_ID]);
      process.env.MCP_ALLOWED_ORIGINS_JSON = JSON.stringify(['http://127.0.0.1:6276']);
      process.env.SUPABASE_BASE_URL = 'https://project.supabase.co';
      process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';

      const runtime = createSupabaseJwtRuntimeFromEnv();
      assert.deepEqual(runtime.resourceMetadata.authorization_servers, [ISSUER]);
      assert.equal(runtime.resourceMetadata.resource, RESOURCE.href);
      assert.deepEqual(runtime.allowedOrigins, [
        'https://mcp.example.com',
        'http://127.0.0.1:6276',
      ]);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  it('verifies real ES256 JWTs via JWKS only, blocks /auth/v1/user fallback, and prevents unknown-kid amplification', async () => {
    const names = [
      'MCP_ALLOWED_ORIGINS_JSON',
      'MCP_OAUTH_ALLOWED_CLIENT_IDS_JSON',
      'MCP_PUBLIC_ORIGIN',
      'SUPABASE_BASE_URL',
      'SUPABASE_PUBLISHABLE_KEY',
    ] as const;
    const before = new Map(names.map((name) => [name, process.env[name]]));
    const originalFetch = globalThis.fetch;

    try {
      process.env.MCP_PUBLIC_ORIGIN = 'https://mcp.example.com';
      process.env.MCP_OAUTH_ALLOWED_CLIENT_IDS_JSON = JSON.stringify([CLIENT_ID]);
      process.env.MCP_ALLOWED_ORIGINS_JSON = JSON.stringify([]);
      process.env.SUPABASE_BASE_URL = 'https://project.supabase.co';
      process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';

      const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
      );
      const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as Record<
        string,
        unknown
      >;
      publicJwk.kid = 'es256-key-1';
      publicJwk.alg = 'ES256';
      publicJwk.use = 'sig';

      const calls: Array<{ url: string; redirect?: RequestRedirect; hasSignal: boolean }> = [];
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push({
          url,
          redirect: init?.redirect,
          hasSignal: init?.signal instanceof AbortSignal,
        });
        if (url === 'https://project.supabase.co/auth/v1/.well-known/jwks.json') {
          return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected upstream auth fetch: ${url}`);
      };

      const runtime = createSupabaseJwtRuntimeFromEnv();
      const nowSeconds = Math.floor(Date.now() / 1_000);
      const liveClaims = validClaims({
        exp: nowSeconds + 300,
        iat: nowSeconds - 10,
      });

      // Forged HS256 / RS256 / wrong client_id tokens make zero upstream fetches.
      for (const forged of [
        makeJwt(liveClaims, { alg: 'HS256', kid: 'es256-key-1' }),
        makeJwt(liveClaims, { alg: 'RS256', kid: 'es256-key-1' }),
        makeJwt({ ...liveClaims, client_id: OTHER_CLIENT_ID }, { alg: 'ES256', kid: 'random-1' }),
      ]) {
        await assert.rejects(runtime.verifier.verifyAccessToken(forged), InvalidTokenError);
      }
      assert.equal(calls.length, 0);

      // Unknown ES256 kids fetch JWKS at most once within cooldown and never call /auth/v1/user.
      for (const unknownKid of ['unknown-kid-a', 'unknown-kid-b', 'unknown-kid-c']) {
        const forgedUnknown = makeJwt(liveClaims, { alg: 'ES256', kid: unknownKid });
        await assert.rejects(runtime.verifier.verifyAccessToken(forgedUnknown), InvalidTokenError);
      }
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, 'https://project.supabase.co/auth/v1/.well-known/jwks.json');
      assert.equal(calls[0]?.redirect, 'error');
      assert.equal(calls[0]?.hasSignal, true);

      // Genuine ES256 JWT verifies against the cached JWKS without any extra network fetch.
      const validSignedJwt = await signEs256Jwt(
        keyPair.privateKey,
        { alg: 'ES256', kid: 'es256-key-1', typ: 'JWT' },
        liveClaims,
      );
      const verified = await runtime.verifier.verifyAccessToken(validSignedJwt);
      assert.equal(verified.clientId, CLIENT_ID);
      assert.equal(calls.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [name, value] of before) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  it('keeps every retired authentication facility absent from active source and package config', () => {
    const environment = readFileSync('.env.example', 'utf8');
    const packageJson = readFileSync('package.json', 'utf8');
    const activeSources = [
      'src/http_app.ts',
      'src/_shared/oauth_runtime.ts',
      'src/_shared/supabase_jwt_verifier.ts',
    ]
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    const retiredPattern =
      /UPSTASH|MCP_AUTH_MODE|MCP_OAUTH_SESSION|SUPABASE_OAUTH_CLIENT_SECRET|COGNITO|password.?api.?key|opaque.?token|broker.?compat/iu;

    assert.doesNotMatch(environment, retiredPattern);
    assert.doesNotMatch(activeSources, retiredPattern);
    assert.doesNotMatch(packageJson, /@upstash\/redis/u);
    for (const path of [
      'src/auth_app.ts',
      'src/_shared/oauth_broker_store.ts',
      'src/_shared/supabase_oauth_broker.ts',
      'src/_shared/supabase_session.ts',
    ]) {
      assert.equal(existsSync(path), false, path);
    }
  });
});
