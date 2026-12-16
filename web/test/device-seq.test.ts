import { describe, expect, it } from 'vitest';
import { nextDeviceSeq } from '../src/core/device-seq.ts';
import type { KeyValueStore } from '../src/core/platform.ts';

function memoryKv(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key: string) => map.get(key) ?? null,
    set: async (key: string, value: string) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

describe('nextDeviceSeq', () => {
  it('starts at 1 on a fresh install and increments on every call', async () => {
    const kv = memoryKv();
    expect(await nextDeviceSeq(kv)).toBe(1);
    expect(await nextDeviceSeq(kv)).toBe(2);
    expect(await nextDeviceSeq(kv)).toBe(3);
  });

  it('persists across instances sharing the same storage', async () => {
    const kv = memoryKv();
    expect(await nextDeviceSeq(kv)).toBe(1);
    // 同一存储（换账号不清零：安装级 kv）再开一个调用方也能续接
    expect(await nextDeviceSeq(kv)).toBe(2);
  });

  it('recovers from a corrupt stored value', async () => {
    const kv = memoryKv();
    await kv.set('reader.deviceSeq.v1', 'not-a-number');
    expect(await nextDeviceSeq(kv)).toBe(1);
  });
});
