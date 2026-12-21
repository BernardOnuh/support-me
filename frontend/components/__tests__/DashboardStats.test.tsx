import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { DashboardStats, totalEarningsUsd, type CreatorStats } from '@/components/DashboardStats';

const stats: CreatorStats = {
  donationCount: 5,
  uniqueSupporters: 3,
  currencies: [
    { currency: 'USDC', total: 12, donationCount: 2, uniqueSupporters: 1, average: 6, largest: 10 },
    { currency: 'XLM', total: 300, donationCount: 3, uniqueSupporters: 2, average: 100, largest: 250 },
  ],
};

describe('DashboardStats (#224)', () => {
  it('shows the five PRD metrics', () => {
    render(<DashboardStats stats={stats} prices={{ XLM: 0.1, USDC: 1 }} />);

    expect(within(screen.getByTestId('stat-donation-count')).getByText('5')).toBeInTheDocument();
    expect(within(screen.getByTestId('stat-unique-supporters')).getByText('3')).toBeInTheDocument();

    const total = screen.getByTestId('stat-total-earnings');
    // 300 XLM * 0.1 + 12 USDC * 1 = $42.00
    expect(within(total).getByText('≈ $42.00')).toBeInTheDocument();
    expect(total).toHaveTextContent('300 XLM');
    expect(total).toHaveTextContent('12 USDC');

    expect(screen.getByTestId('stat-average-tip')).toHaveTextContent('100 XLM');
    expect(screen.getByTestId('stat-average-tip')).toHaveTextContent('6 USDC');
    expect(screen.getByTestId('stat-largest-tip')).toHaveTextContent('250 XLM');
    expect(screen.getByTestId('stat-largest-tip')).toHaveTextContent('10 USDC');
  });

  it('hides the USD total when a currency has no price', () => {
    render(
      <DashboardStats
        stats={{
          ...stats,
          currencies: [
            ...stats.currencies,
            { currency: 'MYTOKEN', total: 7, donationCount: 1, uniqueSupporters: 1, average: 7, largest: 7 },
          ],
        }}
        prices={{ XLM: 0.1, USDC: 1 }}
      />
    );
    const total = screen.getByTestId('stat-total-earnings');
    expect(total).not.toHaveTextContent('$');
    expect(total).toHaveTextContent('7 MYTOKEN');
  });
});

describe('totalEarningsUsd', () => {
  it('sums priced currencies', () => {
    expect(totalEarningsUsd(stats.currencies, { XLM: 0.1, USDC: 1 })).toBeCloseTo(42);
  });

  it('returns null when any price is missing or prices are unavailable', () => {
    expect(totalEarningsUsd(stats.currencies, { XLM: 0.1 })).toBeNull();
    expect(totalEarningsUsd(stats.currencies, null)).toBeNull();
  });

  it('is zero with no donations', () => {
    expect(totalEarningsUsd([], null)).toBe(0);
  });

  describe('large values and layout (#722)', () => {
    const big: CreatorStats = {
      donationCount: 12_345,
      uniqueSupporters: 678,
      currencies: [
        { currency: 'USDC', total: 1234567.89, donationCount: 1, uniqueSupporters: 1, average: 1234567.89, largest: 1234567.89 },
        { currency: 'XLM', total: 9876543.21, donationCount: 1, uniqueSupporters: 1, average: 9876543.21, largest: 9876543.21 },
        { currency: 'USDT', total: 7654321.5, donationCount: 1, uniqueSupporters: 1, average: 7654321.5, largest: 7654321.5 },
      ],
    };

    it('renders seven-digit amounts in full, with exact values in a tooltip', () => {
      render(<DashboardStats stats={big} prices={{ XLM: 0.1, USDC: 1, USDT: 1 }} />);
      const total = screen.getByTestId('stat-total-earnings');

      expect(total).toHaveTextContent('1,234,567.89 USDC');
      expect(total).toHaveTextContent('9,876,543.21 XLM');
      expect(total).toHaveTextContent('7,654,321.5 USDT');
      expect(total.querySelector('[title="1,234,567.89 USDC"]')).not.toBeNull();
    });

    it('lets long values shrink and wrap instead of overflowing their card', () => {
      render(<DashboardStats stats={big} prices={{ XLM: 0.1, USDC: 1, USDT: 1 }} />);

      for (const id of ['stat-total-earnings', 'stat-donation-count', 'stat-unique-supporters', 'stat-average-tip', 'stat-largest-tip']) {
        expect(screen.getByTestId(id)).toHaveClass('min-w-0');
      }
      const amount = screen.getByTestId('stat-largest-tip').querySelector('p[title]')!;
      expect(amount).toHaveClass('break-words', 'min-w-0');
    });

    it('lays the five cards out without an orphan at sm and lg', () => {
      render(<DashboardStats stats={big} prices={null} />);
      const grid = screen.getByLabelText('Dashboard metrics');
      expect(grid).toHaveClass('grid-cols-1', 'sm:grid-cols-2', 'lg:grid-cols-6');

      // sm (2 columns): the total card takes a full row, the other four pair up.
      expect(screen.getByTestId('stat-total-earnings')).toHaveClass('sm:col-span-2');
      // lg (6 columns): 2+2+2 on the first row, 3+3 on the second.
      const spans = ['stat-total-earnings', 'stat-donation-count', 'stat-unique-supporters'].map((id) =>
        screen.getByTestId(id).className.includes('lg:col-span-2'),
      );
      expect(spans).toEqual([true, true, true]);
      expect(screen.getByTestId('stat-average-tip')).toHaveClass('lg:col-span-3');
      expect(screen.getByTestId('stat-largest-tip')).toHaveClass('lg:col-span-3');
    });
  });
});
