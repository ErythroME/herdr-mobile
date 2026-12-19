import { useEffect } from 'react';

/**
 * Syncs CSS `--app-height` and `--vv-top` with `window.visualViewport` when the
 * mobile software keyboard is open (using rAF deduplication and never fighting
 * iOS WebKit with `window.scrollTo(0, 0)` on IME keystrokes). CSS handles safe areas.
 */
export function useVisualViewport() {
  useEffect(() => {
    const rootStyle = document.documentElement.style;

    const vv = window.visualViewport;
    let rafId = 0;
    let settleTimers: number[] = [];
    let lastKeyboardOpen = false;
    let lastAppliedHeight = -1;
    let lastAppliedTop = -1;

    const clearSettleTimers = () => {
      for (const id of settleTimers) {
        window.clearTimeout(id);
      }
      settleTimers = [];
    };

    const applyViewport = () => {
      rafId = 0;
      // Pinching changes the visual viewport without opening the keyboard.
      if (!vv || vv.scale > 1) return;

      const keyboardDelta = window.innerHeight - vv.height;
      const isKeyboardOpen = keyboardDelta >= 100;

      if (isKeyboardOpen) {
        const nextHeight = Math.round(vv.height);
        const nextTop = Math.max(0, Math.round(vv.offsetTop));

        // Ignore 1px IME candidate-bar subpixel jitter so the composer stays rock-steady
        if (!lastKeyboardOpen || Math.abs(nextHeight - lastAppliedHeight) >= 2) {
          rootStyle.setProperty('--app-height', `${nextHeight}px`);
          lastAppliedHeight = nextHeight;
        }
        if (!lastKeyboardOpen || Math.abs(nextTop - lastAppliedTop) >= 2) {
          rootStyle.setProperty('--vv-top', `${nextTop}px`);
          lastAppliedTop = nextTop;
        }
        if (!lastKeyboardOpen) {
          rootStyle.setProperty('--composer-safe-bottom', '0.45rem');
          document.documentElement.dataset.keyboardOpen = 'true';
        }
      } else {
        if (lastKeyboardOpen || lastAppliedHeight !== -1) {
          rootStyle.setProperty('--app-height', '100dvh');
          lastAppliedHeight = -1;
        }
        if (lastKeyboardOpen || lastAppliedTop !== 0) {
          rootStyle.setProperty('--vv-top', '0px');
          lastAppliedTop = 0;
        }
        if (lastKeyboardOpen || document.documentElement.dataset.keyboardOpen === 'true') {
          rootStyle.removeProperty('--composer-safe-bottom');
          document.documentElement.dataset.keyboardOpen = 'false';
        }
        // Reset stale document/viewport scroll left behind by iOS keyboard dismissal (never while typing)
        if (vv.offsetTop > 0 || window.scrollY > 0) {
          window.scrollTo(0, 0);
        }
      }

      const transitionChanged = isKeyboardOpen !== lastKeyboardOpen;
      lastKeyboardOpen = isKeyboardOpen;

      if (transitionChanged) {
        clearSettleTimers();
        for (const delay of [120, 320]) {
          settleTimers.push(window.setTimeout(scheduleViewportUpdate, delay));
        }
      }
    };

    const scheduleViewportUpdate = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(applyViewport);
    };

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'TEXTAREA' || tag === 'INPUT' || target.isContentEditable;
    };

    // iOS Safari often finishes animating the keyboard & shifting visualViewport.offsetTop
    // 200-400ms AFTER focusin/focusout without emitting a final resize event. Resyncing at
    // focus transitions (never during typing/IME keystrokes) keeps the composer locked cleanly.
    const scheduleFocusResync = (e: FocusEvent) => {
      if (!isEditableTarget(e.target)) return;
      clearSettleTimers();
      scheduleViewportUpdate();
      for (const delay of [60, 220, 420]) {
        settleTimers.push(window.setTimeout(scheduleViewportUpdate, delay));
      }
    };

    applyViewport();

    vv?.addEventListener('resize', scheduleViewportUpdate);
    vv?.addEventListener('scroll', scheduleViewportUpdate);
    window.addEventListener('resize', scheduleViewportUpdate);
    window.addEventListener('orientationchange', scheduleViewportUpdate);
    document.addEventListener('focusin', scheduleFocusResync, true);
    document.addEventListener('focusout', scheduleFocusResync, true);

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      clearSettleTimers();
      vv?.removeEventListener('resize', scheduleViewportUpdate);
      vv?.removeEventListener('scroll', scheduleViewportUpdate);
      window.removeEventListener('resize', scheduleViewportUpdate);
      window.removeEventListener('orientationchange', scheduleViewportUpdate);
      document.removeEventListener('focusin', scheduleFocusResync, true);
      document.removeEventListener('focusout', scheduleFocusResync, true);
    };
  }, []);
}
