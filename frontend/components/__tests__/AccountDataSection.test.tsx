import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccountDataSection } from '@/components/AccountDataSection';
import { fetchWithRetry } from '@/lib/network';
import { notify } from '@/lib/notify';

const logout = vi.fn();
let mockToken: string | null = 'tok';
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: mockToken, logout }),
}));
vi.mock('@/lib/notify', () => ({
  notify: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/network', () => ({
  fetchWithRetry: vi.fn(),
  isNetworkError: () => false,
}));

describe('AccountDataSection deletion', () => {
  beforeEach(() => {
    mockToken = 'tok';
    logout.mockReset().mockResolvedValue(undefined);
    vi.mocked(fetchWithRetry).mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.mocked(notify.error).mockReset();
  });

  it('requires typing DELETE in the confirmation dialog before deleting', async () => {
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: 'Delete account…' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete your account?' });
    const confirm = within(dialog).getByRole('button', { name: 'Permanently delete my data' });
    expect(confirm).toBeDisabled();

    await user.type(within(dialog).getByLabelText(/to confirm/i), 'DELETE');
    await user.click(confirm);

    await waitFor(() => expect(logout).toHaveBeenCalled());
    expect(fetchWithRetry).toHaveBeenCalledWith(
      expect.stringContaining('/api/account/delete'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ confirm: 'DELETE' }) })
    );
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('clears the typed confirmation when cancelled', async () => {
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: 'Delete account…' }));
    await user.type(screen.getByLabelText(/to confirm/i), 'DEL');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Delete account…' }));

    expect(screen.getByLabelText(/to confirm/i)).toHaveValue('');
    expect(fetchWithRetry).not.toHaveBeenCalled();
  });

  it('still attempts export after a reload when the in-memory token is null, sending credentials', async () => {
    mockToken = null;
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: /export my data/i }));

    await waitFor(() => expect(fetchWithRetry).toHaveBeenCalled());
    const [, init] = vi.mocked(fetchWithRetry).mock.calls[0];
    // With no in-memory token the helper sends no bearer header and relies on
    // the session cookie (credentials are added by apiFetch/fetchWithRetry).
    expect(init?.token ?? null).toBeNull();
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
  });

  it('shows a sign-in-again error when export gets a 401 with a null token', async () => {
    mockToken = null;
    vi.mocked(fetchWithRetry).mockResolvedValue(new Response('{}', { status: 401 }));
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: /export my data/i }));

    await waitFor(() =>
      expect(notify.error).toHaveBeenCalledWith('Could not export your data', expect.any(Error))
    );
    const [, error] = vi.mocked(notify.error).mock.calls[0];
    expect((error as Error).message).toBe('Please sign in again');
  });

  it('still attempts deletion after a reload when the in-memory token is null, sending credentials', async () => {
    mockToken = null;
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: 'Delete account…' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete your account?' });
    await user.type(within(dialog).getByLabelText(/to confirm/i), 'DELETE');
    await user.click(within(dialog).getByRole('button', { name: 'Permanently delete my data' }));

    await waitFor(() => expect(fetchWithRetry).toHaveBeenCalled());
    const [, init] = vi.mocked(fetchWithRetry).mock.calls[0];
    expect(init?.token ?? null).toBeNull();
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
  });

  it('shows a sign-in-again error when deletion gets a 401 with a null token', async () => {
    mockToken = null;
    vi.mocked(fetchWithRetry).mockResolvedValue(new Response('{}', { status: 401 }));
    const user = userEvent.setup();
    render(<AccountDataSection />);

    await user.click(screen.getByRole('button', { name: 'Delete account…' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete your account?' });
    await user.type(within(dialog).getByLabelText(/to confirm/i), 'DELETE');
    await user.click(within(dialog).getByRole('button', { name: 'Permanently delete my data' }));

    await waitFor(() =>
      expect(notify.error).toHaveBeenCalledWith('Could not delete your account', expect.any(Error))
    );
    const [, error] = vi.mocked(notify.error).mock.calls[0];
    expect((error as Error).message).toBe('Please sign in again');
    expect(logout).not.toHaveBeenCalled();
  });
});
