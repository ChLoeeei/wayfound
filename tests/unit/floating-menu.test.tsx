import React, { useRef, useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FloatingMenu from '../../src/components/FloatingMenu';

function Harness() {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div style={{ overflow: 'auto', height: 50 }} data-testid="scroll-box">
      <button ref={ref} onClick={() => setOpen(v => !v)} data-testid="anchor">
        ···
      </button>
      <FloatingMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} testId="menu">
        <button>Export</button>
      </FloatingMenu>
    </div>
  );
}

describe('FloatingMenu', () => {
  it('renders outside the scrolling column (on the page body), fixed, and closes on an outside click or Escape', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('anchor'));
    const menu = screen.getByTestId('menu');
    expect(screen.getByTestId('scroll-box').contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('menu')).toBeNull();
    fireEvent.click(screen.getByTestId('anchor'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('menu')).toBeNull();
  });

  it('a click on the button itself toggles instead of counting as an outside click', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('anchor'));
    fireEvent.pointerDown(screen.getByTestId('anchor'));
    fireEvent.click(screen.getByTestId('anchor'));
    expect(screen.queryByTestId('menu')).toBeNull();
  });
});
