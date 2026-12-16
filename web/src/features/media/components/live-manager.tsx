import { useState } from 'react';
import { Icon } from '../../../ui/icon.tsx';
import { ActionMenu } from '../../../ui/action-menu.tsx';
import { ConfirmSheet } from '../../../ui/sheet.tsx';
import type { LiveSource } from '../api/media-api.ts';

const time = (value: number | null) =>
  value ? new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) + ' 刷新' : '尚未刷新';

/** 单张直播源卡片；删除确认与「刷新中」状态都只属于这张卡。 */
export function LiveSourceCard({
  source,
  busy,
  refreshing,
  onEdit,
  onPermissions,
  onRefresh,
  onRemove,
}: {
  source: LiveSource;
  /** 全局忙：任一直播源动作进行中时禁用编辑/删除，避免与刷新竞争。 */
  busy: boolean;
  /** 本卡刷新进行中：只有这张卡的按钮显示「刷新中…」。 */
  refreshing: boolean;
  onEdit(source: LiveSource): void;
  onPermissions(source: LiveSource): void;
  onRefresh(source: LiveSource): void;
  onRemove(source: LiveSource): void;
}) {
  const [pending, setPending] = useState(false);
  return (
    <div className="media-library-row" data-kind="live">
      <span className="media-library-icon" aria-hidden="true">
        <Icon name="live" size={20} />
      </span>
      <span className="media-library-copy">
        <strong>
          <span className="media-library-name">{source.name}</span> <em className="media-library-kind">直播源</em>
          {source.access !== 'all' && (
            <em className="media-library-kind" data-access="restricted">
              指定用户
            </em>
          )}
        </strong>
        <small>{source.channelCount} 个频道</small>
        <small className="media-library-directory" title={source.url}>
          {source.url}
        </small>
      </span>
      <ActionMenu
        className="media-library-actions media-icon-button"
        label={'直播源操作 ' + source.name}
        title={source.name}
        items={[
          { label: '编辑直播源', disabled: busy, onSelect: () => onEdit(source) },
          { label: '访问权限', onSelect: () => onPermissions(source) },
          { label: '删除直播源', disabled: busy, danger: true, onSelect: () => setPending(true) },
        ]}
      />
      <footer className="media-library-footer">
        {source.lastRefreshOk === false ? (
          <span className="media-library-scan-error" role="alert">
            {source.lastRefreshError ?? '刷新失败'}
          </span>
        ) : (
          <span className="media-library-missing">{time(source.lastRefreshAt)}</span>
        )}
        <button type="button" disabled={refreshing} onClick={() => onRefresh(source)}>
          <Icon name="refresh" size={14} />
          {refreshing ? '刷新中…' : '立即刷新'}
        </button>
      </footer>
      {pending && (
        <ConfirmSheet
          danger
          title={`删除直播源「${source.name}」？`}
          text="删除后该源的全部频道、权限设置一并移除，正在观看的用户会立即断开。"
          confirmText="确认删除"
          cancelText="保留"
          onCancel={() => setPending(false)}
          onConfirm={() => {
            onRemove(source);
            setPending(false);
          }}
        />
      )}
    </div>
  );
}

/** 直播源管理工作区：卡片样式与媒体库管理同款（manager.css），失败源给警示与「立即刷新」。 */
export function LiveManager({
  sources,
  busy,
  refreshingIds,
  onCreate,
  onEdit,
  onPermissions,
  onRefresh,
  onRemove,
}: {
  sources: LiveSource[];
  busy: boolean;
  /** 正在刷新的源 id 集合；只有这些卡显示「刷新中…」，其他卡仍可各自刷新。 */
  refreshingIds?: ReadonlySet<string>;
  onCreate(): void;
  onEdit(source: LiveSource): void;
  onPermissions(source: LiveSource): void;
  onRefresh(source: LiveSource): void;
  onRemove(source: LiveSource): void;
}) {
  return (
    <>
      {sources.length > 0 ? (
        <div className="media-manager-bar">
          <span>{sources.length} 个直播源</span>
          <button type="button" className="media-primary" disabled={busy} onClick={onCreate}>
            <Icon name="plus" size={16} />
            新建直播源
          </button>
        </div>
      ) : null}
      <div className="media-library-list">
        {sources.map((source) => (
          <LiveSourceCard
            key={source.id}
            source={source}
            busy={busy}
            refreshing={refreshingIds?.has(source.id) === true}
            onEdit={onEdit}
            onPermissions={onPermissions}
            onRefresh={onRefresh}
            onRemove={onRemove}
          />
        ))}
      </div>
      {sources.length === 0 && (
        <div className="media-empty">
          <p>还没有直播源。</p>
          <button type="button" className="media-primary" onClick={onCreate}>
            <Icon name="plus" size={16} />
            新建直播源
          </button>
        </div>
      )}
    </>
  );
}
