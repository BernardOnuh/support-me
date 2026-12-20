import { describe, it, expect, vi } from 'vitest';
import { useRef } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { useFocusTrap } from '../useFocusTrap';

interface HarnessProps {
  active: boolean;
  onEscape?: () => void;
  escapeDisabled?: boolean;
  useInitialFocus?: boolean;
  showFocusable?: boolean;
  showOpener?: boolean;
  showDialog?: boolean;
}

function Dialog({
  active,
  onEscape,
  escapeDisabled = false,
  useInitialFocus = false,
  showFocusable = true,
}: HarnessProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const initialRef = useRef<HTMLButtonElement>(null);
  useFocusTrap({
    active,
    containerRef,
    initialFocusRef: useInitialFocus ? initialRef : undefined,
    onEscape,
    escapeDisabled,
  });
  return (
    <div ref={containerRef} role="dialog" tabIndex={-1}>
      {showFocusable && (
        <>
          <button type="button" disabled>
            Disabled
          </button>
          <button type="button">First</button>
          <button type="button" ref={initialRef}>
            Middle
          </button>
          <a href="https://example.test">Link</a>
          <button type="button">Last</button>
          <span tabIndex={-1}>Not tabbable</span>
        </>
      )}
    </div>
  );
}

function Harness({ showOpener = true, showDialog = true, ...dialogProps }: HarnessProps) {
  return (
    <div>
      {showOpener && <button type="button">Opener</button>}
      {showDialog && <Dialog {...dialogProps} />}
      <button type="button">Outside</button>
    </div>
  );
}

function keyDown(key: string, shiftKey = false): boolean {
  return fireEvent.keyDown(document, { key, shiftKey });
}

describe('useFocusTrap', () => {
  it('does nothing while inactive', () => {
    const onEscape = vi.fn();
    render(<Harness active={false} onEscape={onEscape} />);
    screen.getByRole('button', { name: 'Opener' }).focus();

    expect(keyDown('Tab')).toBe(true);
    expect(keyDown('Escape')).toBe(true);
    expect(onEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Opener' }));
  });

  it('moves focus to the first focusable element when it activates, skipping disabled ones', () => {
    const { rerender } = render(<Harness active={false} />);
    screen.getByRole('button', { name: 'Opener' }).focus();

    rerender(<Harness active />);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
  });

  it('prefers initialFocusRef over the first focusable element', () => {
    render(<Harness active useInitialFocus />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Middle' }));
  });

  it('falls back to the container and holds Tab when nothing inside is focusable', () => {
    render(<Harness active showFocusable={false} />);
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(dialog);

    expect(keyDown('Tab')).toBe(false);
    expect(document.activeElement).toBe(dialog);
    expect(keyDown('Tab', true)).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });

  it('wraps Tab from the last element back to the first', () => {
    render(<Harness active />);
    screen.getByRole('button', { name: 'Last' }).focus();

    expect(keyDown('Tab')).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
  });

  it('wraps Shift+Tab from the first element back to the last', () => {
    render(<Harness active />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    expect(keyDown('Tab', true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
  });

  it('leaves Tab alone in the middle of the dialog', () => {
    render(<Harness active />);
    screen.getByRole('button', { name: 'Middle' }).focus();

    expect(keyDown('Tab')).toBe(true);
    expect(keyDown('Tab', true)).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Middle' }));
  });

  it('pulls focus back inside when Tab is pressed from outside the dialog', () => {
    render(<Harness active />);
    screen.getByRole('button', { name: 'Outside' }).focus();

    expect(keyDown('Tab')).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    screen.getByRole('button', { name: 'Outside' }).focus();
    expect(keyDown('Tab', true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
  });

  it('calls onEscape on Escape and prevents the default', () => {
    const onEscape = vi.fn();
    render(<Harness active onEscape={onEscape} />);

    expect(keyDown('Escape')).toBe(false);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape while escapeDisabled, then honours it once re-enabled', () => {
    const onEscape = vi.fn();
    const { rerender } = render(<Harness active onEscape={onEscape} escapeDisabled />);

    expect(keyDown('Escape')).toBe(true);
    expect(onEscape).not.toHaveBeenCalled();

    rerender(<Harness active onEscape={onEscape} escapeDisabled={false} />);
    expect(keyDown('Escape')).toBe(false);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('uses the latest onEscape after a re-render without re-capturing focus', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<Harness active onEscape={first} />);
    screen.getByRole('button', { name: 'Middle' }).focus();

    rerender(<Harness active onEscape={second} />);

    // The re-render must not yank focus back to the first element.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Middle' }));
    keyDown('Escape');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does nothing on Escape when no onEscape is given', () => {
    render(<Harness active />);
    expect(keyDown('Escape')).toBe(true);
  });

  it('ignores keys other than Tab and Escape', () => {
    const onEscape = vi.fn();
    render(<Harness active onEscape={onEscape} />);
    screen.getByRole('button', { name: 'Last' }).focus();

    expect(keyDown('Enter')).toBe(true);
    expect(keyDown('a')).toBe(true);
    expect(onEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
  });

  it('restores focus to the opener when it deactivates', () => {
    const { rerender } = render(<Harness active={false} />);
    const opener = screen.getByRole('button', { name: 'Opener' });
    opener.focus();

    rerender(<Harness active />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    rerender(<Harness active={false} />);
    expect(document.activeElement).toBe(opener);
  });

  it('restores focus to the opener when the dialog unmounts', () => {
    const { rerender } = render(<Harness active={false} />);
    const opener = screen.getByRole('button', { name: 'Opener' });
    opener.focus();

    rerender(<Harness active />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));

    rerender(<Harness active showDialog={false} />);
    expect(document.activeElement).toBe(opener);
  });

  it('does not try to restore focus to an opener that was removed', () => {
    const { rerender } = render(<Harness active={false} />);
    screen.getByRole('button', { name: 'Opener' }).focus();

    rerender(<Harness active />);
    rerender(<Harness active showOpener={false} />);
    rerender(<Harness active={false} showOpener={false} />);

    expect(screen.queryByRole('button', { name: 'Opener' })).not.toBeInTheDocument();
    // Focus stays where it was inside the dialog rather than chasing a
    // detached opener.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
  });

  it('stops trapping after deactivation', () => {
    const onEscape = vi.fn();
    const { rerender } = render(<Harness active onEscape={onEscape} />);
    rerender(<Harness active={false} onEscape={onEscape} />);

    screen.getByRole('button', { name: 'Last' }).focus();
    expect(keyDown('Tab')).toBe(true);
    expect(keyDown('Escape')).toBe(true);
    expect(onEscape).not.toHaveBeenCalled();
  });
});
