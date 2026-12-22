export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

export interface ApiFetchInit extends RequestInit {
  /**
   * Optional bearer token. When present it is sent as `Authorization: Bearer
   * <token>` unless the caller already supplied an Authorization header.
   */
  token?: string | null;
}

/** Resolve an API-relative path against API_URL; absolute URLs pass through. */
export function apiUrl(input: RequestInfo | URL | string): RequestInfo | URL {
  return typeof input === 'string' && input.startsWith('/') ? `${API_URL}${input}` : input;
}

function withAuthHeader(
  headers: HeadersInit | undefined,
  token: string | null | undefined
): HeadersInit | undefined {
  if (!token) return headers;

  if (headers instanceof Headers) {
    if (headers.has('Authorization')) return headers;
    const next = new Headers(headers);
    next.set('Authorization', `Bearer ${token}`);
    return next;
  }

  if (Array.isArray(headers)) {
    if (headers.some(([key]) => key.toLowerCase() === 'authorization')) return headers;
    return [...headers, ['Authorization', `Bearer ${token}`]];
  }

  if (headers) {
    if (Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) return headers;
    return { ...headers, Authorization: `Bearer ${token}` };
  }

  return { Authorization: `Bearer ${token}` };
}

/**
 * Single entry point for frontend -> backend requests (#695). Prepends API_URL
 * for relative paths, adds an optional bearer token, and includes credentials
 * (httpOnly session cookies) by default for cross-origin API requests (#366).
 */
export async function apiFetch(
  input: RequestInfo | URL | string,
  init: ApiFetchInit = {}
): Promise<Response> {
  const { token, ...rest } = init;
  const headers = withAuthHeader(rest.headers, token);
  return fetch(apiUrl(input), {
    ...rest,
    ...(headers !== undefined ? { headers } : {}),
    credentials: rest.credentials ?? 'include',
  });
}

/**
 * Open the backend's SSE stream through the same API_URL resolution as
 * apiFetch. EventSource cannot send custom headers/cookies cross-origin via
 * fetch options, so it stays a thin helper wrapping construction.
 */
export function createEventSource(path: string): EventSource {
  return new EventSource(apiUrl(path) as string);
}

interface ApiErrorPayload {
  error?: unknown;
  details?: Array<{ message?: unknown }>;
}

/**
 * Read an error message from a backend response defensively. Error responses
 * are not always JSON: a 502, a rate-limit page or an HTML error page makes
 * res.json() throw a SyntaxError, which would hide the fallback message.
 */
export async function readApiError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as ApiErrorPayload | null;
    if (!body || typeof body !== 'object') return fallback;

    // Validation errors carry the useful message on the first issue's
    // `details` entry (#387); the top-level `error` is often a generic label.
    if (Array.isArray(body.details)) {
      const first = body.details[0];
      if (first && typeof first.message === 'string' && first.message) {
        return first.message;
      }
    }

    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // Non-JSON body (HTML error page, empty 502, etc.): use the fallback.
  }
  return fallback;
}
