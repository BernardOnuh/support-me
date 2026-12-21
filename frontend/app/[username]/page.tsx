import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import CreatorProfileClient from './CreatorProfileClient';
import { fetchCreatorSummary, type CreatorSummary } from './creator-summary';
import { DEFAULT_LOCALE, LOCALE_COOKIE_NAME, isSupportedLocale, type Locale } from '@/lib/locale';
import { profileUrl } from '@/lib/siteUrl';
import { SITE_URL } from '@/lib/site';

type ParamsPromise = Promise<{ username: string }>;

export async function generateMetadata({ params }: { params: ParamsPromise }): Promise<Metadata> {
  const { username } = await params;
  const { creator, status } = await fetchCreatorSummary(username);

  if (!creator) {
    return {
      title: status === 'not-found' ? 'Creator not found' : 'Creator profile',
      robots: {
        index: false,
        follow: false,
      },
    };
  }

  const name = creator.displayName || creator.username;
  const description = creator.bio?.trim() || `Support ${name} with a tip on SupportMe.`;
  const title = `Support ${name} (@${creator.username})`;

  // og:image / twitter:image come from the generated opengraph-image.tsx and
  // twitter-image.tsx next to this file (a 1200x630 card with the avatar).
  return {
    title,
    description,
    alternates: {
      // Canonicalise to the stored casing so /Alice and /alice do not look
      // like two different profiles when the API resolves usernames
      // case-insensitively (#459).
      canonical: `/${creator.username}`,
    },
    robots: {
      index: true,
      follow: true,
    },
    openGraph: {
      title,
      description,
      type: 'profile',
      siteName: 'SupportMe',
      url: `/${creator.username}`,
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
    },
  };
}

export default async function CreatorProfilePage({ params }: { params: ParamsPromise }) {
  const { username } = await params;
  const { creator, status } = await fetchCreatorSummary(username);
  if (status === 'not-found') notFound();

  const locale = await readLocaleCookie();

  return (
    <>
      {locale !== DEFAULT_LOCALE && (
        // app/layout.tsx renders <html lang="en">. Patch it while the HTML is
        // still being parsed so the first paint already has the reader's
        // language; CreatorProfileClient keeps it in sync after hydration.
        <script dangerouslySetInnerHTML={{ __html: `document.documentElement.lang=${JSON.stringify(locale)};` }} />
      )}
      {creator && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(buildCreatorJsonLd(creator)) }}
        />
      )}
      <CreatorProfileClient params={params} initialLocale={locale} />
    </>
  );
}

async function readLocaleCookie(): Promise<Locale> {
  const value = (await cookies()).get(LOCALE_COOKIE_NAME)?.value;
  return isSupportedLocale(value) ? value : DEFAULT_LOCALE;
}

function buildCreatorJsonLd(creator: CreatorSummary) {
  const name = creator.displayName || creator.username;
  const description = creator.bio?.trim() || `Support ${name} with a tip on SupportMe.`;
  const url = profileUrl(creator.username);

  return {
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    dateModified: creator.updatedAt,
    mainEntity: {
      '@type': 'Person',
      name,
      description,
      url,
      ...(creator.avatarUrl ? { image: creator.avatarUrl } : {}),
    },
  };
}
