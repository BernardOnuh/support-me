import { describe, it, expect, vi, afterEach } from 'vitest';
import { DEFAULT_SITE_URL, getSiteUrl, profileUrl } from '@/lib/siteUrl';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('getSiteUrl', () => {
  it('prefers NEXT_PUBLIC_SITE_URL when set', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://staging.example.com/');
    vi.stubEnv('VERCEL_URL', 'ignored.vercel.app');

    expect(getSiteUrl()).toBe('https://staging.example.com');
    expect(profileUrl('alice')).toBe('https://staging.example.com/alice');
  });

  it('uses the current browser origin when the env var is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    vi.stubEnv('VERCEL_URL', '');
    vi.stubGlobal('window', { location: { origin: 'https://preview-123.vercel.app' } });

    expect(getSiteUrl()).toBe('https://preview-123.vercel.app');
    expect(profileUrl('alice')).toBe('https://preview-123.vercel.app/alice');
  });

  it('uses VERCEL_URL on the server when the env var is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    vi.stubEnv('VERCEL_URL', 'support-me-git-preview.vercel.app');
    vi.stubGlobal('window', undefined);

    expect(getSiteUrl()).toBe('https://support-me-git-preview.vercel.app');
  });

  it('falls back to the production domain on the server without any env', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    vi.stubEnv('VERCEL_URL', '');
    vi.stubGlobal('window', undefined);

    expect(getSiteUrl()).toBe(DEFAULT_SITE_URL);
    expect(profileUrl('alice')).toBe(`${DEFAULT_SITE_URL}/alice`);
  });
});
