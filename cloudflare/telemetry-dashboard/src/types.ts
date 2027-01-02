export interface Overview {
  instances: number;
  active_instances?: number;
  pending_instances?: number;
  engaged_instances?: number;
  suspected_batch_instances?: number;
  stale_instances?: number;
  one_shot_instances?: number;
  legacy_shared_ids?: number;
  reporting_instances?: number;
  active_users_7d: number;
  active_users_30d?: number;
  active_users_90d?: number;
  total_conversations: number;
  error_rate_percent: number;
  latency_p50_ms: number | null;
  latency_p95_ms: number | null;
  latency_p99_ms: number | null;
  api_metric_window_hours?: number;
  health_freshness_hours?: number;
}

export interface Instance {
  instance_id: string;
  version: string;
  active_users_7d: number;
  active_users_30d?: number;
  active_users_90d?: number;
  total_conversations: number;
  error_count_24h: number;
  api_failure_count_24h: number;
  last_report_at: string;
  installed_at?: string | null;
  node_version: string | null;
  os_platform: string | null;
  geo_country?: string | null;
  geo_region?: string | null;
  degraded_features?: number;
  status?: InstanceStatus;
  legacy_shared?: boolean;
  batch_size?: number;
}

export type InstanceStatus = 'active' | 'pending' | 'stale' | 'one_shot';
export type InstanceStatusFilter = InstanceStatus | 'engaged' | 'batch' | 'all';

export interface VersionDistribution {
  version: string;
  count: number;
}

export interface InstancesResponse {
  instances: Instance[];
  total: number;
  limit: number;
  offset: number;
  status?: InstanceStatusFilter;
  status_counts?: Record<InstanceStatus, number>;
  alive_hours?: number;
  engaged_instances?: number;
  suspected_batch_instances?: number;
  batch_window_hours?: number;
  batch_min_ids?: number;
  version_distribution: VersionDistribution[];
}

export interface ErrorGroup {
  stack_fingerprint: string;
  error_type: string;
  category: string;
  message: string;
  affected_instances: number;
  total_count: number;
  last_seen: string;
  metadata?: string;
  versions?: string;
}

export interface ErrorsResponse {
  errors: ErrorGroup[];
  total: number;
  limit: number;
  offset: number;
}

export interface RelatedError {
  stack_fingerprint: string;
  error_type: string;
  category: string;
  message: string | null;
  count: number;
  last_seen: string;
}

export interface FeedbackItem {
  id: number;
  instance_id: string;
  version: string;
  type: string;
  subject: string;
  body: string | null;
  contact_email: string | null;
  received_at: string;
  related_errors?: RelatedError[];
}

export interface FeatureHealth {
  feature: string;
  attempts: number;
  successes: number;
  broken_instances: number;
  reporting_instances: number;
  last_success_at: string | null;
}

/** 按日累计的功能用量汇总（plugin_feature_daily） */
export interface FeatureUsage {
  feature: string;
  total_attempts: number;
  total_successes: number;
  instances: number;
  since: string | null;
  until: string | null;
}

/** 按场景、模型累计的完整请求结果（成功与失败都有分母）。 */
export interface ModelUsage {
  scenario: string;
  model_name: string;
  total_attempts: number;
  total_successes: number;
  instances: number;
  since: string | null;
  until: string | null;
}

export interface FeatureHealthResponse {
  features: FeatureHealth[];
  usage?: FeatureUsage[];
  model_usage?: ModelUsage[];
  usage_window_days?: number;
  snapshot_max_age_hours?: number;
}

export interface TestdataQualityRate {
  count: number;
  total: number;
  rate: number | null;
}

export interface TestdataQualityDistributionItem {
  key: string;
  count: number;
}

export type TestdataSpecConsensusStatus = 'consensus' | 'adjudicated' | 'unresolved';

export interface TestdataSpecConsensusDistributionItem extends TestdataQualityDistributionItem {
  key: TestdataSpecConsensusStatus;
}

export type TestdataModelRole = 'primary' | 'fallback';

export interface TestdataModelRoleMetrics {
  runs: number;
  completed: TestdataQualityRate;
  verified: TestdataQualityRate;
  failed: TestdataQualityRate;
}

export interface TestdataStageLatency {
  stage: string;
  runs: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface TestdataQualityResponse {
  window_days: number;
  total_runs: number;
  metrics?: Partial<Record<
    | 'pipeline_completion'
    | 'verified'
    | 'would_block'
    | 'accepted_unchanged'
    | 'accepted_edited'
    | 'discarded'
    | 'regenerated'
    | 'model_escalation_rescue'
    | 'verified_but_teacher_changed',
    TestdataQualityRate
  >>;
  failure_codes?: TestdataQualityDistributionItem[];
  failure_stages?: TestdataQualityDistributionItem[];
  failure_artifacts?: TestdataQualityDistributionItem[];
  risk_tiers?: TestdataQualityDistributionItem[];
  stage_latency?: TestdataStageLatency[];
  model_roles?: Record<TestdataModelRole, TestdataModelRoleMetrics>;
  problem_spec?: {
    extraction_succeeded: TestdataQualityRate;
    constraint_count: number;
    invariant_count: number;
    uncertainty_count: number;
    consensus_statuses: TestdataSpecConsensusDistributionItem[];
  };
  templates?: Partial<Record<'py' | 'java' | 'cc', {
    requested: number;
    verified: number;
    rate: number | null;
  }>>;
  checker?: {
    configured?: TestdataQualityRate;
    read?: TestdataQualityRate;
    compiled?: TestdataQualityRate;
    executed?: TestdataQualityRate;
    infra_failure?: TestdataQualityRate;
    infra_failures?: number;
  };
  mutation?: {
    runs: number;
    generated: number;
    historical: number;
    viable: number;
    killed: number;
    survived: number;
    average_score: number | null;
  };
  stress?: Partial<Record<
    'generated' | 'valid' | 'dropped_invalid' | 'unique' | 'compared' | 'agreed',
    number
  >>;
  version_trend?: Array<{
    plugin_version: string;
    runs: number;
    pipeline_completed: number;
    verified: number;
    would_block: number;
  }>;
}

export interface Alert {
  id: number;
  alert_key: string;
  severity: string;
  title: string;
  detail: string | null;
  created_at: string;
}

export interface TelegramConfig {
  enabled: boolean;
  configured: boolean;
  decryptable: boolean;
  bot_id: string | null;
  chat_id: string | null;
}

export interface TelegramConfigInput {
  enabled: boolean;
  chat_id: string;
  token?: string; // omitted ⇒ keep existing token
}

export type Tab = 'overview' | 'instances' | 'errors' | 'feature-health' | 'testdata-quality' | 'alerts' | 'feedback';
