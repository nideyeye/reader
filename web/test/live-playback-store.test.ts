// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { PlaybackService } from '../src/features/media/services/PlaybackService.ts';
import { usePlaybackStore } from '../src/features/media/stores/playback.store.ts';

describe('PlaybackService', () => {
  it('直播会话把 store 的 channel 标为 live', () => {
    const player = Object.assign(new EventTarget(), {
      active: true,
      title: 'CCTV1',
      paused: false,
      isVideo: true,
      isLive: true,
      error: '',
      loadingStatus: '',
      currentItemId: '',
      currentPartId: 'live:c1',
    });
    const service = new PlaybackService(player as never, {} as never);
    service.start();
    try {
      expect(usePlaybackStore.getState().channel).toBe('live');
      expect(usePlaybackStore.getState().partId).toBe('live:c1');
    } finally {
      service.stop();
    }
  });
});
