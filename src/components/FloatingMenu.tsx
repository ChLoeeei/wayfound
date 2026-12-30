import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface FloatingMenuProps {
  /** The button the menu belongs to; the menu opens under it (above it near the screen bottom). */
  anchorRef: React.RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  width?: number;
  className?: string;
  testId?: string;
  children: React.ReactNode;
}

const MARGIN = 8;

/**
 * A dropdown rendered on top of the page (portal, fixed position) instead of
 * inside its column. Since the desktop layout gives each column its own
 * scroll area, a menu placed inside a column was cut off at the column's
 * edge (seen with the day header's "···" when the title pushed the button to
 * the left). Position follows the button on scroll and resize, is kept
 * inside the screen, and the menu closes on an outside click or Escape.
 * React events still bubble to the owning component as before.
 */
export default function FloatingMenu({ anchorRef, open, onClose, width = 240, className = '', testId, children }: FloatingMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const a = anchorRef.current?.getBoundingClientRect();
      if (!a) return;
      const h = menuRef.current?.offsetHeight ?? 0;
      const left = Math.min(Math.max(a.right - width, MARGIN), window.innerWidth - width - MARGIN);
      const below = a.bottom + 4;
      const top = below + h > window.innerHeight - MARGIN && a.top - h - 4 > MARGIN ? a.top - h - 4 : below;
      setPos({ top, left: Math.max(MARGIN, left) });
    };
    place();
    // A second pass once the menu's own height is known.
    const raf = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true); // any scrolling ancestor
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, anchorRef, width]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !anchorRef.current?.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;
  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid={testId}
      style={{ position: 'fixed', top: pos?.top ?? -9999, left: pos?.left ?? -9999, width }}
      className={`z-[1200] bg-surface border border-border rounded-xl shadow-lg print:hidden ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}
