export const DEFAULT_REMOTE_TIMEOUT_MS = 15_000;
export const DEFAULT_REMOTE_RESPONSE_MAX_BYTES = 1024 * 1024;

export function createRequestSignal(
  callerSignal?: AbortSignal,
  timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  tooLargeMessage: string,
): Promise<Buffer> {
  const length = response.headers.get('content-length')?.trim();
  if (
    length !== undefined &&
    length !== '' &&
    (!/^\d+$/u.test(length) || Number(length) > maxBytes)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(tooLargeMessage);
  }

  const body = response.body;
  if (!body) {
    return Buffer.alloc(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });

  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        break;
      }
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        throw new Error(tooLargeMessage);
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  tooLargeMessage: string,
): Promise<string> {
  const bytes = await readBoundedBytes(response, maxBytes, signal, tooLargeMessage);
  return bytes.toString('utf8');
}

export function createBoundedFetch(
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
    redirect?: RequestRedirect;
    tooLargeMessage?: string;
  } = {},
): typeof fetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_REMOTE_RESPONSE_MAX_BYTES;
  const tooLargeMessage = options.tooLargeMessage ?? 'Remote response exceeded the byte limit.';

  return async (input, init) => {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (options.signal) {
      signals.push(options.signal);
    }
    if (init?.signal) {
      signals.push(init.signal);
    }
    const combinedSignal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const response = await fetch(input, {
      ...init,
      ...(options.redirect ? { redirect: options.redirect } : {}),
      signal: combinedSignal,
    });
    if (
      options.redirect === 'error' &&
      (response.redirected || (response.status >= 300 && response.status < 400))
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Remote redirect rejected (HTTP ${response.status}).`);
    }
    const bytes = await readBoundedBytes(response, maxBytes, combinedSignal, tooLargeMessage);
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(
      bytes.byteLength === 0 && (response.status === 204 || response.status === 304)
        ? null
        : new Uint8Array(bytes),
      {
        status: response.status,
        statusText: response.statusText,
        headers,
      },
    );
  };
}
