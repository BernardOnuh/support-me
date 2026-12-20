import { describe, it, expect, afterEach, vi } from 'vitest';

describe('SITE_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('falls back to the default site URL when NEXT_PUBLIC_SITE_URL is unset', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    vi.resetModules();
    const { SITE_URL } = await import('../site');
    expect(SITE_URL).toBe('https://support-mee.vercel.app');
  });

  it('uses NEXT_PUBLIC_SITE_URL when set', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://example.com');
    vi.resetModules();
    const { SITE_URL } = await import('../site');
    expect(SITE_URL).toBe('https://example.com');
  });

  it('strips a trailing slash', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://example.com/');
    vi.resetModules();
    const { SITE_URL } = await import('../site');
    expect(SITE_URL).toBe('https://example.com');
  });
});
