import { render } from '../../../shared/ui/render-root.ts';
import { MiniNowPlaying } from '../components/mini-now-playing.tsx';
import { readPlaybackPreferences } from './playback-preferences.ts';
import { createElement } from 'react';
import { Icon } from '../../../ui/icon.tsx';
import { MediaApi } from '../api/media-api.ts';
import type { Part, Playback, Progress } from '../api/media-api.ts';
import { PlaybackLease } from './playback-lease.ts';
import { detectLiveEngine } from './live-engine.ts';
import { SubtitleControls } from '../components/subtitles.ts';
import { AudioTrackControls } from '../components/audio-tracks.ts';
import { NativeAudio } from './native-audio.ts';
import { playbackSupport, playbackFailure, type PlaybackStream } from './playback-support.ts';
import { newId } from '../../../core/id.ts';

import { playModes, type PlayMode } from './play-mode.ts';
export { playModes, type PlayMode };
/** Lives outside screen mounts. Navigation must not destroy background audio. */
export class MediaPlayer extends EventTarget {
  readonly element = document.createElement('div');
  readonly audio = document.createElement('audio');
  readonly video = document.createElement('video');
  readonly videoControlsHost = document.createElement('div');
  private readonly videoWorkspace = document.createElement('div');
  private customVideoControls = false;
  private webVideo: { destroy: () => void } | null = null;
  private webVideoLive = false;
  private webVideoLoading: Promise<void> | null = null;
  /** hls.js 实例按需加载；类型用 import() 查询避免运行时 import。 */
  private hls: import('hls.js').default | null = null;
  clickToPlay = false;
  private ensureWebVideo(isLive = false) {
    if (this.webVideo && this.webVideoLive !== isLive) {
      // 会话在直播与点播之间切换时重建增强器（isLive 决定 Artplayer 形态）。
      this.webVideo.destroy();
      this.webVideo = null;
      this.webVideoLoading = null;
    }
    this.webVideoLoading ??= import('../components/web-video.ts')
      .then(({ enhanceVideo }) => {
        this.webVideoLive = isLive;
        this.webVideo = enhanceVideo(this.video, () => this.toggle(), { isLive });
      })
      .catch(() => {
        this.webVideoLoading = null;
        this.video.controls = true;
      });
    return this.webVideoLoading;
  }
  private readonly mini = document.createElement('div');
  private readonly miniTitle = document.createElement('button');
  private readonly miniToggle = document.createElement('button');
  private readonly miniClose = document.createElement('button');
  private readonly miniTime = document.createElement('span');
  private readonly miniProgress = document.createElement('progress');
  private readonly audioControls = document.createElement('div');
  private readonly chapterSeek = document.createElement('input');
  private seekSession: Playback | null = null;
  private readonly volumeLabel = document.createElement('label');
  private session: Playback | null = null;
  private media: HTMLMediaElement = this.audio;
  private generation = 0;
  private sequence = 0;
  private finishedSession = '';
  private ready = false;
  private completed = false;
  private saving: Promise<void> = Promise.resolve();
  private readonly pendingProgress = new WeakMap<
    Playback,
    { sequence: number; revision: number; position: number; completed: boolean }
  >();
  private lastSave = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  sleepAt = 0;
  private sleepTicker: ReturnType<typeof setInterval> | null = null;
  get sleepRemainingMinutes() {
    return this.sleepAt ? Math.max(0, Math.ceil((this.sleepAt - Date.now()) / 60000)) : 0;
  }
  private lease: PlaybackLease | null = null;
  private playbackBlocked = false;
  get playbackUnavailable() {
    return this.playbackBlocked;
  }
  get playbackErrorCode() {
    return this.nativeActive ? undefined : this.media.error?.code;
  }
  private resumeIntent = 0;
  private readonly subtitles: SubtitleControls;
  private readonly audioTracks: AudioTrackControls;
  private readonly native = NativeAudio.available();
  private nativeActive = false;
  private nativeQueueId = '';
  private restoreNative = false;
  private readonly nativeControls = document.createElement('div');
  private queue: Array<{ part: Part; title: string; video: boolean; credit?: string }> = [];
  private queueIndex = 0;
  private switching = false;
  playbackRate = 1;
  /** How the queue advances: in order, at random without repeats, or the same entry again. */
  playMode: PlayMode = 'sequential';
  private shuffleTrail: number[] = [];
  private trailBack = false;
  /** Pause once the current entry (chapter, track or episode) ends. */
  sleepAfterPart = false;
  // The Android service owns its own queue and has no mode or end-of-entry command, so these stay web-only.
  get canChoosePlayMode() {
    return this.active && !this.nativeActive;
  }
  get canSleepAfterPart() {
    return this.active && !this.nativeActive;
  }
  setPlayMode(mode: PlayMode) {
    if (!this.canChoosePlayMode || !playModes.includes(mode)) return;
    this.playMode = mode;
    this.shuffleTrail = [this.queueIndex];
    this.changed();
  }
  setSleepAfterPart(on: boolean) {
    if (on && !this.canSleepAfterPart) return;
    if (on) this.sleep(0);
    this.sleepAfterPart = on;
    this.changed();
  }
  private pickShuffle(): number {
    const others = this.queue.map((_, index) => index).filter((index) => index !== this.queueIndex);
    const fresh = others.filter((index) => !this.shuffleTrail.includes(index));
    if (!fresh.length) this.shuffleTrail = [this.queueIndex];
    const pool = fresh.length ? fresh : others;
    return pool[Math.floor(Math.random() * pool.length)]!;
  }
  get isVideo() {
    return this.media === this.video;
  }
  get isWebVideo() {
    return this.isVideo && !this.nativeActive;
  }
  get canOpenNativeVideo() {
    return !!this.native && this.active && this.media === this.video;
  }
  async openNativeVideo() {
    if (!this.canOpenNativeVideo) return;
    if (this.nativeActive) {
      this.native!.command('showVideo');
      return;
    }
    try {
      await this.play(this.queue, this.queueIndex, true);
    } catch (error) {
      this.error = error instanceof Error ? error.message : '无法打开原生视频播放器，请重试。';
      this.changed();
    }
  }
  title = '';
  error = '';
  support = '';
  loadingStatus = '';
  private proxyFallback = false;
  private corsRetry = false;
  private allowAutomaticFallback = false;
  private sourceAttempt = 0;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private startupAt = 0;
  private clearStartupTimer() {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
  }
  private watchStartup(generation: number) {
    this.clearStartupTimer();
    this.startupTimer = setTimeout(() => {
      if (generation !== this.generation || !this.active) return;
      if (this.retryWithProxy()) return;
      ++this.sourceAttempt;
      this.media.pause();
      this.loadingStatus = '';
      this.error = '连接或缓冲超时，请检查网络后重试。';
      this.changed();
    }, 20000);
  }
  retryPlayback() {
    if (!this.active || this.playbackBlocked || this.loadingStatus) return;
    if (this.session?.live) {
      void this.playLive(this.session, this.title);
      return;
    }
    void this.resume();
  }
  get canRetryViaProxy() {
    return this.active && !this.isLive && !this.nativeActive && !this.playbackBlocked && !this.proxyFallback;
  }
  retryViaProxy() {
    this.allowAutomaticFallback = true;
    this.retryWithProxy(true);
  }
  private recoverWebPlayback(): boolean {
    if (
      this.session &&
      this.allowAutomaticFallback &&
      this.session.playbackMode === 'auto' &&
      !this.proxyFallback &&
      !this.corsRetry &&
      !this.nativeActive &&
      !this.playbackBlocked
    ) {
      this.corsRetry = true;
      this.clearStartupTimer();
      if (this.ready && Number.isFinite(this.media.currentTime)) this.session.position = this.media.currentTime;
      this.ready = false;
      this.error = '';
      this.loadingStatus = '正在尝试兼容跨域的直连方式…';
      this.media.crossOrigin = 'anonymous';
      (this.media as HTMLMediaElement & { referrerPolicy?: string }).referrerPolicy = 'no-referrer';
      this.media.src = this.api.streamUrl(this.session);
      const generation = this.generation;
      this.beginWebPlayback(generation);
      this.changed();

      return true;
    }
    return this.retryWithProxy();
  }
  private retryWithProxy(force = false): boolean {
    if (
      !this.session ||
      !this.allowAutomaticFallback ||
      (!force && this.session.playbackMode !== 'auto') ||
      this.proxyFallback ||
      this.nativeActive ||
      this.playbackBlocked
    )
      return false;
    this.proxyFallback = true;
    this.clearStartupTimer();
    if (this.ready && Number.isFinite(this.media.currentTime)) this.session.position = this.media.currentTime;
    this.ready = false;
    this.error = '';
    this.loadingStatus = '直连不可用，正在通过服务器连接…';
    this.media.removeAttribute('crossorigin');
    this.media.src = this.api.streamUrl(this.session) + '&proxy=1';
    this.beginWebPlayback(this.generation);
    this.changed();
    return true;
  }
  private beginWebPlayback(generation: number) {
    this.watchStartup(generation);
    const attempt = ++this.sourceAttempt;
    void this.media.play().catch((error) => {
      if (generation !== this.generation || attempt !== this.sourceAttempt) return;
      if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError' && this.recoverWebPlayback()) return;
      this.clearStartupTimer();
      this.loadingStatus = '';
      this.error = playbackFailure(error, this.media.error);
      this.changed();
    });
  }
  active = false;
  private visible = true;
  setVisible(visible: boolean) {
    this.visible = visible;
    this.element.hidden = !visible || !this.active;
  }
  setControlsExpanded(expanded: boolean) {
    this.element.classList.toggle('media-player-expanded', expanded);
    this.miniTitle.setAttribute('aria-expanded', String(expanded));
    if (!expanded && document.fullscreenElement === this.element) void document.exitFullscreen().catch(() => {});
  }
  /** Reuse the live seek control, including its chapter/session guards. */
  mountAudioControls(host: HTMLElement): () => void {
    host.append(this.audioControls, this.miniTime, this.nativeControls, this.audioTracks.element);
    return () => {
      this.element.append(this.audioControls, this.nativeControls, this.audioTracks.element);
      this.mini.insertBefore(this.miniTime, this.miniProgress);
    };
  }
  mountVolumeControl(host: HTMLElement): () => void {
    host.append(this.volumeLabel);
    return () => {
      this.audioControls.append(this.volumeLabel);
    };
  }
  /** The video itself stays attached for its entire lifetime; only controls move. */
  mountVideoTimeline(host: HTMLElement): () => void {
    this.customVideoControls = true;
    this.video.controls = false;
    host.append(this.chapterSeek, this.miniTime);
    this.chapterSeek.setAttribute('aria-label', '视频播放进度');
    return () => {
      this.customVideoControls = false;
      this.video.controls = !this.webVideo && !this.playbackBlocked;
      this.audioControls.prepend(this.chapterSeek);
      this.mini.insertBefore(this.miniTime, this.miniProgress);
      this.chapterSeek.setAttribute('aria-label', '当前章节播放位置');
    };
  }
  /** The subtitle state the 字幕与音轨 sheet draws (web video only; native has its own menu). */
  get subtitleControls(): SubtitleControls {
    return this.subtitles;
  }
  /** 字号 in the subtitle sheet: drives `::cue` through a data attribute on the player. Per device. */
  subtitleSize: SubtitleSize = readSubtitleSize();
  setSubtitleSize(size: SubtitleSize) {
    if (!subtitleSizes.includes(size)) return;
    this.subtitleSize = size;
    this.element.dataset.subtitleSize = size;
    try {
      localStorage.setItem(subtitleSizeKey, size);
    } catch {
      /* the choice still applies for this session */
    }
    this.changed();
  }
  mountVideoTracks(host: HTMLElement, kind: 'subtitles' | 'tracks'): () => void {
    const control = kind === 'subtitles' ? this.subtitles.element : this.audioTracks.element;
    host.append(control);
    return () => {
      this.element.append(control);
    };
  }
  async fullscreenVideo(): Promise<void> {
    if (document.fullscreenElement === this.element) {
      await document.exitFullscreen();
      return;
    }
    if (this.element.requestFullscreen) {
      await this.element.requestFullscreen();
      return;
    }
    const video = this.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      return;
    }
    throw new Error('此浏览器不支持全屏播放。');
  }
  focusControlsEntry() {
    if (this.active && this.visible) this.miniTitle.focus({ preventScroll: true });
  }
  constructor(private readonly api: MediaApi) {
    super();
    this.element.className = 'media-player';
    this.element.hidden = true;
    this.mini.className = 'media-mini';
    this.miniTitle.className = 'media-mini-title';
    this.miniTitle.setAttribute('aria-label', '打开播放控制');
    this.miniTitle.setAttribute('aria-expanded', 'false');
    this.miniTitle.addEventListener('click', () => this.dispatchEvent(new Event('open-controls')));
    this.miniToggle.setAttribute('aria-label', '暂停音频');
    this.miniToggle.addEventListener('click', () => this.toggle());
    this.miniToggle.className = 'media-mini-toggle';
    this.miniTime.className = 'media-mini-time';
    this.miniProgress.className = 'media-mini-progress';
    this.miniProgress.setAttribute('aria-label', '当前章节进度');
    this.miniClose.className = 'media-mini-close';
    this.miniClose.setAttribute('aria-label', '关闭播放器');
    this.miniClose.title = '关闭播放器';
    this.miniClose.addEventListener('click', () => void this.stop());
    render(createElement(Icon, { name: 'close', size: 20 }), this.miniClose, false);
    this.mini.append(this.miniTitle, this.miniToggle, this.miniClose, this.miniTime, this.miniProgress);
    this.audioControls.className = 'media-audio-controls';
    this.chapterSeek.type = 'range';
    this.chapterSeek.min = '0';
    this.chapterSeek.step = '0.1';
    this.chapterSeek.setAttribute('aria-label', '当前章节播放位置');
    this.chapterSeek.addEventListener('input', () => {
      this.seekSession ??= this.session;
      this.chapterSeek.setAttribute('aria-valuetext', this.chapterSeek.value + ' 秒');
    });
    this.chapterSeek.addEventListener('change', () => {
      const origin = this.seekSession,
        value = Number(this.chapterSeek.value);
      this.seekSession = null;
      if (this.session && (!origin || origin === this.session)) this.seek(this.session.start + value);
      else this.updateMiniProgress();
    });
    const cancelSeek = () => {
      this.seekSession = null;
      this.updateMiniProgress();
    };
    this.chapterSeek.addEventListener('pointercancel', cancelSeek);
    this.chapterSeek.addEventListener('blur', cancelSeek);
    const volume = document.createElement('input');
    volume.type = 'range';
    volume.min = '0';
    volume.max = '1';
    volume.step = '0.05';
    volume.value = '1';
    volume.setAttribute('aria-label', '音量');
    volume.addEventListener('input', () => {
      this.media.volume = Number(volume.value);
      this.media.muted = false;
    });
    for (const media of [this.audio, this.video])
      media.addEventListener('volumechange', () => {
        if (media === this.media) volume.value = String(media.muted ? 0 : media.volume);
      });
    this.volumeLabel.className = 'media-volume';
    const volumeCaption = document.createElement('span');
    volumeCaption.className = 'media-volume-label';
    volumeCaption.textContent = '音量';
    this.volumeLabel.append(volumeCaption, volume);
    this.audioControls.append(this.chapterSeek, this.volumeLabel);
    this.subtitles = new SubtitleControls(api, this.video);
    this.element.dataset.subtitleSize = this.subtitleSize;
    this.audioTracks = new AudioTrackControls(api);
    this.nativeControls.className = 'media-native-controls';
    this.nativeControls.hidden = true;
    const nativeTrackLabel = document.createElement('label');
    nativeTrackLabel.textContent = '音轨 ';
    nativeTrackLabel.hidden = true;
    const nativeTrackSelect = document.createElement('select');
    nativeTrackSelect.setAttribute('aria-label', '原生音轨');
    nativeTrackLabel.append(nativeTrackSelect);
    this.nativeControls.append(nativeTrackLabel);
    nativeTrackSelect.addEventListener('change', () => {
      const state = this.native?.state,
        track = state?.audioTracks?.find((value) => value.id === nativeTrackSelect.value);
      if (
        this.nativeActive &&
        state &&
        state.sessionId === this.session?.id &&
        track?.supported &&
        Number.isSafeInteger(state.tracksVersion)
      )
        this.native?.command('audioTrack', {
          sessionId: state.sessionId,
          id: track.id,
          groupId: track.groupId,
          tracksVersion: state.tracksVersion,
        });
    });
    this.native?.addEventListener('change', () => {
      const state = this.native!.state;
      if (this.restoreNative && state.sessionId) {
        this.restoreNative = false;
        const identity = this.api.nativeCredentials();
        if (identity.userId !== state.userId || identity.baseUrl !== state.baseUrl) {
          this.native!.command('stop');
          return;
        }
        if (
          !state.partId ||
          !state.queueId ||
          typeof state.start !== 'number' ||
          !Number.isFinite(state.start) ||
          state.start < 0 ||
          (state.end !== null &&
            (typeof state.end !== 'number' || !Number.isFinite(state.end) || state.end < state.start))
        )
          return;
        this.nativeActive = true;
        this.active = true;
        this.nativeQueueId = state.queueId;
        this.nativeControls.hidden = false;
        this.media = state.video ? this.video : this.audio;
        this.audio.hidden = true;
        this.video.hidden = true;
        this.element.hidden = !this.visible;
        this.title = state.title || '正在播放';
        this.session = {
          id: state.sessionId,
          itemId: state.itemId || '',
          partId: state.partId,
          start: state.start!,
          end: state.end ?? null,
          position: state.position,
          expiresAt: 0,
          streamUrl: '',
          contentType: state.video ? 'video/native' : 'audio/native',
          revision: 0,
        };
      }
      if (!this.nativeActive || !this.session) return;
      if (state.queueId === this.nativeQueueId && state.sessionId && state.sessionId !== this.session.id) {
        this.session = {
          ...this.session,
          id: state.sessionId,
          itemId: state.itemId || '',
          partId: state.partId || '',
          start: state.start ?? 0,
          end: state.end ?? null,
        };
        this.queueIndex = state.queueIndex ?? this.queueIndex;
        this.title = state.title || this.title;
      }
      if (state.sessionId !== this.session.id) return;
      const tracks = Array.isArray(state.audioTracks)
        ? state.audioTracks.filter(
            (track) =>
              track &&
              typeof track.id === 'string' &&
              typeof track.groupId === 'string' &&
              typeof track.label === 'string' &&
              typeof track.supported === 'boolean' &&
              typeof track.selected === 'boolean',
          )
        : [];
      nativeTrackLabel.hidden = tracks.length < 2;
      const signature = JSON.stringify(tracks);
      if (nativeTrackSelect.dataset.tracks !== signature) {
        nativeTrackSelect.dataset.tracks = signature;
        nativeTrackSelect.replaceChildren();
        for (const track of tracks) {
          const option = document.createElement('option');
          option.value = track.id;
          option.textContent = track.label + (track.supported ? '' : '（设备不支持）');
          option.disabled = !track.supported;
          option.selected = track.selected;
          nativeTrackSelect.append(option);
        }
      }
      if (typeof state.sleepAt === 'number' && Number.isFinite(state.sleepAt) && state.sleepAt >= 0)
        this.sleepAt = state.sleepAt;
      if (typeof state.speed === 'number' && Number.isFinite(state.speed) && state.speed >= 0.5 && state.speed <= 3)
        this.playbackRate = state.speed;
      this.ready = true;
      this.loadingStatus = '';
      this.error = state.error || '';
      // Native service owns end-of-part transitions even when this page is suspended.
      this.changed();
    });
    this.audio.controls = false;
    this.video.controls = true;
    this.video.playsInline = true;
    for (const media of [this.audio, this.video]) {
      media.preload = 'metadata';
      media.addEventListener('loadedmetadata', () => {
        if (media === this.media) {
          this.loadingStatus = '正在缓冲…';
          this.changed();
        }
      });
      media.addEventListener('waiting', () => {
        if (media === this.media) {
          this.loadingStatus = '正在缓冲…';
          this.changed();
        }
      });
      media.addEventListener('playing', () => {
        if (media === this.media) {
          this.clearStartupTimer();
          this.loadingStatus = '';
          this.error = '';
          this.clickToPlay = false;
          this.changed();
          console.info('[media-playback]', {
            stage: 'playing',
            elapsedMs: Math.round(performance.now() - this.startupAt),
            transport: this.proxyFallback ? 'proxy' : this.session?.playbackMode,
          });
        }
      });
      media.addEventListener('ratechange', () => {
        if (media === this.media && !this.nativeActive) {
          this.playbackRate = media.playbackRate;
          this.changed();
        }
      });
      media.addEventListener('loadedmetadata', () => {
        if (media === this.media && this.session) {
          // 直播没有可seek的进度位置，跳过恢复定位。
          if (!this.session.live) media.currentTime = this.session.position;
          this.ready = true;
          this.updateMiniProgress();
        }
      });
      media.addEventListener('timeupdate', () => {
        if (media !== this.media || !this.session || !this.ready) return;
        this.updateMiniProgress();
        if (this.session.end !== null && media.currentTime >= this.session.end) {
          media.pause();
          void this.finished();
          return;
        }
        if (Date.now() - this.lastSave > 5000) {
          this.lastSave = Date.now();
          void this.flush();
        }
      });
      media.addEventListener('seeking', () => {
        if (media === this.media && this.session && this.ready) {
          this.completed = false;
          this.finishedSession = '';
          const bounded = Math.max(
            this.session.start,
            Math.min(media.currentTime, this.session.end ?? Number.MAX_SAFE_INTEGER),
          );
          if (media.currentTime !== bounded) media.currentTime = bounded;
        }
      });
      media.addEventListener('seeked', () => {
        if (media === this.media) void this.flush();
      });
      media.addEventListener('ended', () => {
        if (media === this.media) void this.finished();
      });
      media.addEventListener('pause', () => {
        if (media === this.media) {
          if (!this.completed) ++this.resumeIntent;
          void this.flush();
          this.changed();
        }
      });
      media.addEventListener('play', () => this.changed());
      media.addEventListener('error', () => {
        if (media === this.media) {
          if (this.recoverWebPlayback()) return;
          this.clearStartupTimer();
          this.loadingStatus = '';
          this.error = playbackFailure(undefined, media.error);
          this.changed();
        }
      });
    }
    this.videoWorkspace.className = 'media-video-workspace';
    const stage = document.createElement('div');
    stage.className = 'media-video-stage';
    stage.append(this.video);
    this.videoWorkspace.append(stage, this.videoControlsHost);
    this.element.append(
      this.mini,
      this.audioControls,
      this.audio,
      this.videoWorkspace,
      this.nativeControls,
      this.subtitles.element,
      this.audioTracks.element,
    );
  }
  private changed() {
    const audio = this.media === this.audio;
    this.element.classList.toggle('media-player-audio', audio);
    this.mini.hidden = false;
    this.element.classList.toggle('media-player-native-video', this.isVideo && this.nativeActive);
    render(
      createElement(MiniNowPlaying, { api: this.api, itemId: this.currentItemId, title: this.title }),
      this.miniTitle,
    );
    render(createElement(Icon, { name: this.paused ? 'play' : 'pause', size: 20 }), this.miniToggle);
    this.miniToggle.setAttribute('aria-label', (this.paused ? '继续' : '暂停') + (audio ? '音频' : '视频'));
    this.miniToggle.disabled = this.playbackBlocked;
    this.audio.controls = false;
    this.video.controls = !this.webVideo && !this.playbackBlocked && !this.customVideoControls;
    this.videoWorkspace.hidden = !this.isWebVideo;
    const volume = this.volumeLabel.querySelector('input');
    if (volume) volume.value = String(this.media.muted ? 0 : this.media.volume);
    this.audioControls.hidden = !audio && !this.nativeActive;
    this.volumeLabel.hidden = this.nativeActive;
    this.updateMiniProgress();
    this.dispatchEvent(new Event('change'));
  }
  private updateMiniProgress() {
    const session = this.session;
    if (!session) {
      this.seekSession = null;
      this.miniTime.textContent = '';
      this.miniProgress.hidden = true;
      return;
    }
    const raw = this.nativeActive
      ? this.native!.state.position
      : this.ready
        ? this.media.currentTime
        : session.position;
    const end =
      session.end ??
      (this.nativeActive
        ? this.native!.state.duration !== undefined
          ? session.start + this.native!.state.duration!
          : null
        : this.ready && Number.isFinite(this.media.duration)
          ? this.media.duration
          : null);
    const duration = end === null ? null : Math.max(0, end - session.start);
    const elapsed = Math.max(
      0,
      Math.min(Number.isFinite(raw) ? raw - session.start : 0, duration ?? Number.MAX_SAFE_INTEGER),
    );
    const clock = (seconds: number) => {
      const total = Math.floor(seconds);
      return (
        (total >= 3600 ? Math.floor(total / 3600) + ':' : '') +
        String(Math.floor(total / 60) % 60).padStart(2, '0') +
        ':' +
        String(total % 60).padStart(2, '0')
      );
    };
    const elapsedLabel = document.createElement('span'),
      separator = document.createElement('span'),
      durationLabel = document.createElement('span');
    elapsedLabel.textContent = clock(elapsed);
    separator.textContent = ' / ';
    separator.className = 'media-time-separator';
    durationLabel.textContent = duration === null ? '时长未知' : clock(duration);
    this.miniTime.replaceChildren(elapsedLabel, separator, durationLabel);
    this.chapterSeek.style.setProperty('--media-progress', String(duration ? (elapsed / duration) * 100 : 0) + '%');
    this.miniProgress.hidden = duration === null || duration === 0;
    this.miniProgress.max = duration || 1;
    this.miniProgress.value = elapsed;
    this.miniProgress.setAttribute('aria-valuetext', this.miniTime.textContent);
    this.chapterSeek.max = String(duration || 1);
    if (this.seekSession !== session) this.chapterSeek.value = String(elapsed);
    this.chapterSeek.disabled = this.playbackBlocked || !this.ready || duration === null || duration === 0;
    if (this.seekSession !== session) this.chapterSeek.setAttribute('aria-valuetext', this.miniTime.textContent);
  }
  reconnectNative() {
    if (!this.native) return;
    this.restoreNative = !this.active;
    this.native.command('reconnect', this.api.nativeCredentials());
  }
  get currentItemId() {
    return this.session?.itemId || '';
  }
  get isLive() {
    return !!this.session?.live;
  }
  get currentPartId() {
    return this.session?.partId || '';
  }
  get position() {
    return this.nativeActive
      ? this.native!.state.position
      : this.ready
        ? this.media.currentTime
        : (this.session?.position ?? 0);
  }
  get playlistPartIds(): string[] {
    if (!this.nativeActive) return this.queue.map((entry) => entry.part.id);
    const entries = this.native?.state.currentQueue ?? [];
    return entries.every((entry) => typeof entry.partId === 'string' && entry.partId.length > 0)
      ? entries.map((entry) => entry.partId!)
      : [];
  }
  get currentPlaylist() {
    const entries = this.nativeActive ? (this.native?.state.currentQueue ?? []) : this.queue;
    return entries.map((entry, index) => ({
      index,
      title: entry.title,
      credit: 'credit' in entry ? String(entry.credit || '') : '',
      duration: 'part' in entry && entry.part.end !== null ? Math.max(0, entry.part.end - entry.part.start) : null,
      current: index === (this.nativeActive ? this.native?.state.queueIndex : this.queueIndex),
    }));
  }
  get canSelectPlaylist() {
    return (
      this.active &&
      !this.switching &&
      !this.playbackBlocked &&
      (!this.nativeActive || !this.native?.state.queueSwitching)
    );
  }
  get canEditPlaylist() {
    return this.canSelectPlaylist && (!this.nativeActive || Number.isSafeInteger(this.native?.state.queueRevision));
  }
  editPlaylist(index: number, direction: -1 | 0 | 1) {
    const entries = this.currentPlaylist;
    if (
      !this.canEditPlaylist ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= entries.length ||
      ![-1, 0, 1].includes(direction)
    )
      return;
    if (direction === 0 ? entries[index]!.current : index + direction < 0 || index + direction >= entries.length)
      return;
    if (this.nativeActive) {
      this.native!.command('editQueue', {
        sessionId: this.session?.id,
        revision: this.native!.state.queueRevision,
        index,
        direction,
      });
      return;
    }
    const next = this.queue.slice();
    if (direction === 0) {
      next.splice(index, 1);
      if (index < this.queueIndex) this.queueIndex--;
    } else {
      const target = index + direction;
      [next[index], next[target]] = [next[target]!, next[index]!];
      if (this.queueIndex === index) this.queueIndex = target;
      else if (this.queueIndex === target) this.queueIndex = index;
    }
    this.queue = next;
    this.shuffleTrail = [this.queueIndex];
    this.changed();
  }
  get paused() {
    return this.nativeActive ? this.native!.state.paused : this.media.paused;
  }
  get hasQueueNavigation() {
    return (
      this.active &&
      (this.nativeActive
        ? this.native!.state.canPrevious === true ||
          this.native!.state.canNext === true ||
          this.native!.state.queueSwitching === true
        : this.queue.length > 1)
    );
  }
  get canPrevious() {
    return (
      this.active &&
      !this.switching &&
      !this.playbackBlocked &&
      (this.nativeActive
        ? this.native!.state.canPrevious === true
        : this.playMode === 'shuffle'
          ? this.shuffleTrail.length > 1
          : this.queueIndex > 0)
    );
  }
  get canNext() {
    return (
      this.active &&
      !this.switching &&
      !this.playbackBlocked &&
      (this.nativeActive
        ? this.native!.state.canNext === true
        : this.playMode === 'shuffle'
          ? this.queue.length > 1
          : this.queueIndex + 1 < this.queue.length)
    );
  }
  async move(direction: -1 | 1): Promise<void> {
    if (direction === -1 ? !this.canPrevious : direction === 1 ? !this.canNext : true) return;
    if (this.nativeActive) {
      this.native!.command(direction < 0 ? 'previous' : 'next');
      return;
    }
    if (this.playMode === 'shuffle') {
      if (direction === 1) {
        await this.selectPlaylist(this.pickShuffle());
        return;
      }
      const trail = this.shuffleTrail.slice(0, -1),
        target = trail.at(-1);
      if (target === undefined) return;
      this.trailBack = true;
      try {
        await this.selectPlaylist(target);
      } finally {
        this.trailBack = false;
      }
      if (this.queueIndex === target) this.shuffleTrail = trail;
      return;
    }
    await this.selectPlaylist(this.queueIndex + direction);
  }
  async selectPlaylist(target: number): Promise<void> {
    if (
      !this.canSelectPlaylist ||
      !Number.isInteger(target) ||
      target < 0 ||
      target >= this.currentPlaylist.length ||
      this.currentPlaylist[target]?.current
    )
      return;
    if (this.nativeActive) {
      this.native?.command('selectQueue', {
        sessionId: this.session?.id,
        index: target,
        revision: this.native?.state.queueRevision,
      });
      return;
    }
    const index = this.queueIndex,
      epoch = this.generation,
      session = this.session;
    this.switching = true;
    this.changed();
    try {
      this.pause();
      await this.flush();
      // The browser queues its pause event asynchronously; it may append another
      // save while the explicit flush is in flight. Wait for that writer as well.
      while (epoch === this.generation) {
        const saving = this.saving;
        await saving;
        if (saving === this.saving) break;
      }
      if (epoch !== this.generation) return;
      if (session && this.pendingProgress.has(session)) {
        this.error = '当前进度尚未保存，请稍后重试切换。';
        return;
      }
      // Keep the current playback view mounted while only the session URL and
      // selected queue entry change. Re-opening controls here makes route based
      // screens look like they refreshed when switching episodes.
      await this.play(this.queue, target, false, { openControls: false });
    } catch (error) {
      if (this.session === session) {
        this.queueIndex = index;
        this.error = error instanceof Error ? error.message : '切换失败，请重试。';
      }
    } finally {
      this.switching = false;
      this.changed();
    }
  }
  async play(
    parts: Array<{ part: Part; title: string; video: boolean; credit?: string }>,
    index = 0,
    nativeVideo = false,
    options: { autoplay?: boolean; signal?: AbortSignal; openControls?: boolean } = {},
  ): Promise<void> {
    if (options.signal?.aborted) return;
    this.restoreNative = false;
    const selected = parts[index];
    if (!selected) return;
    const generation = ++this.generation;
    this.pause();
    await this.flush();
    if (generation !== this.generation || options.signal?.aborted) return;
    const session = await (options.signal
      ? this.api.playback(selected.part.id, options.signal)
      : this.api.playback(selected.part.id));
    if (generation !== this.generation || options.signal?.aborted) return;
    if (selected.video && !nativeVideo) {
      await this.ensureWebVideo();
      if (generation !== this.generation || options.signal?.aborted) return;
    }
    if (parts !== this.queue || !this.shuffleTrail.length) this.shuffleTrail = [index];
    else if (!this.trailBack && this.shuffleTrail.at(-1) !== index)
      this.shuffleTrail = [...this.shuffleTrail, index].slice(-200);
    this.queue = parts;
    this.queueIndex = index;
    this.lease?.stop();
    this.lease = null;
    if (!this.active) this.playbackRate = readPlaybackPreferences(this.api.preferenceScope()).defaultRate;
    this.session = session;
    this.sequence = 0;
    this.finishedSession = '';
    this.ready = false;
    this.completed = false;
    this.title = selected.title;
    this.error = '';
    this.active = true;
    this.playbackBlocked = false;
    this.proxyFallback = false;
    this.corsRetry = false;
    this.startupAt = performance.now();
    this.loadingStatus = options.autoplay === false ? '' : '正在连接媒体源…';
    this.allowAutomaticFallback = options.autoplay !== false;
    if (!this.native || (selected.video && !nativeVideo))
      this.lease = new PlaybackLease(this.api, session, (message, terminal) => {
        if (this.session !== session) return;
        this.error = message;
        if (terminal) {
          this.playbackBlocked = true;
          this.pause();
        }
        this.changed();
      });
    this.media = selected.video ? this.video : this.audio;
    // Anonymous CORS mode makes the browser attach Origin to the media
    // request and to redirected HLS segment requests such as media-0.ts.
    this.media.crossOrigin = 'anonymous';
    (this.media as HTMLMediaElement & { referrerPolicy?: string }).referrerPolicy = 'no-referrer';
    const rate = this.playbackRate;
    this.media.defaultPlaybackRate = rate;
    this.media.playbackRate = rate;
    if (this.nativeActive) this.native?.command('stop');
    this.nativeActive = !!this.native && (!selected.video || nativeVideo);
    this.support = this.nativeActive
      ? '由 Android 原生播放器直接播放。'
      : playbackSupport(this.media, session.contentType);
    if (!this.nativeActive)
      void this.api
        .request<{ probe: { info: { streams: PlaybackStream[] } | null } }>(
          'assets/' + encodeURIComponent(selected.part.assetId),
        )
        .then((resource) => {
          if (generation !== this.generation || this.session !== session) return;
          this.support = playbackSupport(this.media, session.contentType, resource.probe.info?.streams ?? []);
          this.changed();
        })
        .catch(() => {
          /* Technical details are advisory; playback remains available if this request fails. */
        });
    this.nativeControls.hidden = !this.nativeActive;
    this.subtitles.clear();
    this.audioTracks.clear();
    if (selected.video && !this.nativeActive) void this.subtitles.load(selected.part.assetId);
    this.audio.hidden = selected.video || this.nativeActive;
    this.video.hidden = !selected.video || this.nativeActive;
    this.element.hidden = !this.visible;
    if (this.nativeActive) {
      this.nativeQueueId = newId();
      this.native!.command('play', {
        sessionId: session.id,
        url: this.api.streamUrl(session),
        title: this.title,
        position: session.position,
        plan: {
          ...this.api.nativePlan(session),
          video: selected.video,
          queueId: this.nativeQueueId,
          queueIndex: index,
          queue: parts.map((entry) => ({ partId: entry.part.id, title: entry.title.slice(0, 200) })),
        },
      });
      this.changed();
      return;
    }
    this.media.crossOrigin = 'anonymous';
    this.media.src = this.api.streamUrl(session);
    void this.audioTracks.load(this.media, selected.part.assetId);
    this.changed();
    if (selected.video && options.openControls !== false) this.dispatchEvent(new Event('open-controls'));
    if (options.autoplay === false) this.media.load();
    else {
      this.beginWebPlayback(generation);
    }
  }
  /** 直播：不走队列/进度/续播机制，引擎按能力三级降级（MSE→原生 HLS→错误卡）。 */
  async playLive(session: Playback, title: string): Promise<void> {
    const generation = ++this.generation;
    this.pause();
    await this.flush();
    if (generation !== this.generation) return;
    this.destroyHls();
    this.restoreNative = false;
    this.lease?.stop();
    this.lease = null;
    this.queue = [];
    this.queueIndex = 0;
    this.shuffleTrail = [];
    this.session = session;
    this.sequence = 0;
    this.finishedSession = '';
    this.ready = false;
    this.completed = false;
    this.title = title;
    this.error = '';
    this.clickToPlay = false;
    this.active = true;
    this.playbackBlocked = false;
    this.proxyFallback = false;
    this.corsRetry = false;
    this.startupAt = performance.now();
    this.loadingStatus = '正在连接直播源…';
    this.allowAutomaticFallback = false;
    if (this.nativeActive) this.native?.command('stop');
    this.nativeActive = false;
    this.nativeControls.hidden = true;
    await this.ensureWebVideo(true);
    this.media = this.video;
    this.media.crossOrigin = 'anonymous';
    (this.media as HTMLMediaElement & { referrerPolicy?: string }).referrerPolicy = 'no-referrer';
    this.audio.hidden = true;
    this.video.hidden = false;
    this.element.hidden = !this.visible;
    this.subtitles.clear();
    this.audioTracks.clear();
    this.support = '直播流经服务器代理转发。';
    this.liveRetries = { network: 0, media: 0 };
    // 先同步 store 快照再派发 open-controls：监听器会按 channel 路由到 /media/live/player。
    this.changed();
    this.dispatchEvent(new Event('open-controls'));
    const engine = await detectLiveEngine(this.media as HTMLVideoElement);
    if (generation !== this.generation) return;
    if (engine === 'none') {
      this.loadingStatus = '';
      this.error = '当前浏览器内核不支持网页直播播放';
      this.changed();
      return;
    }
    if (engine === 'native') this.media.src = this.api.streamUrl(session);
    else {
      const { default: Hls } = await import('hls.js');
      if (generation !== this.generation) return;
      this.destroyHls();
      // 慢源首片可能有数 MB，默认 20s 分片超时会早于起播兜底误杀。
      const instance = new Hls({ backBufferLength: 30, fragLoadingTimeOut: 45_000 });
      instance.loadSource(this.api.streamUrl(session));
      instance.attachMedia(this.media as HTMLVideoElement);
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (generation !== this.generation) return;
        if (!data.fatal) return;
        // 网络/媒质抖动先自愈，每类限两次；超过就把错误交给错误卡，避免永久静默重试。
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && this.liveRetries.network < 2) {
          this.liveRetries.network += 1;
          instance.startLoad();
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && this.liveRetries.media < 2) {
          this.liveRetries.media += 1;
          instance.recoverMediaError();
          return;
        }
        this.failLive();
      });
      this.hls = instance;
    }
    this.beginLivePlayback(generation);
  }
  private liveRetries = { network: 0, media: 0 };
  private failLive(message = '直播源暂时不可用，请换台重试。') {
    this.clearStartupTimer();
    this.destroyHls();
    this.loadingStatus = '';
    this.clickToPlay = false;
    this.error = message;
    this.changed();
  }
  private beginLivePlayback(generation: number) {
    // 直播起播 30 秒兜底：慢源首片可达数 MB，10 秒会误杀仍在下载的频道。
    this.clearStartupTimer();
    this.startupTimer = setTimeout(() => {
      if (generation !== this.generation || !this.active) return;
      this.media.pause();
      this.failLive('直播源加载超时，请换台重试。');
    }, 30000);
    const attempt = ++this.sourceAttempt;
    void this.media.play().catch(async (error: { name?: string }) => {
      if (generation !== this.generation || attempt !== this.sourceAttempt) return;
      if (error?.name === 'NotAllowedError') {
        // 精简浏览器普遍禁有声自动播放：先静音重试，仍拒则交给「点击播放」浮层。
        this.media.muted = true;
        try {
          await this.media.play();
          return;
        } catch {
          if (generation !== this.generation || attempt !== this.sourceAttempt) return;
          this.clearStartupTimer();
          this.loadingStatus = '';
          this.error = '';
          this.clickToPlay = true;
          this.changed();
          return;
        }
      }
      this.failLive();
    });
  }
  /** 「点击播放」浮层入口：恢复有声重试起播。 */
  retryLive() {
    this.clickToPlay = false;
    this.media.muted = false;
    this.loadingStatus = '正在连接直播源…';
    this.error = '';
    this.changed();
    this.beginLivePlayback(this.generation);
  }
  private async finished() {
    const session = this.session,
      generation = this.generation,
      intent = this.resumeIntent;
    if (!session || this.finishedSession === session.id) return;
    if (session.live) return;
    this.finishedSession = session.id;
    this.completed = true;
    await this.flush(true);
    // The chapter-boundary pause may enqueue another save after this one.
    while (generation === this.generation) {
      const saving = this.saving;
      await saving;
      if (saving === this.saving) break;
    }
    if (generation !== this.generation) return;
    if (this.pendingProgress.has(session) || this.playbackBlocked || !this.ready) {
      this.finishedSession = '';
      this.error = '本章完成进度尚未保存，点击继续重试。';
      this.changed();
      return;
    }
    if (intent !== this.resumeIntent) {
      this.finishedSession = '';
      return;
    }
    if (this.sleepAfterPart) {
      this.sleepAfterPart = false;
      this.changed();
      return;
    }
    if (this.playMode === 'repeat-one') {
      await this.play(this.queue, this.queueIndex);
      return;
    }
    if (this.playMode === 'shuffle' && this.queue.length > 1) {
      await this.play(this.queue, this.pickShuffle());
      return;
    }
    if (readPlaybackPreferences(this.api.preferenceScope()).continuous && this.queueIndex + 1 < this.queue.length)
      await this.play(this.queue, this.queueIndex + 1);
  }
  async flush(completed = false): Promise<void> {
    if (this.nativeActive) return; // The service owns both the revision and background persistence.
    if (this.session?.live) return; // 直播无进度概念，不写进度/票据续期。
    const currentTime = this.nativeActive ? this.native!.state.position : this.media.currentTime;
    const session = this.session;
    if (!session || !this.ready || this.playbackBlocked || !Number.isFinite(currentTime)) return;
    const lease = this.lease;
    const position = Math.max(session.start, Math.min(currentTime, session.end ?? Number.MAX_SAFE_INTEGER));
    const sequence = this.sequence++;
    const finished = completed || this.completed;
    this.saving = this.saving.then(async () => {
      try {
        if (session.expiresAt - Date.now() <= 2 * 60_000) await lease?.ensure();
        const pending = this.pendingProgress.get(session);
        if (pending) {
          const saved = await this.saveProgress(session.id, pending);
          session.revision = saved.revision;
          this.pendingProgress.delete(session);
        }
        const payload = { sequence, revision: session.revision, position, completed: finished };
        this.pendingProgress.set(session, payload);
        const response = await this.saveProgress(session.id, payload);
        session.revision = response.revision;
        this.pendingProgress.delete(session);
      } catch (error) {
        if (this.session === session) {
          this.error = error instanceof Error ? error.message : '进度保存失败';
          this.changed();
        }
      }
    });
    return this.saving;
  }
  pause() {
    ++this.resumeIntent;
    this.allowAutomaticFallback = false;
    this.clearStartupTimer();
    this.loadingStatus = '';
    if (this.nativeActive) this.native?.command('pause');
    else this.media.pause();
  }
  private async saveProgress(
    id: string,
    payload: { sequence: number; revision: number; position: number; completed: boolean },
  ): Promise<Progress> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('进度保存超时，将在下次保存时重试。'));
        controller.abort();
      }, 15000);
    });
    try {
      return await Promise.race([
        this.api.request<Progress>(`playback/${id}/progress`, 'PUT', payload, controller.signal),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private async resume() {
    const generation = this.generation,
      session = this.session,
      intent = ++this.resumeIntent;
    if (!session || this.playbackBlocked) return;
    try {
      if (!this.nativeActive && this.completed && this.finishedSession === '') {
        await this.finished();
        return;
      }
      await this.lease?.ensure();
      if (generation !== this.generation || intent !== this.resumeIntent || this.playbackBlocked) return;
      if (this.nativeActive) {
        this.native!.command('resume');
        return;
      }
      this.allowAutomaticFallback = true;
      if (this.media.error && this.recoverWebPlayback()) return;
      if (this.media.error) {
        if (this.ready && Number.isFinite(this.media.currentTime)) session.position = this.media.currentTime;
        this.ready = false;
        this.media.load();
      }
      this.error = '';
      this.loadingStatus = '正在连接媒体源…';
      this.watchStartup(generation);
      this.changed();
      const attempt = ++this.sourceAttempt;
      try {
        await this.media.play();
      } catch (error) {
        if (generation === this.generation && attempt === this.sourceAttempt) {
          const name = (error as { name?: string })?.name;
          if (name !== 'NotAllowedError' && name !== 'AbortError' && this.recoverWebPlayback()) return;
          this.clearStartupTimer();
          this.loadingStatus = '';
          this.error = playbackFailure(error, this.media.error);
          this.changed();
        }
        return;
      }
      if (generation === this.generation) {
        this.error = '';
        this.changed();
      }
    } catch {
      if (generation === this.generation) {
        if (!this.error) this.error = '播放连接恢复失败，请稍后重试。';
        this.changed();
      }
    }
  }
  seek(position: number) {
    const session = this.session;
    if (
      !session ||
      !this.active ||
      this.playbackBlocked ||
      !Number.isFinite(position) ||
      (!this.nativeActive && !this.ready)
    )
      return;
    const duration = this.nativeActive
      ? this.native!.state.duration !== undefined
        ? session.start + this.native!.state.duration!
        : undefined
      : Number.isFinite(this.media.duration)
        ? this.media.duration
        : undefined;
    const end = session.end ?? duration ?? Number.MAX_SAFE_INTEGER;
    const bounded = Math.max(session.start, Math.min(position, end));
    if (this.nativeActive) this.native?.command('seek', { position: bounded });
    else {
      this.media.currentTime = bounded;
      this.completed = false;
      this.finishedSession = '';
      void this.flush();
    }
    this.changed();
  }
  skip(seconds: number) {
    if (Number.isFinite(seconds))
      this.seek((this.nativeActive ? this.native!.state.position : this.media.currentTime) + seconds);
  }
  toggle() {
    if (this.paused) void this.resume();
    else this.pause();
  }
  speed(value: number) {
    if (Number.isFinite(value) && value >= 0.5 && value <= 3) {
      this.playbackRate = value;
      if (this.nativeActive) this.native?.command('speed', { value });
      else {
        this.media.defaultPlaybackRate = value;
        this.media.playbackRate = value;
      }
      this.changed();
    }
  }
  sleep(minutes: number) {
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) return;
    this.sleepAfterPart = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.sleepTicker) clearInterval(this.sleepTicker);
    this.timer = null;
    this.sleepTicker = null;
    this.sleepAt = minutes > 0 ? Date.now() + minutes * 60000 : 0;
    if (this.nativeActive) this.native?.command('sleep', { minutes });
    else if (minutes > 0) {
      this.timer = setTimeout(() => {
        this.sleepAt = 0;
        this.timer = null;
        if (this.sleepTicker) clearInterval(this.sleepTicker);
        this.sleepTicker = null;
        this.pause();
        this.changed();
      }, minutes * 60000);
      this.sleepTicker = setInterval(() => this.changed(), 30000);
    }
    this.changed();
  }
  private destroyHls() {
    this.hls?.destroy();
    this.hls = null;
  }
  async stop() {
    this.restoreNative = false;
    ++this.generation;
    this.clearStartupTimer();
    this.loadingStatus = '';
    this.error = '';
    this.pause();
    const pending = this.flush();
    this.destroyHls();
    this.clickToPlay = false;
    this.native?.command('stop');
    this.nativeActive = false;
    this.nativeControls.hidden = true;
    this.subtitles.clear();
    this.audioTracks.clear();
    this.lease?.stop();
    this.lease = null;
    this.session = null;
    this.ready = false;
    this.audio.removeAttribute('src');
    this.video.removeAttribute('src');
    this.audio.load();
    this.video.load();
    this.active = false;
    this.element.hidden = true;
    this.sleep(0);
    this.queue = [];
    this.shuffleTrail = [];
    this.changed();
    await pending;
  }
}

export const subtitleSizes = ['small', 'normal', 'large'] as const;
export type SubtitleSize = (typeof subtitleSizes)[number];
const subtitleSizeKey = 'reader.media.subtitle-size.v1';
function readSubtitleSize(): SubtitleSize {
  try {
    const stored = localStorage.getItem(subtitleSizeKey);
    return subtitleSizes.includes(stored as SubtitleSize) ? (stored as SubtitleSize) : 'normal';
  } catch {
    return 'normal';
  }
}
