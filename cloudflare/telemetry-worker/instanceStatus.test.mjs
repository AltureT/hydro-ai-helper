import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';
import { isLegacySharedId, parseStatusFilter } from './instanceStatus.mjs';

const NOW = Date.parse('2026-02-02T01:00:00Z');
const HOUR = 3600000;
const ago = (hours) => new Date(NOW - hours * HOUR).toISOString();

// Exercise the production SQL, including bound parameters and window frames.
function setup(t) {
  t.mock.method(Date, 'now', () => NOW);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of ['schema.sql', 'migrations/0002_extend_plugin_stats.sql',
    'migrations/0004_add_feature_stats.sql', 'migrations/0006_add_latency_buckets.sql',
    'migrations/0008_activity_windows_geo_daily_usage.sql', 'migrations/0009_model_usage_daily.sql']) {
    db.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        all: () => ({ results: stmt.all() }),
        bind: (...args) => ({
          all: () => ({ results: stmt.all(...args) }),
          first: () => stmt.get(...args),
          run: () => stmt.run(...args),
        }),
      };
    },
    batch: stmts => stmts.map(stmt => stmt.all()),
  };
  const env = { DB, DASHBOARD_TOKEN: 'synthetic', REPORT_TOKEN: 'synthetic' };
  async function fetchJson(path, data) {
    const request = new Request('https://example.test/api/' + path, {
      headers: { Authorization: 'Bearer synthetic' },
      method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
    });
    request.cf = { country: 'XX', region: 'Example' };
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    return response.json();
  }
  function insert(values = {}) {
    const row = {
      instance_id: randomUUID(), installed_at: ago(1), last_report_at: ago(1),
      version: '1.0.0', event: 'install', os_platform: 'linux', node_version: 'v22.0.0',
      geo_country: 'XX', geo_region: 'Example', active_users_7d: 0, ...values,
    };
    db.prepare(`INSERT INTO plugin_stats (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`)
      .run(...Object.values(row));
    return row.instance_id;
  }
  return {
    db, insert, fetchJson,
    list: status => fetchJson('dashboard/instances?status=' + status),
    overview: () => fetchJson('dashboard/overview'),
  };
}

test('install retries never qualify, first heartbeat promotes the same ID, historical usage survives', async t => {
  const { fetchJson, list, overview, db } = setup(t);
  const payload = {
    instance_id: randomUUID(), event: 'install', version: '1.0.0', installed_at: ago(24),
    timestamp: ago(24), domain_hash: 'synthetic',
    stats: { active_users_7d: 3, active_users_30d: 4, active_users_90d: 5, total_conversations: 7,
      api_success_count_24h: 3, api_failure_count_24h: 1, latency_buckets: { 500: 10 } },
    feature_stats: [{ feature: 'chat', date: ago(24).slice(0, 10), attempts: 4, successes: 3 }],
  };
  await fetchJson('report', payload);
  await fetchJson('report', { ...payload, timestamp: ago(1) });
  const before = db.prepare('SELECT * FROM plugin_stats').all();
  assert.equal(before.length, 1);
  assert.equal((await list('pending')).total, 1);
  assert.equal((await list('active')).total, 0);
  const pending = await overview();
  assert.equal(pending.pending_instances, 1);
  assert.equal(pending.reporting_instances, 0);
  assert.equal(pending.active_users_7d + pending.active_users_30d + pending.active_users_90d, 0);
  assert.equal(pending.total_conversations, 7);
  assert.equal(pending.error_rate_percent, 0);
  assert.equal(pending.latency_p95_ms, null);
  const features = await fetchJson('dashboard/feature-health?days=0');
  assert.equal(features.features.length, 0);
  assert.equal(features.usage[0].total_attempts, 4);
  assert.equal((await fetchJson('badge-active')).message, '0');
  assert.deepEqual(db.prepare('SELECT * FROM plugin_stats').all(), before);
  await fetchJson('report', { ...payload, event: 'heartbeat', timestamp: ago(0) });
  const online = await overview();
  assert.equal(online.instances, 1);
  assert.equal(online.active_instances, 1);
  assert.equal(online.engaged_instances, 1);
  assert.equal(online.pending_instances, 0);
  assert.equal(online.active_users_7d, 3);
  assert.equal(online.error_rate_percent, 25);
  assert.ok(online.latency_p95_ms > 0);
  assert.equal((await fetchJson('dashboard/feature-health?days=0')).features.length, 1);
  assert.equal((await fetchJson('badge-active')).message, '3');
  assert.equal((await list('engaged')).instances[0].instance_id, payload.instance_id);
});

