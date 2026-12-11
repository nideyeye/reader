import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

/** React roots for engine-owned controls. Application pages use RouterProvider. */
const roots = new WeakMap<Element, Root>();
export function render(value: ReactNode, container: Element, sync = true): void {
  const existing = roots.get(container);
  if (value === null) {
    if (existing) {
      flushSync(() => existing.unmount());
      roots.delete(container);
    }
    return;
  }
  const root = existing ?? createRoot(container);
  roots.set(container, root);
  /*
   * sync=false is for one-time construction that can find itself inside a React
   * lifecycle: the media player paints its chrome icons in its constructor, and
   * the lazy `getPlayer` first access happens in an app-shell effect — a
   * flushSync there nests inside React's own flush ("flushSync was called from
   * inside a lifecycle method"). The icon lands a frame later; nothing reads
   * that DOM synchronously.
   */
  if (sync) flushSync(() => root.render(value));
  else root.render(value);
}
