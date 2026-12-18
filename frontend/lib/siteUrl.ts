export const DEFAULT_SITE_URL = 'https://support-mee.vercel.app';

function normalizeSiteUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProtocol.replace(/\/+$/, '');
}

function browserOrigin(): string {
  if (typeof window === 'undefined') return '';
  const origin = window.location?.origin;
  // Opaque origins (sandboxed pages, some test environments) report "null".
  if (!origin || origin === 'null') return '';
  return normalizeSiteUrl(origin);
}

/**
 * The public origin of this deployment, shared by profile links, QR codes,
 * share cards, and metadata so they always point at the same environment.
 *
 * Order: NEXT_PUBLIC_SITE_URL, then the current browser origin,
 * then VERCEL_URL (server-side previews), then the production domain.
 */
export function getSiteUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) {
    const normalized = normalizeSiteUrl(configured);
    if (normalized) return normalized;
  }

  const origin = browserOrigin();
  if (origin) return origin;

  const vercelUrl = process.env.VERCEL_URL;
  if (vercelUrl) {
    const normalized = normalizeSiteUrl(vercelUrl);
    if (normalized) return normalized;
  }

  return DEFAULT_SITE_URL;
}

export function profileUrl(username: string): string {
  return `${getSiteUrl()}/${username}`;
}
