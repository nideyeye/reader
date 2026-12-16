import { Icon } from '../../../ui/icon.tsx';
import { Callout } from '../../../ui/toolkit.tsx';
import { FloatingNotice } from '../../../ui/floating-notice.tsx';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { useAuthStore } from '../../../shared/stores/auth.store.ts';
import { jobsQuery, librariesQuery, liveSourcesQuery } from '../queries/media.queries.ts';
import { MediaPageFrame, QueryFeedback } from '../components/MediaPageFrame.tsx';
import { MediaLibraryList } from '../components/library-list.tsx';
import { MediaLibraryCreate } from '../components/library-create.tsx';
import { MediaScanSettings } from '../components/scan-settings.tsx';
import { LiveManager, LiveSourceCard } from '../components/live-manager.tsx';
import type { Library, LiveSource, MediaChannel, ScanJob } from '../api/media-api.ts';

const channels: MediaChannel[] = ['video', 'music', 'audiobook', 'live'];
function safeChannel(value: string | undefined): MediaChannel {
  return value && channels.includes(value as MediaChannel) ? (value as MediaChannel) : 'video';
}

/** 直播源管理工作区：与媒体库管理同一套卡片样式与操作动线。 */
function LiveSourcesWorkspace({ fromMine, channel }: { fromMine: boolean; channel: MediaChannel }) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState('');
  const query = useQuery(liveSourcesQuery(runtime));
  const back = fromMine ? '/me' : `/media/${channel}`;
  const act = async (id: string, action: () => Promise<unknown>, fallback: string) => {
    // 每个源各自单飞：刷新 A 时不拦住 B，但同一源不重复提交。
    if (busyIds.has(id)) return;
    setBusyIds((prev) => new Set(prev).add(id));
    setActionError('');
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : fallback);
    } finally {
      // 失败也要重读：刷新失败会把原因写进源的 last_refresh_*，卡片要显示最新状态。
      await queryClient.invalidateQueries({ queryKey: ['media'] });
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const sources = query.data?.items ?? [];
  const ready = !query.isPending && !query.error;
  return (
    <MediaPageFrame
      className="media-manager-workspace"
      title="直播源管理"
      backTo={back}
      backLabel={fromMine ? '返回我的' : '返回直播'}
    >
      <FloatingNotice message={actionError} error />
      <QueryFeedback
        pending={query.isPending}
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
      {ready && (
        <LiveManager
          sources={sources}
          busy={busyIds.size > 0}
          refreshingIds={busyIds}
          onCreate={() => navigate(`/media/${channel}/settings/libraries/new`)}
          onEdit={(source: LiveSource) =>
            navigate(`/media/${channel}/settings/libraries/${encodeURIComponent(source.id)}/edit`)
          }
          onPermissions={(source: LiveSource) =>
            navigate(`/media/${channel}/settings/libraries/${encodeURIComponent(source.id)}/permissions`)
          }
          onRefresh={(source) =>
            void act(source.id, () => runtime.mediaApi.liveSourceRefresh(source.id), '刷新失败，请稍后重试。')
          }
          onRemove={(source) =>
            void act(source.id, () => runtime.mediaApi.liveSourceRemove(source.id), '删除失败，请稍后重试。')
          }
        />
      )}
    </MediaPageFrame>
  );
}

