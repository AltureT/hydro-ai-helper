import { useState, useEffect } from 'react';
import { getInstances } from '../api';
import type { Instance, InstancesResponse, InstanceStatusFilter } from '../types';

const PAGE_SIZE = 25;

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const hours = Math.floor(diff / 3600000);
  if (hours < 1) return '刚刚';
  if (hours < 24) return `${hours}h 前`;
  return `${Math.floor(hours / 24)}d 前`;
}

const STATUS_TABS: { key: InstanceStatusFilter; label: string }[] = [
  { key: 'active', label: '在线' },
  { key: 'pending', label: '待确认' },
  { key: 'stale', label: '已停报' },
  { key: 'one_shot', label: '仅安装' },
  { key: 'all', label: '全部' },
  { key: 'engaged', label: '活跃（7天）' },
  { key: 'batch', label: '疑似批量安装' },
];

function healthBadge(instance: Instance): { text: string; bg: string; color: string } {
  if (instance.status === 'pending') return { text: '待确认', bg: '#eff6ff', color: '#1d4ed8' };
  if (instance.status === 'one_shot') return { text: '仅安装', bg: '#f3f4f6', color: '#6b7280' };
  if (instance.status === 'stale') return { text: '已停报', bg: '#f3f4f6', color: '#6b7280' };
  const daysSinceReport = (Date.now() - new Date(instance.last_report_at).getTime()) / 86400000;
  if (!instance.status && daysSinceReport > 3) return { text: '离线', bg: '#fef2f2', color: '#ef4444' };
  if ((instance.degraded_features || 0) > 0) return { text: '功能降级', bg: '#fef2f2', color: '#dc2626' };
  if (instance.api_failure_count_24h > 10) return { text: 'API 异常', bg: '#fffbeb', color: '#d97706' };
  return { text: '健康', bg: '#f0fdf4', color: '#16a34a' };
}

