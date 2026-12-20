import { useRef, type TouchEvent } from 'react';
import { useDesktopControls } from './useDesktopControls';

function ownsGesture(target: Element, root: Element) {
  if (target.closest('[data-swipe-back]') !== root) return false;
  if (target.closest('input, textarea, select, [contenteditable="true"], [role="slider"]')) return false;
  // Code blocks, tables, diagrams and horizontal toolbars own their whole drag,
  // including at the end of their scroll range.
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /^(auto|scroll)$/.test(getComputedStyle(el).overflowX)) {
      return false;
    }
  }
  return true;
}

export function useSwipeBack(back: (() => void) | undefined) {
  const desktop = useDesktopControls();
  const start = useRef<{ x: number; y: number; time: number } | null>(null);
  const cancel = () => { start.current = null; };

  return {
    'data-swipe-back': '',
    onTouchStartCapture(e: TouchEvent<HTMLElement>) {
      cancel();
      if (desktop || !back || e.touches.length !== 1 || !(e.target instanceof Element)) return;
      if ((window.visualViewport?.scale ?? 1) > 1 || window.getSelection()?.isCollapsed === false) return;
      if (!ownsGesture(e.target, e.currentTarget)) return;
      const touch = e.touches[0];
      start.current = { x: touch.clientX, y: touch.clientY, time: e.timeStamp };
    },
    onTouchMoveCapture(e: TouchEvent<HTMLElement>) {
      const from = start.current;
      if (!from) return;
      const touch = e.touches[0];
      if (e.touches.length !== 1 || (Math.abs(touch.clientY - from.y) > 10 &&
          Math.abs(touch.clientY - from.y) > Math.abs(touch.clientX - from.x))) cancel();
    },
    onTouchCancelCapture: cancel,
    onTouchEndCapture(e: TouchEvent<HTMLElement>) {
      const from = start.current;
      cancel();
      if (!from || desktop || !back || e.touches.length || e.changedTouches.length !== 1) return;
      if (e.timeStamp - from.time > 650 || window.getSelection()?.isCollapsed === false) return;
      const dx = e.changedTouches[0].clientX - from.x;
      const dy = e.changedTouches[0].clientY - from.y;
      // Left swipe, or the iOS right swipe from the leading edge.
      if (dx > 0 && from.x > 48) return;
      if (Math.abs(dx) < Math.max(72, 2 * Math.abs(dy))) return;
      if (e.cancelable) e.preventDefault();
      back();
    },
  };
}