export function MediaLibrariesPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  // Opened from 我的, back returns there; otherwise to the channel's 影音设置.
  const fromMine = useLocation().state?.returnTo === '/me';
  const { channel: routeChannel } = useParams();
  const channel = safeChannel(routeChannel);
  const role = useAuthStore((state) => state.verifiedUser?.role);
  const queryClient = useQueryClient();
  const [position, setPosition] = useState({ query: '', page: 0 });
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState('');
  const query = useQuery(librariesQuery(runtime));
  const liveQuery = useQuery(liveSourcesQuery(runtime));
  // The latest scan of every library, polled so a running scan's progress moves on its card.
  const jobs = useQuery({ ...jobsQuery(runtime), enabled: role === 'admin' });
  if (role !== 'admin')
    return (
      <MediaPageFrame title="媒体库管理">
        <Callout tone="error">需要管理员权限。</Callout>
      </MediaPageFrame>
    );
  // The legacy manager is a shared workspace: opening it from any channel
  // shows every media library, while the channel only controls the return path
  // and the default type when creating a new library.
  const libraries = query.data?.items ?? [];
  const liveSources = liveQuery.data?.items ?? [];
  const tasks = (id: string) =>
    navigate(`/media/${channel}/settings/tasks?library=${encodeURIComponent(id)}`, {
      state: { returnTo: `/media/${channel}/settings/libraries` },
    });
  // Progress is shown on the library's own card, so starting or cancelling stays on this page.
  const act = async (id: string, action: () => Promise<unknown>, fallback: string) => {
    if (busyIds.has(id)) return;
    setBusyIds((prev) => new Set(prev).add(id));
    setActionError('');
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : fallback);
    } finally {
      // 失败也要重读：直播刷新失败会把原因写进 last_refresh_*，卡片要显示最新状态。
      await queryClient.invalidateQueries({ queryKey: ['media'] });
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const scan = (id: string) =>
    act(
      id,
      () => runtime.mediaApi.request(`libraries/${encodeURIComponent(id)}/scan`, 'POST'),
      '扫描请求失败，请稍后重试。',
    );
  if (channel === 'live') return <LiveSourcesWorkspace fromMine={fromMine} channel={channel} />;
  const cancel = (job: ScanJob) =>
    act(
      job.libraryId ?? job.id,
      () => runtime.mediaApi.request(`jobs/${encodeURIComponent(job.id)}/cancel`, 'POST'),
      '取消扫描失败，请稍后重试。',
    );
  const create = () => navigate(`/media/${channel}/settings/libraries/new`);
  const ready = !query.isPending && !query.error;
  // 直播源是媒体库的一部分：与媒体库共用同一条管理条和同一张列表。
  const liveRows = liveSources.map((source) => (
    <LiveSourceCard
      key={source.id}
      source={source}
      busy={busyIds.size > 0}
      refreshing={busyIds.has(source.id)}
      onEdit={(source) => navigate(`/media/live/settings/libraries/${encodeURIComponent(source.id)}/edit`)}
      onPermissions={(source) =>
        navigate(`/media/live/settings/libraries/${encodeURIComponent(source.id)}/permissions`)
      }
      onRefresh={(source) =>
        void act(source.id, () => runtime.mediaApi.liveSourceRefresh(source.id), '刷新失败，请稍后重试。')
      }
      onRemove={(source) =>
        void act(source.id, () => runtime.mediaApi.liveSourceRemove(source.id), '删除失败，请稍后重试。')
      }
    />
  ));
  return (
    <MediaPageFrame
      className="media-manager-workspace"
      title="媒体库管理"
      backTo={fromMine ? '/me' : `/media/${channel}`}
      backLabel={fromMine ? '返回我的' : '返回频道'}
    >
      <FloatingNotice message={actionError} error />
      <QueryFeedback
        pending={query.isPending}
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
      {(libraries.length > 0 || liveSources.length > 0) && (
        <div className="media-manager-bar">
          <span>
            {[
              libraries.length > 0 ? `${libraries.length} 个媒体库` : '',
              liveSources.length > 0 ? `${liveSources.length} 个直播源` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {libraries.length > 0 && (
            <button
              type="button"
              onClick={() =>
                navigate(`/media/${channel}/settings/tasks`, {
                  state: { returnTo: `/media/${channel}/settings/libraries` },
                })
              }
            >
              <Icon name="refresh" size={16} />
              扫描与刮削
            </button>
          )}
          {liveSources.length > 0 && (
            <button type="button" onClick={() => navigate('/media/live/settings/libraries/new')}>
              <Icon name="plus" size={16} />
              新建直播源
            </button>
          )}
          <button type="button" className="media-primary" onClick={create}>
            <Icon name="plus" size={16} />
            新建媒体库
          </button>
        </div>
      )}
      <div className="media-libraries-layout">
        <div>
          {ready && libraries.length > 0 && (
            <MediaLibraryList
              api={runtime.mediaApi}
              libraries={libraries}
              busy={busyIds.size > 0}
              position={position}
              onPosition={setPosition}
              onEdit={(library: Library) =>
                navigate(`/media/${channel}/settings/libraries/${encodeURIComponent(library.id)}/edit`)
              }
              onPermissions={(library: Library) =>
                navigate(`/media/${channel}/settings/libraries/${encodeURIComponent(library.id)}/permissions`)
              }
              onScan={(id) => {
                void scan(id);
              }}
              jobs={jobs.data?.items ?? []}
              onCancel={(job) => {
                void cancel(job);
              }}
              onDetails={(library) => tasks(library.id)}
            >
              {liveRows}
            </MediaLibraryList>
          )}
          {ready && libraries.length === 0 && liveSources.length > 0 && (
            <div className="media-library-list">{liveRows}</div>
          )}
          {ready && libraries.length === 0 && liveSources.length === 0 && !liveQuery.isPending && (
            <section className="media-library-empty" aria-label="媒体库空状态">
              <span className="media-empty-emblem">
                <Icon name="folder-browse" size={32} />
              </span>
              <h2>还没有媒体库</h2>
              <p>添加服务端能读取的影视、音乐或有声书目录，创建后会自动扫描。</p>
              <button type="button" className="media-primary" onClick={create}>
                <Icon name="plus" size={16} />
                新建媒体库
              </button>
            </section>
          )}
        </div>
        <MediaScanSettings api={runtime.mediaApi} />
      </div>
    </MediaPageFrame>
  );
}

export function MediaLibraryCreatePage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const { channel: routeChannel } = useParams();
  const channel = safeChannel(routeChannel);
  const queryClient = useQueryClient();
  const role = useAuthStore((state) => state.verifiedUser?.role);
  if (role !== 'admin')
    return (
      <MediaPageFrame title="新建媒体库">
        <Callout tone="error">需要管理员权限。</Callout>
      </MediaPageFrame>
    );
  return (
    <MediaPageFrame
      className="media-manager-workspace"
      title="新建媒体库"
      backTo={`/media/${channel}/settings/libraries`}
      backLabel={channel === 'live' ? '返回直播源管理' : '返回媒体库管理'}
    >
      <MediaLibraryCreate
        api={runtime.mediaApi}
        channel={channel}
        disabled={false}
        hideHeader
        onCreated={(library) => {
          queryClient.setQueryData(librariesQuery(runtime).queryKey, (value: { items: Library[] } | undefined) => ({
            items: [...(value?.items ?? []).filter((item) => item.id !== library.id), library],
          }));
        }}
        onLiveCreated={() => {
          void queryClient.invalidateQueries({ queryKey: ['media'] });
        }}
        onCancel={() => navigate(`/media/${channel}/settings/libraries`)}
        onJobs={async (id) => {
          navigate(`/media/${channel}/settings/tasks?library=${encodeURIComponent(id)}`, {
            state: { returnTo: `/media/${channel}/settings/libraries` },
          });
        }}
      />
    </MediaPageFrame>
  );
}
