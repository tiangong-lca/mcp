import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { z } from 'zod';

const SupabaseJwtHeaderSchema = z
  .object({
    alg: z.literal('ES256'),
    kid: z.string().trim().min(1),
  })
  .passthrough();

const SupabaseAccessClaimsSchema = z
  .object({
    aud: z.union([z.string(), z.array(z.string())]),
    client_id: z.string().uuid(),
    exp: z.number().int(),
    iat: z.number().int(),
    iss: z.string(),
    role: z.literal('authenticated'),
    session_id: z.string().uuid(),
    sub: z.string().uuid(),
    scope: z.string().optional(),
  })
  .passthrough();

type ClaimsVerificationResult = {
  data: { claims?: unknown; header?: unknown } | null;
  error: unknown;
};

export type SupabaseClaimsVerifier = (token: string) => Promise<ClaimsVerificationResult>;

export type SupabaseJwtVerifierOptions = {
  allowedClientIds: ReadonlySet<string>;
  audience: string;
  clockSkewSeconds?: number;
  getClaims: SupabaseClaimsVerifier;
  issuer: string;
  now?: () => number;
  resource: URL;
};

function invalidToken(): InvalidTokenError {
  return new InvalidTokenError('Access token is invalid');
}

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/u;

function decodeBase64UrlJson(segment: string): unknown {
  if (!BASE64URL_SEGMENT.test(segment) || segment.length % 4 === 1) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function decodeUnverifiedJwt(token: string): { header: unknown; payload: unknown } | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [rawHeader, rawPayload, rawSignature] = parts;
  if (!rawSignature || !BASE64URL_SEGMENT.test(rawSignature) || rawSignature.length % 4 === 1) {
    return null;
  }
  const header = decodeBase64UrlJson(rawHeader);
  const payload = decodeBase64UrlJson(rawPayload);
  if (!header || !payload) {
    return null;
  }
  return { header, payload };
}

function scopesFromClaim(scope: string | undefined): string[] {
  if (!scope) {
    return [];
  }
  return scope
    .split(' ')
    .map((value) => value.trim())
    .filter((value, index, values) => value.length > 0 && values.indexOf(value) === index);
}

export class SupabaseJwtTokenVerifier implements OAuthTokenVerifier {
  readonly #allowedClientIds: ReadonlySet<string>;
  readonly #audience: string;
  readonly #clockSkewSeconds: number;
  readonly #getClaims: SupabaseClaimsVerifier;
  readonly #issuer: string;
  readonly #now: () => number;
  readonly #resource: URL;

  constructor(options: SupabaseJwtVerifierOptions) {
    this.#allowedClientIds = options.allowedClientIds;
    this.#audience = options.audience;
    this.#clockSkewSeconds = options.clockSkewSeconds ?? 60;
    this.#getClaims = options.getClaims;
    this.#issuer = options.issuer;
    this.#now = options.now ?? Date.now;
    this.#resource = new URL(options.resource.href);
  }

  #validateClaims(rawClaims: unknown): z.infer<typeof SupabaseAccessClaimsSchema> {
    const parsed = SupabaseAccessClaimsSchema.safeParse(rawClaims);
    if (!parsed.success) {
      throw invalidToken();
    }

    const claims = parsed.data;
    const nowSeconds = Math.floor(this.#now() / 1_000);
    const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
    if (
      claims.iss !== this.#issuer ||
      !audiences.includes(this.#audience) ||
      claims.exp <= nowSeconds ||
      claims.iat > nowSeconds + this.#clockSkewSeconds ||
      !this.#allowedClientIds.has(claims.client_id)
    ) {
      throw invalidToken();
    }

    return claims;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!token) {
      throw invalidToken();
    }

    const unverified = decodeUnverifiedJwt(token);
    if (!unverified || !SupabaseJwtHeaderSchema.safeParse(unverified.header).success) {
      throw invalidToken();
    }
    this.#validateClaims(unverified.payload);

    const { data, error } = await this.#getClaims(token);
    if (error) {
      throw invalidToken();
    }
    if (data?.header !== undefined && !SupabaseJwtHeaderSchema.safeParse(data.header).success) {
      throw invalidToken();
    }

    const claims = this.#validateClaims(data?.claims);

    return {
      token,
      clientId: claims.client_id,
      scopes: scopesFromClaim(claims.scope),
      expiresAt: claims.exp,
      resource: new URL(this.#resource.href),
      extra: {
        authMethod: 'supabase_oauth_jwt',
        sessionId: claims.session_id,
        subject: claims.sub,
      },
    };
  }
}