export function InstancesPanel() {
  const [result, setResult] = useState<InstancesResponse | null>(null);
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState<InstanceStatusFilter>('active');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    getInstances(PAGE_SIZE, offset, status)
      .then(r => { if (current) setResult(r); })
      .catch(e => { if (current) setError(e.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [offset, status]);

  if (error) return <p style={{ color: '#ef4444' }}>加载失败：{error}</p>;
  if (loading || !result) return <p style={{ color: '#6b7280' }}>加载中...</p>;

  const { instances: data, version_distribution: versions, total, status_counts: counts,
    alive_hours: hours = 72, batch_window_hours: batchHours, batch_min_ids: minIds } = result;
  const countFor = (key: InstanceStatusFilter) => {
    if (key === 'engaged') return result.engaged_instances;
    if (key === 'batch') return result.suspected_batch_instances;
    if (!counts) return null;
    if (key === 'all') return counts.active + (counts.pending ?? 0) + counts.stale + counts.one_shot;
    return counts[key];
  };
  const hints = {
    active: `最近 ${hours} 小时内收到过心跳。仅上报安装的实例暂不计入在线。`,
    pending: `安装未超过 ${hours} 小时，正在等待首次心跳。`,
    stale: `曾收到过心跳，最近 ${hours} 小时没有心跳。`,
    one_shot: `安装已超过 ${hours} 小时，仍未收到心跳。`,
    all: '近 90 天内上报过的全部实例 ID。重置数据库可能让同一站点产生新的 ID。',
    engaged: '在线实例中，近 7 天有活跃用户的实例。',
    batch: `同地区、同插件版本、同操作系统和 Node.js 版本，连续 ${batchHours} 小时内至少 ${minIds} 个 ID 安装。仅作标记，收到心跳后照常计入在线。`,
  };
  const activeTab = STATUS_TABS.find(t => t.key === status)!;
  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + data.length, total);

  return (
    <div>
      {/* Version distribution */}
      <div style={{ ...cardStyle, marginBottom: 16 }}>
        <h3 style={{ margin: '0 0 12px', fontSize: '16px' }}>版本分布（{activeTab.label}）</h3>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {versions.map(item => (
            <div key={item.version} style={{ padding: '6px 12px', background: '#eff6ff', borderRadius: 20, fontSize: '13px' }}>
              <strong>v{item.version}</strong> <span style={{ color: '#6b7280' }}>({item.count})</span>
            </div>
          ))}
        </div>
      </div>

      {/* Instance table */}
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: '16px' }}>实例列表 ({total})</h3>
          <span style={{ marginLeft: 'auto', fontSize: '12px', color: '#6b7280' }}>
            {pageStart}-{pageEnd} / {total}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          {STATUS_TABS.map(tab => {
            const n = countFor(tab.key);
            if (n == null && ['pending', 'engaged', 'batch'].includes(tab.key)) return null;
            const selected = tab.key === status;
            return (
              <button
                key={tab.key}
                aria-pressed={selected}
                onClick={() => { setStatus(tab.key); setOffset(0); }}
                style={{
                  ...pagerButtonStyle,
                  marginLeft: tab.key === 'engaged' ? 'auto' : 0,
                  background: selected ? '#eff6ff' : '#fff',
                  borderColor: selected ? '#2563eb' : '#d1d5db',
                  color: selected ? '#2563eb' : '#374151',
                  fontWeight: selected ? 600 : 400,
                }}
              >
                {tab.label}{n != null ? ` (${n})` : ''}
              </button>
            );
          })}
        </div>
        <p style={{ margin: '0 0 12px', fontSize: '12px', color: '#6b7280' }}>
          {hints[status]}
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #e5e7eb' }}>
                {['实例 ID', '版本', '地区', '活跃用户(7d)', '对话数', 'API失败(24h)', '降级功能', '安装于', '最后上报', '状态'].map(h => (
                  <th key={h} style={{ padding: '10px 12px', textAlign: 'left', color: '#6b7280', fontWeight: 600 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!data.length && <tr><td colSpan={10} style={{ padding: 28, textAlign: 'center', color: '#6b7280' }}>暂无符合条件的实例</td></tr>}
              {data.map(inst => {
                const badge = healthBadge(inst);
                return (
                  <tr key={inst.instance_id} style={{ borderBottom: '1px solid #f3f4f6' }}>
                    <td style={cellStyle}>
                      <code style={{ fontSize: '12px' }}>...{inst.instance_id.slice(-8)}</code>
                      {!!inst.batch_size && (
                        <div style={{ marginTop: 4 }}>
                          <span title={`${batchHours} 小时内最多 ${inst.batch_size} 个相同环境的 ID · ${inst.os_platform} · Node.js ${inst.node_version}`}
                            style={{ padding: '2px 6px', borderRadius: 6, fontSize: 11, background: '#fef3c7', color: '#92400e', whiteSpace: 'nowrap' }}>
                            疑似批量安装 · {inst.batch_size}
                          </span>
                        </div>
                      )}
                      {inst.legacy_shared && (
                        <span
                          title="v2.0.6 之前的插件用 sha256('unknown:'+数据库名) 当实例 ID，所有旧版站点共用这一行，数据被最后上报的站点覆盖，安装时间属于最早上报的站点"
                          style={{ marginLeft: 6, padding: '1px 6px', borderRadius: 10, fontSize: '11px', background: '#fffbeb', color: '#b45309', fontWeight: 600, whiteSpace: 'nowrap' }}
                        >
                          旧版共享 ID
                        </span>
                      )}
                    </td>
                    <td style={cellStyle}>v{inst.version}</td>
                    <td style={cellStyle}>
                      {inst.geo_region || inst.geo_country
                        ? `${inst.geo_country || ''}${inst.geo_region ? ` · ${inst.geo_region}` : ''}`
                        : '—'}
                    </td>
                    <td style={cellStyle}>{inst.active_users_7d}</td>
                    <td style={cellStyle}>{inst.total_conversations}</td>
                    <td style={cellStyle}>
                      {inst.api_failure_count_24h > 0
                        ? <span style={{ color: '#ef4444', fontWeight: 600 }}>{inst.api_failure_count_24h}</span>
                        : '0'}
                    </td>
                    <td style={cellStyle}>
                      {(inst.degraded_features || 0) > 0
                        ? <span style={{ color: '#dc2626', fontWeight: 600 }}>{inst.degraded_features}</span>
                        : '0'}
                    </td>
                    <td style={cellStyle}>
                      {inst.installed_at ? new Date(inst.installed_at).toLocaleDateString() : '—'}
                      {!!inst.batch_size && inst.installed_at && (
                        <div style={{ color: '#6b7280', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
                          {new Date(inst.installed_at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}.{new Date(inst.installed_at).getMilliseconds().toString().padStart(3, '0')}
                        </div>
                      )}
                    </td>
                    <td style={cellStyle}>{timeAgo(inst.last_report_at)}</td>
                    <td style={cellStyle}>
                      <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: '12px', background: badge.bg, color: badge.color, fontWeight: 600 }}>
                        {badge.text}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
          <button
            style={pagerButtonStyle}
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            上一页
          </button>
          <button
            style={pagerButtonStyle}
            disabled={offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}

const cardStyle: React.CSSProperties = {
  padding: '20px', background: '#fff', borderRadius: 12,
  boxShadow: '0 1px 3px rgba(0,0,0,0.1)',
};
const cellStyle: React.CSSProperties = { padding: '10px 12px' };
const pagerButtonStyle: React.CSSProperties = {
  padding: '6px 12px', border: '1px solid #d1d5db', borderRadius: 6,
  background: '#fff', color: '#374151', fontSize: '12px', cursor: 'pointer',
};
