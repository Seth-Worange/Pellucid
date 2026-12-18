import { useSyncExternalStore } from 'react';

const key = 'pellucid-note-outline-side';
type Side = 'left' | 'right';
function read(): Side {
  return localStorage.getItem(key) === 'left' ? 'left' : 'right';
}
function subscribe(notify: () => void) {
  const changed = (e: StorageEvent) => { if (!e.key || e.key === key) notify(); };
  window.addEventListener(key, notify);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(key, notify);
    window.removeEventListener('storage', changed);
  };
}
export const useOutlineSide = () => useSyncExternalStore(subscribe, read);
export function setOutlineSide(side: Side) {
  localStorage.setItem(key, side);
  window.dispatchEvent(new Event(key));
}