test('72h cutoff is inclusive, old installs do not restart grace, only heartbeats can be stale', async t => {
  const { insert, list, overview } = setup(t);
  const expired = new Date(NOW - 72 * HOUR - 1).toISOString();
  insert({ event: 'heartbeat', installed_at: ago(250), last_report_at: ago(72) });
  insert({ event: 'heartbeat', installed_at: ago(100), last_report_at: expired });
  insert({ event: 'heartbeat', installed_at: ago(120), last_report_at: ago(48) });
  insert({ installed_at: expired });
  insert({ installed_at: ago(72), last_report_at: ago(72) });
  insert({ event: null, installed_at: ago(80) });
  insert({ installed_at: ago(3000), last_report_at: ago(2200) });
  const all = await list('all');
  assert.equal(all.total, 6);
  assert.deepEqual(all.status_counts, { active: 2, pending: 1, one_shot: 2, stale: 1 });
  const summary = await overview();
  for (const [key, count] of Object.entries(all.status_counts)) {
    assert.equal(summary[key + '_instances'], count);
    const filtered = await list(key);
    assert.equal(filtered.total, count);
    assert.ok(filtered.instances.every(r => r.status === key));
  }
  assert.equal((await list('engaged')).total, 0);
});

test('rolling batches cross midnight and pagination, can overlap online, never inflate totals', async t => {
  const { insert, list, overview } = setup(t);
  for (let i = 0; i < 9; i++) insert({ installed_at: new Date(NOW - 1000 + i * 20).toISOString(), last_report_at: ago(0) });
  for (let i = 0; i < 18; i++) insert({ version: '2.0.0', installed_at: ago(96 + i / 5), last_report_at: ago(96 + i / 5) });
  insert({ event: 'heartbeat', installed_at: ago(2), last_report_at: ago(0), active_users_7d: 1 });
  insert({ installed_at: ago(16) });
  const first = await list('batch&limit=25');
  const second = await list('batch&limit=25&offset=25');
  const matches = first.instances.concat(second.instances);
  assert.equal(first.total, 28);
  assert.equal(new Set(matches.map(r => r.instance_id)).size, 28);
  assert.equal(matches.filter(r => r.batch_size === 10).length, 10);
  assert.equal(matches.filter(r => r.batch_size === 18).length, 18);
  assert.deepEqual(first.version_distribution.map(r => r.count), [18, 10]);
  assert.equal((await list('active')).instances[0].batch_size, 10);
  assert.equal((await list('pending')).total, 10);
  assert.equal((await list('all')).total, 29);
  assert.equal(first.suspected_batch_instances, 28);
  assert.equal((await overview()).suspected_batch_instances, 28);
  assert.equal((await list('one_shot')).suspected_batch_instances, 28);
});

test('batch threshold and window are exact, incomplete or different environments do not mix', async t => {
  const { insert, list } = setup(t);
  for (let i = 0; i < 4; i++) insert({ installed_at: ago(4) });
  for (const different of [{ geo_region: null }, { geo_region: 'Elsewhere' }, { geo_country: 'YY' },
    { version: '2' }, { os_platform: 'win32' }, { node_version: 'v20' }, { instance_id: 'legacy' }]) insert(different);
  for (let i = 0; i < 5; i++) insert({ node_version: '' });
  insert({ installed_at: new Date(NOW - 8 * HOUR - 1).toISOString() });
  assert.equal((await list('batch')).total, 0);
  insert({ installed_at: ago(0) });
  assert.equal((await list('batch')).total, 5);
});

test('legacy IDs are marked and unrecognized filters fall back to all', () => {
  assert.equal(isLegacySharedId('a'.repeat(64)), true);
  assert.equal(isLegacySharedId(randomUUID()), false);
  assert.equal(parseStatusFilter("x' OR 1=1"), 'all');
  assert.equal(parseStatusFilter(null), 'all');
});
