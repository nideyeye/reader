import type { KeyValueStore } from './platform.ts';

const DEVICE_SEQ_KEY = 'reader.deviceSeq.v1';

/**
 * Monotonic per-install counter carried on every progress write (进度协同设计
 * 2026-12-16): the server uses it to recognize an old device re-sending an old
 * position. Lives in the install-scoped kv — the same layer as
 * `reader.clientId.v1` — deliberately NOT in the per-account store: a counter
 * that resets on account switch would make the server swallow this device's
 * later regressing writes as replays.
 */
export async function nextDeviceSeq(kv: KeyValueStore): Promise<number> {
  const stored = await kv.get(DEVICE_SEQ_KEY);
  const next = (Number.parseInt(stored ?? '', 10) || 0) + 1;
  await kv.set(DEVICE_SEQ_KEY, String(next));
  return next;
}
