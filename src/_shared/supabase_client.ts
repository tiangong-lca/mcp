import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { requireSupabaseBaseUrl, requireSupabasePublishableKey } from './config.js';
import { createBoundedFetch } from './remote_fetch.js';

export const DEFAULT_SUPABASE_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

export type CreateSupabaseClientOptions = {
  bearerKey?: string;
  signal?: AbortSignal;
  maxBytes?: number;
  tooLargeMessage?: string;
};

export function createSupabaseClient(options: CreateSupabaseClientOptions = {}): SupabaseClient {
  const accessToken = options.bearerKey?.trim() || undefined;

  return createClient(requireSupabaseBaseUrl(), requireSupabasePublishableKey(), {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      ...(accessToken
        ? {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        : {}),
      fetch: createBoundedFetch({
        signal: options.signal,
        maxBytes: options.maxBytes ?? DEFAULT_SUPABASE_RESPONSE_MAX_BYTES,
        redirect: 'error',
        tooLargeMessage: options.tooLargeMessage,
      }),
    },
  });
}
