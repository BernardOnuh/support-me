import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { API_URL, apiFetch, apiUrl, createEventSource, readApiError } from '../api';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiFetch', () => {
  it('includes credentials by default so the httpOnly session cookie is sent (#366, #695)', async () => {
    await apiFetch('/api/creators/me');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${API_URL}/api/creators/me`, {
      credentials: 'include',
    });
  });

  it('respects an explicit credentials mode', async () => {
    await apiFetch('/api/public', { credentials: 'omit' });

    expect(fetchMock).toHaveBeenCalledWith(`${API_URL}/api/public`, {
      credentials: 'omit',
    });
  });

  it('prefixes API-relative paths and leaves absolute URLs untouched', async () => {
    await apiFetch('/api/health?x=1');
    await apiFetch('https://example.test/api/things');

    expect(fetchMock.mock.calls[0][0]).toBe(`${API_URL}/api/health?x=1`);
    expect(fetchMock.mock.calls[1][0]).toBe('https://example.test/api/things');
  });

  it('adds a bearer token header when token is provided', async () => {
    await apiFetch('/api/creators/me', { token: 'jwt-token' });

    expect(fetchMock).toHaveBeenCalledWith(`${API_URL}/api/creators/me`, {
      headers: { Authorization: 'Bearer jwt-token' },
      credentials: 'include',
    });
  });

  it('merges the bearer token with plain-object, Headers and tuple-array headers', async () => {
    await apiFetch('/api/a', {
      token: 't',
      headers: { 'Content-Type': 'application/json' },
    });
    await apiFetch('/api/b', { token: 't', headers: new Headers({ 'X-Test': '1' }) });
    await apiFetch('/api/c', { token: 't', headers: [['X-Test', '1']] });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer t',
    });

    const headersB = fetchMock.mock.calls[1][1].headers as Headers;
    expect(headersB.get('X-Test')).toBe('1');
    expect(headersB.get('Authorization')).toBe('Bearer t');

    expect(fetchMock.mock.calls[2][1].headers).toEqual([
      ['X-Test', '1'],
      ['Authorization', 'Bearer t'],
    ]);
  });

  it('does not overwrite an existing Authorization header', async () => {
    await apiFetch('/api/auth/me', {
      token: 'ignored',
      headers: { authorization: 'Bearer explicit' },
    });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      authorization: 'Bearer explicit',
    });
  });

  it('sends no Authorization header when token is null', async () => {
    await apiFetch('/api/creators/me', { token: null, headers: { Accept: 'application/json' } });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Accept: 'application/json' });
  });

  it('does not forward the token option to fetch', async () => {
    await apiFetch('/api/creators/me', { token: 'jwt-token' });

    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('token');
  });
});

describe('apiUrl', () => {
  it('resolves relative paths against API_URL', () => {
    expect(apiUrl('/api/events')).toBe(`${API_URL}/api/events`);
    expect(apiUrl('https://example.test/x')).toBe('https://example.test/x');
  });
});

describe('createEventSource', () => {
  it('opens the stream at the resolved backend URL', () => {
    const FakeEventSource = vi.fn();
    vi.stubGlobal('EventSource', FakeEventSource);

    createEventSource('/api/events');

    expect(FakeEventSource).toHaveBeenCalledWith(`${API_URL}/api/events`);
  });
});

describe('readApiError', () => {
  it('reads the error message from a JSON body', async () => {
    const res = new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 });

    await expect(readApiError(res, 'fallback')).resolves.toBe('Too many requests');
  });

  it('prefers the first validation details message (#387)', async () => {
    const res = new Response(
      JSON.stringify({
        error: 'Validation failed',
        details: [{ path: 'username', message: 'This username is reserved' }],
      }),
      { status: 400 }
    );

    await expect(readApiError(res, 'fallback')).resolves.toBe('This username is reserved');
  });

  it('falls back when the response is not JSON (e.g. an HTML 502 page)', async () => {
    const res = new Response('<html>Bad gateway</html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    });

    await expect(readApiError(res, 'fallback')).resolves.toBe('fallback');
  });

  it('falls back when the JSON body has no usable message', async () => {
    await expect(
      readApiError(new Response(JSON.stringify({ error: 42 }), { status: 400 }), 'fallback')
    ).resolves.toBe('fallback');
    await expect(
      readApiError(new Response('', { status: 500 }), 'fallback')
    ).resolves.toBe('fallback');
  });
});
