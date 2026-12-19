import { useSyncExternalStore } from 'react';

// A phone in landscape can be wider than the sidebar breakpoint.
const desktop = window.matchMedia('(min-width: 48rem) and (pointer: fine)');

function subscribe(onChange: () => void) {
  desktop.addEventListener('change', onChange);
  return () => desktop.removeEventListener('change', onChange);
}

export function useDesktopControls() {
  return useSyncExternalStore(subscribe, () => desktop.matches);
}
