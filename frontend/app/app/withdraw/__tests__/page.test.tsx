import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import WithdrawPage from '@/app/app/withdraw/page';
import { useAuth } from '@/context/AuthContext';
import { useCreator } from '@/context/CreatorContext';
import { notify } from '@/lib/notify';

vi.mock('@/context/AuthContext', () => ({
  useAuth: vi.fn(),
}));

vi.mock('@/context/CreatorContext', () => ({
  useCreator: vi.fn(),
}));

vi.mock('@/components/AppNav', () => ({
  AppNav: () => <nav data-testid="app-nav" />,
}));

vi.mock('@/lib/notify', () => ({
  notify: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/lib/useNgnRate', () => ({
  useNgnRate: () => ({
    rate: 1500,
    ageMinutes: 2,
    isStale: false,
    source: 'coingecko',
  }),
}));

vi.mock('@/lib/usePrices', () => ({
  usePrices: () => ({
    XLM: 0.12,
    USDC: 1,
  }),
}));

const mockLoadAccount = vi.hoisted(() => vi.fn());

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockServer {
        loadAccount = mockLoadAccount;
      },
    },
  };
});

const mockUseAuth = vi.mocked(useAuth);
const mockUseCreator = vi.mocked(useCreator);

describe('WithdrawPage', () => {
  const creator = {
    id: 1,
    userId: 42,
    username: 'alice',
    displayName: 'Alice',
    walletAddress: 'GALICE',
    avatarUrl: null,
    donationGoal: null,
    acceptsXlm: true,
    acceptsUsdc: true,
    acceptsUsdt: false,
    socialLinks: null,
    presetAmounts: [],
  };

  beforeEach(() => {
    mockLoadAccount.mockResolvedValue({
      balances: [
        { asset_type: 'native', balance: '100.5' },
        { asset_code: 'USDC', asset_issuer: 'GBUSDC', balance: '250.0' },
      ],
    });

    process.env.NEXT_PUBLIC_USDC_ISSUER = 'GBUSDC';

    mockUseAuth.mockReturnValue({
      user: { id: 42, walletAddress: 'GALICE' },
      token: 'test-token',
      loading: false,
      loginWithWallet: vi.fn(),
      getTwitterRedirectUrl: vi.fn(),
      completeTwitterLogin: vi.fn(),
      requestMagicLink: vi.fn(),
      verifyMagicLink: vi.fn(),
      logout: vi.fn(),
    });

    mockUseCreator.mockReturnValue({
      creator,
      loading: false,
      invalidate: vi.fn(),
    });

    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders the prominent demo mode disclaimer above the fold', () => {
    render(<WithdrawPage />);

    expect(screen.getByText(/Demo mode/i)).toBeInTheDocument();
    expect(screen.getByText(/Simulated off-ramp/i)).toBeInTheDocument();
    expect(
      screen.getByText(/No real bank transfer occurs and no on-chain funds move/i)
    ).toBeInTheDocument();
  });

  it('renders user balances', async () => {
    render(<WithdrawPage />);

    await waitFor(() => {
      expect(screen.getByText('100.5')).toBeInTheDocument(); // exact, not rounded to 101
      expect(screen.getByText('250')).toBeInTheDocument();
    });
  });

  it('validates amount, bank, and account number before submitting', async () => {
    render(<WithdrawPage />);

    // Try submit without amount
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Enter an amount greater than zero.')).toBeInTheDocument();

    // Fill invalid amount exceeding balance (balance is 250)
    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Amount exceeds your available USDC balance.')).toBeInTheDocument();

    // Fill valid amount
    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Enter a valid 10-digit account number.')).toBeInTheDocument();

    // Fill invalid account number
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Enter a valid 10-digit account number.')).toBeInTheDocument();

    // Fill valid 10-digit account number but no bank
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Select your bank.')).toBeInTheDocument();
  });

  it('verifies bank account number and displays account holder name', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);

    render(<WithdrawPage />);

    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });
  });

  it('shows required creator profile warning when user has no creator profile', () => {
    mockUseCreator.mockReturnValue({
      creator: null,
      loading: false,
      invalidate: vi.fn(),
    });

    render(<WithdrawPage />);

    expect(screen.getByText('Creator profile required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Simulate withdrawal/i })).toBeDisabled();
  });

  it('submits withdrawal successfully, calls POST /api/withdrawals, and displays reference', async () => {
    // Mock verify-account
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);

    // Mock POST /api/withdrawals
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: 10,
        creatorUsername: 'alice',
        amountIn: 50,
        amountOut: 75000,
        fee: 0,
        currency: 'USDC',
        anchorTxId: 'PL-TESTREF123',
        status: 'completed',
      }),
    } as Response);

    render(<WithdrawPage />);

    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });

    const submitBtn = screen.getByRole('button', { name: /Simulate withdrawal/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByText('Withdrawal recorded (Demo)')).toBeInTheDocument();
      expect(screen.getByText('PL-TESTREF123')).toBeInTheDocument();
    });

    // Check that POST /api/withdrawals was called with expected headers and body
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/withdrawals'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        body: expect.stringContaining('"creatorUsername":"alice"'),
      })
    );

    expect(notify.success).toHaveBeenCalledWith('Withdrawal recorded (demo)');
    expect(screen.getByRole('link', { name: /View in Dashboard/i })).toHaveAttribute(
      'href',
      '/dashboard'
    );

    // Resetting form
    fireEvent.click(screen.getByRole('button', { name: /Make another withdrawal/i }));
    expect(screen.getByLabelText(/Amount \(USDC\)/i)).toHaveValue('');
  });

  it('submits a withdrawal after a reload when the in-memory token is null (#692)', async () => {
    mockUseAuth.mockReturnValue({
      ...mockUseAuth(),
      token: null,
    });

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: 12,
        creatorUsername: 'alice',
        amountIn: 50,
        amountOut: 75000,
        fee: 0,
        currency: 'USDC',
        anchorTxId: 'PL-RELOAD123',
        status: 'completed',
      }),
    } as Response);

    render(<WithdrawPage />);

    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));

    await waitFor(() => expect(screen.getByText('PL-RELOAD123')).toBeInTheDocument());

    const postCall = vi
      .mocked(fetch)
      .mock.calls.find(
        ([url, init]) =>
          String(url).includes('/api/withdrawals') &&
          (init as RequestInit | undefined)?.method === 'POST'
      );
    expect(postCall).toBeTruthy();
    const init = postCall![1] as RequestInit;
    expect(init.credentials).toBe('include');
    expect(init.headers).not.toHaveProperty('Authorization');
  });

  it('shows a sign-in-again message when the withdrawal POST returns 401 (#692)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
    } as Response);

    render(<WithdrawPage />);

    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));

    expect(
      await screen.findByText('Your session has expired. Please sign in again.')
    ).toBeInTheDocument();
  });

  it('displays error message if backend POST /api/withdrawals fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Invalid withdrawal parameters' }),
    } as Response);

    render(<WithdrawPage />);

    fireEvent.change(screen.getByLabelText(/Amount \(USDC\)/i), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));

    expect(await screen.findByText('Invalid withdrawal parameters')).toBeInTheDocument();
  });

  it('allows toggling between USDC and XLM withdrawal currency (#154)', async () => {
    render(<WithdrawPage />);

    // Initially defaults to USDC when user holds USDC
    await waitFor(() => {
      expect(screen.getByLabelText(/Amount \(USDC\)/i)).toBeInTheDocument();
    });

    // Toggle to XLM
    const xlmBtn = screen.getByRole('button', { name: /XLM/i });
    fireEvent.click(xlmBtn);

    // Label updates to XLM and Max button reflects the exact XLM balance (100.5)
    expect(screen.getByLabelText(/Amount \(XLM\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Use max \(100.5 XLM\)/i })).toBeInTheDocument();

    // Clicking Max fills input
    fireEvent.click(screen.getByRole('button', { name: /Use max \(100.5 XLM\)/i }));
    expect(screen.getByLabelText(/Amount \(XLM\)/i)).toHaveValue('100.5');

    // Shows estimated Naira based on XLM rate (100.5 * 0.12 * 1500 = ₦18,090)
    expect(screen.getByText(/₦18,090/)).toBeInTheDocument();

    // Toggle back to USDC
    const usdcBtn = screen.getByRole('button', { name: /USDC/i });
    fireEvent.click(usdcBtn);
    expect(screen.getByLabelText(/Amount \(USDC\)/i)).toBeInTheDocument();
  });

  it('automatically selects XLM for a creator holding only XLM and allows successful cash out (#154)', async () => {
    // Mock user having only XLM balance
    mockLoadAccount.mockResolvedValue({
      balances: [{ asset_type: 'native', balance: '200.0' }],
    });

    // Mock verify-account
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accountName: 'ALICE JANE DOE' }),
    } as Response);

    // Mock POST /api/withdrawals with XLM
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: 11,
        creatorUsername: 'alice',
        amountIn: 100,
        amountOut: 18000,
        fee: 0,
        currency: 'XLM',
        anchorTxId: 'PL-TESTXLM456',
        status: 'completed',
      }),
    } as Response);

    render(<WithdrawPage />);

    // Since only XLM is held, currency is automatically set to XLM
    await waitFor(() => {
      expect(screen.getByLabelText(/Amount \(XLM\)/i)).toBeInTheDocument();
    });

    // Try amount exceeding XLM balance (balance is 200)
    fireEvent.change(screen.getByLabelText(/Amount \(XLM\)/i), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
    expect(await screen.findByText('Amount exceeds your available XLM balance.')).toBeInTheDocument();

    // Fill valid XLM amount
    fireEvent.change(screen.getByLabelText(/Amount \(XLM\)/i), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText(/Bank/i), { target: { value: 'GTBank' } });
    fireEvent.change(screen.getByLabelText(/Account number/i), { target: { value: '0123456789' } });

    await waitFor(() => {
      expect(screen.getByText(/Account holder: ALICE JANE DOE/i)).toBeInTheDocument();
    });

    // Submit withdrawal
    fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));

    await waitFor(() => {
      expect(screen.getByText('Withdrawal recorded (Demo)')).toBeInTheDocument();
      expect(screen.getByText('PL-TESTXLM456')).toBeInTheDocument();
      expect(screen.getByText(/Simulated off-ramp of 100 XLM to Naira/i)).toBeInTheDocument();
    });

    // Check that POST /api/withdrawals was called with currency: 'XLM'
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/withdrawals'),
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"currency":"XLM"'),
      })
    );
  });
  describe('fractional balances (#713)', () => {
    it('shows a balance under one unit instead of rounding it to zero', async () => {
      mockLoadAccount.mockResolvedValue({ balances: [{ asset_type: 'native', balance: '0.4000000' }] });

      render(<WithdrawPage />);

      await waitFor(() => expect(screen.getAllByText(/0\.4/).length).toBeGreaterThan(0));
      expect(screen.queryByText('0')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Use max \(0\.4 XLM\)/i })).toBeInTheDocument();
    });

    it('Use max fills the exact balance and never rounds up past it', async () => {
      mockLoadAccount.mockResolvedValue({ balances: [{ asset_type: 'native', balance: '100.6000000' }] });

      render(<WithdrawPage />);

      const max = await screen.findByRole('button', { name: /Use max \(100\.6 XLM\)/i });
      fireEvent.click(max);
      expect(screen.getByLabelText(/Amount \(XLM\)/i)).toHaveValue('100.6');
    });

    it('rejects an amount that is above the real balance by a single stroop', async () => {
      mockLoadAccount.mockResolvedValue({ balances: [{ asset_type: 'native', balance: '100.6000000' }] });

      render(<WithdrawPage />);
      await screen.findByRole('button', { name: /Use max/i });

      // Rounding the balance to 101 used to let this through.
      fireEvent.change(screen.getByLabelText(/Amount \(XLM\)/i), { target: { value: '100.6000001' } });
      fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
      expect(await screen.findByText('Amount exceeds your available XLM balance.')).toBeInTheDocument();
    });

    it('does not report the exact balance as exceeding itself', async () => {
      mockLoadAccount.mockResolvedValue({ balances: [{ asset_type: 'native', balance: '100.6000000' }] });

      render(<WithdrawPage />);
      await screen.findByRole('button', { name: /Use max/i });

      fireEvent.change(screen.getByLabelText(/Amount \(XLM\)/i), { target: { value: '100.6' } });
      fireEvent.click(screen.getByRole('button', { name: /Simulate withdrawal/i }));
      // Validation moves on to the bank fields instead.
      expect(await screen.findByText('Enter a valid 10-digit account number.')).toBeInTheDocument();
      expect(screen.queryByText(/exceeds your available/)).not.toBeInTheDocument();
    });
  });
});
