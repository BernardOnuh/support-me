import type { MetadataRoute } from 'next';
import { getSiteUrl } from '@/lib/siteUrl';

export default function robots(): MetadataRoute.Robots {
  const baseUrl = getSiteUrl();

import { SITE_URL as baseUrl } from '@/lib/site';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/'],
        disallow: [
          '/dashboard',
          '/settings',
          '/admin',
          '/activity',
          '/app',
          '/app/*',
          '/auth',
          '/auth/*',
          '/api/*',
          // Receipt pages contain transaction details meant for the recipient.
          '/receipt',
          '/receipt/*',
        ],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
