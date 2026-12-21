import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, renderHook } from '@testing-library/react';
import { ThemeProvider, useTheme } from '../ThemeContext';
import { AuthProvider, useAuth } from '../AuthContext';
import type { ReactNode } from 'react';

vi.mock('@/lib/wallet', () => ({
  connectWallet: vi.fn(),
  disconnectWallet: vi.fn().mockResolvedValue(undefined),
  signMessage: vi.fn(),
}));

function stubThrowingStorage() {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
}

describe('contexts with throwing localStorage (#698)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('ThemeProvider mounts and toggles in memory', () => {
    stubThrowingStorage();
    window.matchMedia = window.matchMedia || ((() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never);
    const wrapper = ({ children }: { children: ReactNode }) => <ThemeProvider>{children}</ThemeProvider>;
    const { result } = renderHook(() => useTheme(), { wrapper });
    act(() => result.current.setTheme('dark'));
    expect(result.current.theme).toBe('dark');
    expect(result.current.resolvedTheme).toBe('dark');
  });

  it('AuthProvider mounts and completes sign-in', async () => {
    stubThrowingStorage();
    const data = { user: { id: 1, walletAddress: null, email: 'a@b.co' }, token: 't', hasProfile: true };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
    const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider>{children}</AuthProvider>;
    const { result } = renderHook(() => useAuth(), { wrapper });
    expect(result.current.loading).toBe(false);
    await act(async () => { await result.current.verifyMagicLink('x'); });
    expect(result.current.user?.id).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe('AuthProvider value stability (#697)', () => {
  it('keeps the context value and actions referentially stable across parent rerenders', () => {
    const seen: unknown[] = [];
    const Probe = () => { seen.push(useAuth()); return null; };
    const { rerender } = render(<AuthProvider><Probe /></AuthProvider>);
    rerender(<AuthProvider><Probe /></AuthProvider>);
    const [a, b] = seen.slice(-2) as ReturnType<typeof useAuth>[];
    expect(b).toBe(a);
    expect(b.verifyMagicLink).toBe(a.verifyMagicLink);
  });
});
