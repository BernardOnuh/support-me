'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { HugeiconsIcon } from '@hugeicons/react';
import { Menu01Icon, Cancel01Icon } from '@hugeicons/core-free-icons';
import { WalletMenu } from '@/components/WalletMenu';
import { ThemeToggle } from '@/components/ThemeToggle';
import { TestnetBadge } from '@/components/TestnetBadge';
import { useAuth } from '@/context/AuthContext';

const LINKS = [
  { href: '/#features', label: 'Features' },
  { href: '/#how-it-works', label: 'How it Works' },
  { href: '/discover', label: 'Discover' },
  { href: '/leaderboard', label: 'Leaderboard' },
];

interface PublicNavProps {
  /** Replaces the default "Connect Wallet" link shown to signed-out visitors. */
  connectAction?: ReactNode;
  showTestnetBadge?: boolean;
}

/**
 * Shared navbar for the public pages (landing, discover, leaderboard) (#703).
 * Links sit inline from the sm breakpoint up; below it they move into a
 * disclosure drawer that closes on Escape, on navigation and on link click.
 */
export function PublicNav({ connectAction, showTestnetBadge = true }: PublicNavProps) {
  const { user } = useAuth();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [prevPathname, setPrevPathname] = useState(pathname);
  const toggleRef = useRef<HTMLButtonElement>(null);

  const links = user ? [...LINKS, { href: '/app', label: 'App' }] : LINKS;

  // Close the drawer when the route changes (adjusting state during render,
  // per https://react.dev/learn/you-might-not-need-an-effect).
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        toggleRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const linkClass = (href: string) =>
    href === pathname
      ? 'font-bold text-primary underline underline-offset-4'
      : 'font-bold text-ink hover:text-primary transition';

  return (
    <nav
      aria-label="Main Navigation"
      style={{ top: 'var(--offline-banner-h, 0px)' }}
      className="sticky w-full z-50 bg-background border-b-4 border-ink"
    >
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex justify-between items-center gap-4">
        <div className="flex items-center gap-2">
          <Link
            href="/"
            className="text-xl sm:text-2xl font-extrabold font-display text-ink shrink-0 tracking-tight"
          >
            SupportMe
          </Link>
          {showTestnetBadge && <TestnetBadge />}
        </div>
        <div className="hidden sm:flex items-center gap-6">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className={linkClass(l.href)}>
              {l.label}
            </Link>
          ))}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <ThemeToggle />
          {user ? (
            <WalletMenu />
          ) : (
            connectAction ?? (
              <Link href="/" className="btn-brutal btn-brutal-primary text-sm sm:text-base">
                Connect Wallet
              </Link>
            )
          )}
          <button
            ref={toggleRef}
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-label="Toggle navigation menu"
            aria-expanded={open}
            aria-controls="public-nav-drawer"
            className="sm:hidden btn-brutal btn-brutal-white p-2 min-h-[44px] min-w-[44px] flex items-center justify-center"
          >
            <HugeiconsIcon icon={open ? Cancel01Icon : Menu01Icon} size={22} strokeWidth={2} />
          </button>
        </div>
      </div>
      {open && (
        <div
          id="public-nav-drawer"
          className="sm:hidden border-t-4 border-ink bg-background px-4 py-3 flex flex-col gap-1"
        >
          {links.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              onClick={() => setOpen(false)}
              className={`${linkClass(l.href)} py-3 min-h-[44px] flex items-center`}
            >
              {l.label}
            </Link>
          ))}
        </div>
      )}
    </nav>
  );
}
