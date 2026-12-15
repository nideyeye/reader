// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { detectLiveEngine } from '../src/features/media/services/live-engine.ts';

const hls = vi.hoisted(() => ({ supported: true }));
vi.mock('hls.js', () => ({ default: { isSupported: () => hls.supported } }));

function video(canPlay: string): HTMLVideoElement {
  const el = document.createElement('video');
  vi.spyOn(el, 'canPlayType').mockReturnValue(canPlay as ReturnType<HTMLVideoElement['canPlayType']>);
  return el;
}

beforeEach(() => {
  delete (window as unknown as { MediaSource?: unknown }).MediaSource;
  hls.supported = true;
});

describe('detectLiveEngine', () => {
  it('有 MSE 时选 hls.js', async () => {
    (window as unknown as { MediaSource?: unknown }).MediaSource = class {};
    await expect(detectLiveEngine(video(''))).resolves.toBe('mse');
  });
  it('无 MSE 但支持原生 HLS 时直接喂 video', async () => {
    await expect(detectLiveEngine(video('maybe'))).resolves.toBe('native');
  });
  it('都没有时判 none，且不加载 hls.js', async () => {
    const mod = await import('hls.js');
    const spy = vi.spyOn(mod.default, 'isSupported');
    await expect(detectLiveEngine(video(''))).resolves.toBe('none');
    expect(spy).not.toHaveBeenCalled();
  });
});
