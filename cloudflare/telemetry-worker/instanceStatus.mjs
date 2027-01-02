// The snapshot stores the latest event, not a heartbeat history. Only an
// explicit heartbeat proves liveness. Old clients can take 48h between them.
export const ALIVE_HOURS = 72;
export const BATCH_HOURS = 4;
export const BATCH_MIN_IDS = 5;
export const INSTANCE_STATUSES = ['active', 'pending', 'stale', 'one_shot'];

export function parseStatusFilter(value) {
  return INSTANCE_STATUSES.includes(value) || value === 'engaged' || value === 'batch' ? value : 'all';
}

/**
 * Instance IDs that are not UUIDs come from plugins before v2.0.6, which
 * derived the ID from sha256('unknown:' + dbName). Every such site shares the
 * same ID, so one row stands for all of them, overwritten by whichever
 * reported last, and its installed_at belongs to the first site that ever
 * reported under it.
 */
export function legacySharedIdSql(alias = 'plugin_stats') {
  return `(length(${alias}.instance_id) <> 36)`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isLegacySharedId(instanceId) {
  return !UUID_RE.test(String(instanceId || ''));
}

export function aliveCutoffIso(now = Date.now()) {
  return new Date(now - ALIVE_HOURS * 60 * 60 * 1000).toISOString();
}

// Bind the same cutoff twice. Retrying an install does not restart its grace period.
export function instanceStatusSql(alias = 'plugin_stats') {
  return `(CASE
    WHEN ${alias}.event = 'heartbeat' THEN
      CASE WHEN ${alias}.last_report_at >= ? THEN 'active' ELSE 'stale' END
    WHEN COALESCE(${alias}.installed_at, ${alias}.last_report_at) >= ? THEN 'pending'
    ELSE 'one_shot'
  END)`;
}

// Count every rolling window, then propagate its size to ALL members (including
// the earliest and latest). Do this before filtering or paging. The flag is
// orthogonal to liveness, and never merges IDs or modifies stored reports.
const cohort = 'PARTITION BY geo_country, geo_region, version, os_platform, node_version ORDER BY installed_ms';
const span = BATCH_HOURS * 3600000;
export const INSTANCE_CTE = `WITH recent AS (
  SELECT ps.*, ${instanceStatusSql('ps')} AS status
  FROM plugin_stats ps WHERE last_report_at >= ?
), candidates AS (
  SELECT instance_id, geo_country, geo_region, version, os_platform, node_version,
         ROUND(julianday(installed_at) * 86400000) AS installed_ms
  FROM recent
  WHERE length(instance_id) = 36 AND julianday(installed_at) IS NOT NULL
    AND trim(geo_country) <> '' AND trim(geo_region) <> '' AND trim(version) <> ''
    AND trim(os_platform) <> '' AND trim(node_version) <> ''
), starts AS (
  SELECT *, COUNT(*) OVER (${cohort} RANGE BETWEEN CURRENT ROW AND ${span} FOLLOWING) AS size
  FROM candidates
), members AS (
  SELECT instance_id, MAX(size) OVER (${cohort} RANGE BETWEEN ${span} PRECEDING AND CURRENT ROW) AS peak
  FROM starts
), classified AS (
  SELECT r.*, CASE WHEN m.peak >= ${BATCH_MIN_IDS} THEN m.peak ELSE 0 END AS batch_size,
         (r.status = 'active' AND r.active_users_7d > 0) AS engaged
  FROM recent r LEFT JOIN members m ON m.instance_id = r.instance_id
)`;

export function instanceWindow(now = Date.now()) {
  const cutoff = aliveCutoffIso(now);
  return [cutoff, cutoff, new Date(now - 90 * 86400000).toISOString()];
}

export const INSTANCE_COUNTS = `
  COUNT(*) AS instance_count,
  COUNT(*) FILTER (WHERE status = 'active') AS active_instances,
  COUNT(*) FILTER (WHERE status = 'pending') AS pending_instances,
  COUNT(*) FILTER (WHERE status = 'stale') AS stale_instances,
  COUNT(*) FILTER (WHERE status = 'one_shot') AS one_shot_instances,
  COUNT(*) FILTER (WHERE engaged) AS engaged_instances,
  COUNT(*) FILTER (WHERE batch_size > 0) AS suspected_batch_instances`;
