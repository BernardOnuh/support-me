const DEFAULT_SITE_URL = 'https://support-mee.vercel.app';

/** The site's canonical base URL, normalized to have no trailing slash. */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
