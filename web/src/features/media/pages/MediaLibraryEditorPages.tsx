import { Callout } from '../../../ui/toolkit.tsx';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRuntime } from '../../../app/providers/runtime-context.tsx';
import { useAuthStore } from '../../../shared/stores/auth.store.ts';
import { librariesQuery, liveSourcesQuery, mediaKeys } from '../queries/media.queries.ts';
import { MediaPageFrame, QueryFeedback } from '../components/MediaPageFrame.tsx';
import { MediaLibraryEditor } from '../components/library-editor.tsx';
import { MediaPermissions } from '../components/permissions.tsx';
import { LiveSourceEditor } from '../components/live-source-editor.tsx';
import type { Library } from '../api/media-api.ts';

const channels = ['video', 'music', 'audiobook'] as const;
function channelOf(value: string | undefined): (typeof channels)[number] {
  return value && channels.includes(value as (typeof channels)[number])
    ? (value as (typeof channels)[number])
    : 'video';
}

function AdminOnly({ children, title }: { children: ReactNode; title: string }) {
  const role = useAuthStore((state) => state.verifiedUser?.role);
  return role === 'admin' ? (
    <>{children}</>
  ) : (
    <MediaPageFrame title={title}>
      <Callout tone="error">需要管理员权限。</Callout>
    </MediaPageFrame>
  );
}

const liveBack = '/media/live/settings/libraries';

function LiveSourceEditPage({ id }: { id: string }) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const query = useQuery(liveSourcesQuery(runtime));
  const source = query.data?.items.find((item) => item.id === id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  return (
    <AdminOnly title="编辑直播源">
      <MediaPageFrame className="media-manager-workspace" title="编辑直播源" backTo={liveBack} backLabel="返回直播源管理">
        <QueryFeedback
          pending={query.isPending}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
        {source && (
          <LiveSourceEditor
            initial={source}
            busy={saving}
            error={error}
            onSubmit={(input) => {
              setSaving(true);
              setError('');
              runtime.mediaApi
                .liveSourceUpdate(source.id, input)
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['media'] });
                  navigate(liveBack);
                })
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '保存失败'))
                .finally(() => setSaving(false));
            }}
            onCancel={() => navigate(liveBack)}
          />
        )}
        {!query.isPending && !query.error && !source && <Callout tone="error">直播源不存在。</Callout>}
      </MediaPageFrame>
    </AdminOnly>
  );
}

function LiveSourcePermissionsPage({ id }: { id: string }) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const query = useQuery(liveSourcesQuery(runtime));
  const source = query.data?.items.find((item) => item.id === id);
  return (
    <AdminOnly title="访问权限">
      <MediaPageFrame
        className="media-manager-workspace"
        title="访问权限"
        backTo={liveBack}
        backLabel="返回直播源管理"
        hideHeader={Boolean(source)}
      >
        <QueryFeedback
          pending={query.isPending}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
        {source && (
          <MediaPermissions
            api={runtime.mediaApi}
            library={source as unknown as Library}
            loadAccess={(signal) =>
              runtime.mediaApi.request(`live/sources/${encodeURIComponent(id)}/configuration`, 'GET', undefined, signal)
            }
            saveAccess={(access, userIds, signal) =>
              runtime.mediaApi.request(
                `live/sources/${encodeURIComponent(id)}/access`,
                'PUT',
                { access, userIds },
                signal,
              )
            }
            onSaved={(access) => {
              queryClient.setQueryData(liveSourcesQuery(runtime).queryKey, (value) =>
                value
                  ? { items: value.items.map((item) => (item.id === source.id ? { ...item, access } : item)) }
                  : value,
              );
              navigate(liveBack);
            }}
            onCancel={() => navigate(liveBack)}
          />
        )}
        {!query.isPending && !query.error && !source && <Callout tone="error">直播源不存在。</Callout>}
      </MediaPageFrame>
    </AdminOnly>
  );
}

export function MediaLibraryEditPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { channel: routeChannel, libraryId = '' } = useParams();
  if (routeChannel === 'live') return <LiveSourceEditPage id={libraryId} />;
  const channel = channelOf(routeChannel);
  const query = useQuery(librariesQuery(runtime));
  const library = query.data?.items.find((item) => item.id === libraryId);
  const back = `/media/${channel}/settings/libraries`;
  return (
    <AdminOnly title="编辑媒体库">
      <MediaPageFrame
        className="media-manager-workspace"
        title="编辑媒体库"
        backTo={back}
        backLabel="返回媒体库管理"
        hideHeader={Boolean(library)}
      >
        <QueryFeedback
          pending={query.isPending}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
        {library && (
          <MediaLibraryEditor
            api={runtime.mediaApi}
            library={library}
            onSaved={(updated, rootChanged) => {
              queryClient.setQueryData(librariesQuery(runtime).queryKey, (value: { items: Library[] } | undefined) =>
                value ? { items: value.items.map((item) => (item.id === updated.id ? updated : item)) } : value,
              );
              // A new directory starts a rescan; the list shows its progress.
              if (rootChanged) void queryClient.invalidateQueries({ queryKey: mediaKeys.root(runtime) });
              navigate(back);
            }}
            onCancel={() => navigate(back)}
            onDeleted={() => {
              // Leave first so this page never renders 媒体库不存在, then drop the library and
              // re-fetch: its works, progress and favourites are gone everywhere in media.
              navigate(back);
              queryClient.setQueryData(librariesQuery(runtime).queryKey, (value: { items: Library[] } | undefined) =>
                value ? { items: value.items.filter((item) => item.id !== library.id) } : value,
              );
              void queryClient.invalidateQueries({ queryKey: mediaKeys.root(runtime) });
            }}
          />
        )}
        {!query.isPending && !query.error && !library && <Callout tone="error">媒体库不存在。</Callout>}
      </MediaPageFrame>
    </AdminOnly>
  );
}

export function MediaLibraryPermissionsPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { channel: routeChannel, libraryId = '' } = useParams();
  if (routeChannel === 'live') return <LiveSourcePermissionsPage id={libraryId} />;
  const channel = channelOf(routeChannel);
  const query = useQuery(librariesQuery(runtime));
  const library = query.data?.items.find((item) => item.id === libraryId);
  const back = `/media/${channel}/settings/libraries`;
  return (
    <AdminOnly title="访问权限">
      <MediaPageFrame
        className="media-manager-workspace"
        title="访问权限"
        backTo={back}
        backLabel="返回媒体库管理"
        hideHeader={Boolean(library)}
      >
        <QueryFeedback
          pending={query.isPending}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
        {library && (
          <MediaPermissions
            api={runtime.mediaApi}
            library={library}
            onSaved={(access) => {
              queryClient.setQueryData(librariesQuery(runtime).queryKey, (value: { items: Library[] } | undefined) =>
                value
                  ? { items: value.items.map((item) => (item.id === library.id ? { ...item, access } : item)) }
                  : value,
              );
              navigate(back);
            }}
            onCancel={() => navigate(back)}
          />
        )}
        {!query.isPending && !query.error && !library && <Callout tone="error">媒体库不存在。</Callout>}
      </MediaPageFrame>
    </AdminOnly>
  );
}
