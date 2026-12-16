// React 19 requires this flag for deterministic act() behavior in the legacy
// Screen tests while those tests are being migrated to React Testing Library.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal ??= function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function close() {
    this.removeAttribute('open');
  };
}

// The node environment has no HTMLElement, and react-dom's focus handling does
// `activeElement instanceof HTMLElement` — without the binding that comparison
// throws instead of answering "no", killing the worker on any Sheet render.
if (typeof HTMLElement === 'undefined') {
  (globalThis as unknown as Record<string, unknown>).HTMLElement = class HTMLElement {};
}

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  })) as typeof window.matchMedia;
}

// Node ≥25 ships experimental web-storage globals whose `localStorage` getter
// yields undefined unless `--localstorage-file` is passed, and its `Storage`
// class shadows the test environment's own — the result is a `localStorage`
// that is undefined (node env) or an instance unrelated to the visible
// `Storage.prototype` (jsdom env), so storage-touching code and the tests that
// spy on `Storage.prototype` both see the wrong object. Detect either breakage
// and install one memory store bound to whichever `Storage` class is visible;
// on a Node where the real pair is consistent this branch never fires.
if (
  typeof localStorage === 'undefined' ||
  typeof localStorage.clear !== 'function' ||
  typeof Storage !== 'function' ||
  !(localStorage instanceof Storage)
) {
  const memory = new Map<string, string>();
  if (typeof Storage === 'function') {
    const proto = Storage.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    proto.getItem = (key: unknown) => memory.get(String(key)) ?? null;
    proto.setItem = (key: unknown, value: unknown) => void memory.set(String(key), String(value));
    proto.removeItem = (key: unknown) => void memory.delete(String(key));
    proto.clear = () => memory.clear();
    proto.key = (index: unknown) => [...memory.keys()][Number(index)] ?? null;
    (globalThis as unknown as Record<string, unknown>).localStorage = Object.create(Storage.prototype);
  } else {
    (globalThis as unknown as Record<string, unknown>).localStorage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, String(value)),
      removeItem: (key: string) => void memory.delete(key),
      clear: () => memory.clear(),
      key: (index: number) => [...memory.keys()][index] ?? null,
    };
  }
}
