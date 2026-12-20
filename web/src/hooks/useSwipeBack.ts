import { useLayoutEffect, useRef, type RefObject, type TouchEvent } from 'react';
import { flushSync } from 'react-dom';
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

interface Swipe {
  x: number;
  y: number;
  time: number;
  layer: HTMLElement;
  beneath: HTMLElement | null;
  offset: number;
  reduced: boolean;
  animation?: Animation;
  committed?: boolean;
}

const translate = (x: number) => `translate3d(${x}px, 0, 0)`;

function reset(swipe: Swipe) {
  swipe.animation?.cancel();
  swipe.layer.style.removeProperty('transform');
  swipe.layer.removeAttribute('data-dragging');
  swipe.beneath?.removeAttribute('data-revealed');
}

export function useSwipeBack(back: (() => void) | undefined, underlay?: RefObject<HTMLElement | null>) {
  const desktop = useDesktopControls();
  const active = useRef<Swipe | null>(null);
  const enabled = !desktop && !!back;
  useLayoutEffect(() => () => {
    if (active.current) reset(active.current);
    active.current = null;
  }, [enabled, underlay]);

  const finish = (commit: boolean) => {
    const swipe = active.current;
    if (!swipe || swipe.animation) return;
    const { layer, beneath, offset } = swipe;
    const complete = () => {
      if (active.current !== swipe) return;
      active.current = null;
      if (commit && layer.isConnected && layer.getClientRects().length) flushSync(() => back?.());
      reset(swipe);
    };
    if (!offset || !layer.animate) return complete();

    // Only a conversation has its destination mounted underneath. Other views
    // settle in place, or fade out over their existing backdrop.
    swipe.committed = commit;
    const exit = commit && beneath;
    const fade = commit && !beneath;
    const end = exit ? Math.sign(offset) * layer.clientWidth : fade ? offset * 1.4 : 0;
    const duration = exit ? Math.max(110, 230 * (1 - Math.abs(offset) / layer.clientWidth)) : 155;
    swipe.animation = layer.animate([
      { transform: translate(offset), opacity: 1 },
      { transform: translate(end), opacity: fade ? 0.3 : 1 },
    ], { duration, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'forwards' });
    swipe.animation.onfinish = complete;
  };

  return {
    'data-swipe-back': '',
    onTouchStartCapture(e: TouchEvent<HTMLElement>) {
      if (active.current?.committed) return;
      if (active.current) {
        reset(active.current);
        active.current = null;
      }
      if (!enabled || e.touches.length !== 1 || !(e.target instanceof Element)) return;
      if ((window.visualViewport?.scale ?? 1) > 1 || window.getSelection()?.isCollapsed === false) return;
      if (!ownsGesture(e.target, e.currentTarget)) return;
      const touch = e.touches[0];
      active.current = {
        x: touch.clientX, y: touch.clientY, time: e.timeStamp, offset: 0,
        layer: e.currentTarget, beneath: underlay?.current ?? null,
        reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      };
    },
    onTouchMoveCapture(e: TouchEvent<HTMLElement>) {
      const swipe = active.current;
      if (!swipe || swipe.animation) return;
      if (e.touches.length !== 1) return finish(false);
      const dx = e.touches[0].clientX - swipe.x;
      const dy = e.touches[0].clientY - swipe.y;
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return finish(false);
      if (dx > 0 && swipe.x > 48) return finish(false);
      if (swipe.reduced || (!swipe.offset && Math.abs(dx) < 10)) return;
      if (!swipe.offset) {
        swipe.beneath?.setAttribute('data-revealed', '');
        swipe.layer.setAttribute('data-dragging', '');
      }
      swipe.offset = swipe.beneath ? dx : Math.sign(dx) * Math.min(48, Math.abs(dx) * 0.28);
      swipe.layer.style.transform = translate(swipe.offset);
    },
    onTouchCancelCapture: () => finish(false),
    onTouchEndCapture(e: TouchEvent<HTMLElement>) {
      const swipe = active.current;
      if (!swipe || swipe.animation) return;
      if (!enabled || e.touches.length || e.changedTouches.length !== 1 ||
          window.getSelection()?.isCollapsed === false) return finish(false);
      const dx = e.changedTouches[0].clientX - swipe.x;
      const dy = e.changedTouches[0].clientY - swipe.y;
      const commit = (dx < 0 || swipe.x <= 48) && Math.abs(dx) >= Math.max(72, 2 * Math.abs(dy)) &&
        (e.timeStamp - swipe.time <= 650 || Math.abs(dx) > swipe.layer.clientWidth / 3);
      if ((commit || swipe.offset) && e.cancelable) e.preventDefault();
      finish(commit);
    },
  };
}
