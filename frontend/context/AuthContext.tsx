'use client';

import { createContext, useCallback, useContext, useMemo, useState, useEffect, ReactNode } from 'react';
import { safeStorage } from '@/lib/safeStorage';
import { connectWallet, disconnectWallet, signMessage } from '@/lib/wallet';
import { apiFetch, readApiError } from '@/lib/api';

interface User {
  id: number;
  walletAddress: string | null;
  email?: string | null;
}

function isStoredUser(value: unknown): value is User {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const user = value as Record<string, unknown>;
  return (
    typeof user.id === 'number' && Number.isSafeInteger(user.id) && user.id > 0 &&
    // Twitter and magic-link accounts legitimately have no wallet yet.
    (typeof user.walletAddress === 'string' || user.walletAddress === null) &&
    (user.email === undefined || user.email === null || typeof user.email === 'string')
  );
}

interface LoginResult {
  user: User;
  token: string;
  hasProfile: boolean;
  username?: string;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  loading: boolean;
  loginWithWallet: () => Promise<LoginResult>;
  getTwitterRedirectUrl: () => Promise<string>;
  completeTwitterLogin: (code: string, state: string) => Promise<LoginResult>;
  requestMagicLink: (email: string) => Promise<void>;
  verifyMagicLink: (token: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  // Starts true and flips to false at the end of the mount effect below, so
  // it also doubles as the "has the client-only mount effect run yet" flag
  // (needed to avoid an SSR/hydration mismatch) without a separate `mounted`
  // state — the two were never observably different.
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const syncSessionFromStorage = () => {
      const savedToken = safeStorage.get('authToken');
      const savedUser = safeStorage.get('authUser');

      // The session token lives in an httpOnly cookie (#366), so it is not
      // (and must not be) persisted in localStorage. The user profile is the
      // only piece we keep client-side, so a reload must restore the session
      // from `authUser` alone — requiring `authToken` here was the regression
      // that dropped every signed-in session on refresh.
      if (savedUser) {
        try {
          const parsed = JSON.parse(savedUser);
          if (!isStoredUser(parsed)) throw new Error('invalid user');
          setUser(parsed);
          setToken(savedToken && savedToken.length > 0 ? savedToken : null);
        } catch {
          // Clear invalid stored data
          safeStorage.remove('authToken');
          safeStorage.remove('authUser');
          setToken(null);
          setUser(null);
        }
        return;
      }

      // A stray token without a user profile is not a usable session.
      if (savedToken) {
        safeStorage.remove('authToken');
      }
      setToken(null);
      setUser(null);
    };

    // One-time sync FROM an external system (localStorage) on mount, which is
    // exactly what effects are for — not a derived-state anti-pattern. This
    // can't move to a `useState` lazy initializer because `localStorage`
    // isn't available during SSR; reading it outside an effect would cause a
    // hydration mismatch.
    syncSessionFromStorage();

    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'authToken' || event.key === 'authUser' || event.key === null) {
        syncSessionFromStorage();
      }
    };

    window.addEventListener('storage', handleStorage);
    // Marks the one-time storage sync above as complete.
    setLoading(false);

    return () => {
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  // Every sign-in method (wallet, Twitter, magic link) ends the same way:
  // the backend returns the same LoginResult shape, so persisting the
  // session is identical regardless of how the user proved their identity.
  // Session tokens are held in httpOnly cookies (#366) and not in localStorage.
  const persistSession = useCallback((data: LoginResult): LoginResult => {
    setToken(data.token);
    setUser(data.user);
    safeStorage.remove('authToken');
    safeStorage.set('authUser', JSON.stringify(data.user));
    return data;
  }, []);

  const loginWithWallet = useCallback(async (): Promise<LoginResult> => {
    const address = await connectWallet();
    if (!address) {
      // connectWallet() resolves null when the user closes the wallet picker
      // without connecting (see lib/wallet.ts) -- categorized as a user
      // cancellation, not a missing-wallet error.
      throw new Error('The wallet connection was cancelled.');
    }

    const challengeRes = await apiFetch('/api/auth/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletAddress: address }),
    });
    if (!challengeRes.ok) {
      throw new Error(await readApiError(challengeRes, 'Failed to start sign-in challenge'));
    }
    const { message } = await challengeRes.json();

    const signedMessage = await signMessage(message, address);

    const verifyRes = await apiFetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletAddress: address, signedMessage }),
    });
    if (!verifyRes.ok) {
      throw new Error(await readApiError(verifyRes, 'Sign-in verification failed'));
    }
    const data: LoginResult = await verifyRes.json();

    return persistSession(data);
  }, [persistSession]);

  const getTwitterRedirectUrl = useCallback(async (): Promise<string> => {
    const res = await apiFetch('/api/auth/twitter');
    if (!res.ok) {
      throw new Error(await readApiError(res, 'Failed to start Twitter sign-in'));
    }
    const { redirectUrl } = await res.json();
    return redirectUrl;
  }, []);

  const completeTwitterLogin = useCallback(async (code: string, state: string): Promise<LoginResult> => {
    const params = new URLSearchParams({ code, state });
    const res = await apiFetch(`/api/auth/twitter/callback?${params.toString()}`);
    if (!res.ok) {
      throw new Error(await readApiError(res, 'Twitter sign-in failed'));
    }
    const data: LoginResult = await res.json();

    return persistSession(data);
  }, [persistSession]);

  const requestMagicLink = useCallback(async (email: string): Promise<void> => {
    const res = await apiFetch('/api/auth/magic-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) {
      throw new Error(await readApiError(res, 'Failed to send magic link'));
    }
  }, []);

  const verifyMagicLink = useCallback(async (token: string): Promise<LoginResult> => {
    const res = await apiFetch('/api/auth/magic-link/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      throw new Error(await readApiError(res, 'This magic link is invalid or has expired'));
    }
    const data: LoginResult = await res.json();

    return persistSession(data);
  }, [persistSession]);

  const logout = useCallback(async () => {
    const res = await apiFetch('/api/auth/logout', {
      method: 'POST',
    });
    if (!res.ok) {
      throw new Error('The server could not end your session.');
    }

    setUser(null);
    setToken(null);
    safeStorage.remove('authToken');
    safeStorage.remove('authUser');
    void disconnectWallet().catch(() => {});
  }, []);

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      loginWithWallet,
      getTwitterRedirectUrl,
      completeTwitterLogin,
      requestMagicLink,
      verifyMagicLink,
      logout,
    }),
    [user, token, loading, loginWithWallet, getTwitterRedirectUrl, completeTwitterLogin, requestMagicLink, verifyMagicLink, logout],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
}
