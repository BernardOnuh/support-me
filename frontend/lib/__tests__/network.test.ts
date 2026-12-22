import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  NetworkError,
  isNetworkError,
  fetchWithRetry,
  subscribeToNetworkFailure,
  getLastNetworkFailure,
  clearNetworkFailure,
} from '../network';
import { notify } from '../notify';

vi.mock('../notify', () => ({
  notify: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const mockNotifyError = vi.mocked(notify.error);
const mockNotifySuccess = vi.mocked(notify.success);
const fetchMock = vi.fn();

const FAILURE_MESSAGE = 'Could not reach the server. Check your connection, then try again.';

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

async function failOnce(url = 'https://example.test/api/things'): Promise<NetworkError> {
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const err = await fetchWithRetry(url).catch((e: unknown) => e);
  if (!isNetworkError(err)) throw new Error('expected fetchWithRetry to throw a NetworkError');
  return err;
}

beforeEach(() => {
  clearNetworkFailure();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  mockNotifyError.mockClear();
  mockNotifySuccess.mockClear();
});

afterEach(() => {
  clearNetworkFailure();
  vi.unstubAllGlobals();
});

describe('NetworkError', () => {
  it('carries the message, name and retry callback', async () => {
    const retry = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const err = new NetworkError('offline', retry);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('NetworkError');
    expect(err.message).toBe('offline');
    expect(err.retry).toBe(retry);
    await expect(err.retry()).resolves.toMatchObject({ status: 200 });
  });

  it('isNetworkError only matches real NetworkError instances', () => {
    expect(isNetworkError(new NetworkError('x', async () => new Response()))).toBe(true);
    expect(isNetworkError(new Error('x'))).toBe(false);
    expect(isNetworkError({ name: 'NetworkError', message: 'x' })).toBe(false);
    expect(isNetworkError('NetworkError')).toBe(false);
    expect(isNetworkError(null)).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
  });
});

describe('fetchWithRetry', () => {
  it('returns the response and passes input and init through with credentials included by default', async () => {
    const response = new Response('{}', { status: 200 });
    fetchMock.mockResolvedValueOnce(response);
    const init = { method: 'POST', body: '{"a":1}' };

    await expect(fetchWithRetry('https://example.test/api/things', init)).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://example.test/api/things', {
      ...init,
      credentials: 'include',
    });
    expect(getLastNetworkFailure()).toBeNull();
    expect(mockNotifyError).not.toHaveBeenCalled();
  });

  it('forwards a bearer token to the underlying apiFetch request', async () => {
    const response = new Response('{}', { status: 200 });
    fetchMock.mockResolvedValueOnce(response);

    await fetchWithRetry('/api/creators/me', { token: 'jwt-token' });

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:4000/api/creators/me', {
      headers: { Authorization: 'Bearer jwt-token' },
      credentials: 'include',
    });
  });

  it('returns HTTP error responses as-is instead of treating them as network failures', async () => {
    const response = new Response('Server Error', { status: 500 });
    fetchMock.mockResolvedValueOnce(response);

    await expect(fetchWithRetry('https://example.test/api/things')).resolves.toBe(response);
    expect(getLastNetworkFailure()).toBeNull();
    expect(mockNotifyError).not.toHaveBeenCalled();
  });

  it('throws a NetworkError, stores the failure and shows a Retry toast on a network failure', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);

    const err = await failOnce();

    expect(err.message).toBe(FAILURE_MESSAGE);
    expect(getLastNetworkFailure()).toEqual({ message: FAILURE_MESSAGE, retry: err.retry });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(mockNotifyError).toHaveBeenCalledTimes(1);
    expect(mockNotifyError).toHaveBeenCalledWith(
      'Connection problem',
      FAILURE_MESSAGE,
      expect.objectContaining({
        action: expect.objectContaining({ label: 'Retry' }),
      })
    );
    unsubscribe();
  });

  it('passes an AbortError through untouched, with no stored failure or toast', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);
    const aborted = abortError();
    fetchMock.mockRejectedValueOnce(aborted);

    await expect(fetchWithRetry('https://example.test/api/things')).rejects.toBe(aborted);
    expect(getLastNetworkFailure()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    expect(mockNotifyError).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('clears a stored failure when a later request succeeds', async () => {
    await failOnce();
    expect(getLastNetworkFailure()).not.toBeNull();

    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await fetchWithRetry('https://example.test/api/things');

    expect(getLastNetworkFailure()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe('NetworkError retry', () => {
  it('re-runs the same request and clears the failure when it succeeds', async () => {
    const init = { method: 'POST', body: '{"a":1}' };
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const err = await fetchWithRetry('https://example.test/api/things', init).catch(
      (e: unknown) => e
    );
    if (!isNetworkError(err)) throw new Error('expected a NetworkError');

    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);
    const response = new Response('{}', { status: 200 });
    fetchMock.mockResolvedValueOnce(response);

    await expect(err.retry()).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('https://example.test/api/things', {
      ...init,
      credentials: 'include',
    });
    expect(getLastNetworkFailure()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('re-arms with a fresh NetworkError when the retry fails again', async () => {
    const first = await failOnce();

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const second = await first.retry().catch((e: unknown) => e);

    expect(isNetworkError(second)).toBe(true);
    if (!isNetworkError(second)) return;
    expect(second).not.toBe(first);
    expect(second.retry).not.toBe(first.retry);
    expect(getLastNetworkFailure()?.retry).toBe(second.retry);
    expect(mockNotifyError).toHaveBeenCalledTimes(2);

    // The re-armed retry is a working one, not a dead copy of the first.
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await expect(second.retry()).resolves.toMatchObject({ status: 200 });
    expect(getLastNetworkFailure()).toBeNull();
  });

  it('passes an AbortError from the retry through and keeps the stored failure', async () => {
    const err = await failOnce();
    const aborted = abortError();
    fetchMock.mockRejectedValueOnce(aborted);

    await expect(err.retry()).rejects.toBe(aborted);
    expect(getLastNetworkFailure()?.retry).toBe(err.retry);
    // No second toast: an abort is the caller cancelling, not a new failure.
    expect(mockNotifyError).toHaveBeenCalledTimes(1);
  });

  it('the toast Retry action re-runs the request and reports success', async () => {
    await failOnce();
    const options = mockNotifyError.mock.calls[0][2] as {
      action: { label: string; onClick: () => void };
    };
    expect(options.action.label).toBe('Retry');

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    options.action.onClick();

    await vi.waitFor(() => expect(mockNotifySuccess).toHaveBeenCalledWith('Request succeeded'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getLastNetworkFailure()).toBeNull();
  });

  it('the toast Retry action surfaces a fresh failure instead of success when it fails again', async () => {
    const first = await failOnce();
    const options = mockNotifyError.mock.calls[0][2] as {
      action: { label: string; onClick: () => void };
    };

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    options.action.onClick();

    await vi.waitFor(() => expect(mockNotifyError).toHaveBeenCalledTimes(2));
    expect(mockNotifySuccess).not.toHaveBeenCalled();
    expect(getLastNetworkFailure()).not.toBeNull();
    expect(getLastNetworkFailure()?.retry).not.toBe(first.retry);
  });
});

describe('subscribeToNetworkFailure / clearNetworkFailure', () => {
  it('notifies every subscriber and stops after unsubscribe', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const unsubFirst = subscribeToNetworkFailure(first);
    const unsubSecond = subscribeToNetworkFailure(second);

    await failOnce();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    unsubFirst();
    clearNetworkFailure();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    unsubSecond();
    await failOnce();
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('clearing with nothing stored is a no-op that does not notify', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);

    clearNetworkFailure();
    clearNetworkFailure();

    expect(getLastNetworkFailure()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('clearing a stored failure notifies once, then becomes a no-op', async () => {
    await failOnce();
    const listener = vi.fn();
    const unsubscribe = subscribeToNetworkFailure(listener);

    clearNetworkFailure();
    expect(getLastNetworkFailure()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);

    clearNetworkFailure();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
