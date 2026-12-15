/**
 * Playback engine choice for live HLS, strictly feature-detected — the on-site
 * browsers are old or stripped builds, so no UA sniffing. MSE is checked
 * WITHOUT importing hls.js first, so ancient kernels never pull the engine.
 */
export async function detectLiveEngine(video: HTMLVideoElement): Promise<'mse' | 'native' | 'none'> {
  const w = window as unknown as { MediaSource?: unknown; WebKitMediaSource?: unknown };
  if (typeof w.MediaSource === 'function' || typeof w.WebKitMediaSource === 'function') {
    const { default: Hls } = await import('hls.js');
    if (Hls.isSupported()) return 'mse';
  }
  return video.canPlayType('application/vnd.apple.mpegurl') ? 'native' : 'none';
}
