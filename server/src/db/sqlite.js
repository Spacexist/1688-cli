const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { DEFAULT_SECURITY_POLICY } = require("../context/security-policy");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS automation_operations (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, operation_id)
);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  max_devices INTEGER NOT NULL DEFAULT 1,
  device_policy TEXT NOT NULL DEFAULT 'KICK_OLDEST',
  daily_score_limit INTEGER NOT NULL DEFAULT 500,
  daily_collect_limit INTEGER NOT NULL DEFAULT 100,
  rpm_limit INTEGER NOT NULL DEFAULT 120,
  max_sub_accounts INTEGER NOT NULL DEFAULT 0,
  features_json TEXT NOT NULL DEFAULT '{}',
  monthly_credits_grant INTEGER NOT NULL DEFAULT 0,
  price_yuan INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scoring_models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'tenant',
  owner_tenant_id INTEGER NULL,
  variant TEXT NOT NULL DEFAULT 'compact_pca',
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  threshold_default REAL NOT NULL DEFAULT 0.97,
  auc_score REAL NULL,
  ap_score REAL NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  active_model_id INTEGER NULL REFERENCES scoring_models(id) ON DELETE SET NULL,
  model_access_mode TEXT NOT NULL DEFAULT 'inherit',
  custom_score_threshold REAL NULL,
  credits_balance INTEGER NOT NULL DEFAULT 0,
  cache_version INTEGER NOT NULL DEFAULT 1,
  storage_quota_mb INTEGER NOT NULL DEFAULT 2048,
  group_id INTEGER NULL,
  parent_tenant_id INTEGER NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_type TEXT NOT NULL DEFAULT 'owner',
  risk_control_json TEXT NULL,
  sourcing_ranking_json TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_user_id INTEGER NOT NULL,
  owner_tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  max_sub_accounts INTEGER NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_groups_owner_tenant ON user_groups(owner_tenant_id);

CREATE TABLE IF NOT EXISTS tenant_models (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  model_id INTEGER NOT NULL REFERENCES scoring_models(id) ON DELETE CASCADE,
  custom_threshold REAL NULL,
  granted_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, model_id)
);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  provider TEXT NULL,
  resource TEXT NULL,
  request_id TEXT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_tenant ON credit_ledger(tenant_id, id DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_operations (
  tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_pool_migrations (
  actor_tenant_id INTEGER PRIMARY KEY,
  payer_tenant_id INTEGER NOT NULL,
  moved_credits INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  parent_user_id INTEGER NULL,
  account_class TEXT NOT NULL DEFAULT 'main',
  max_sub_accounts INTEGER NULL,
  username TEXT UNIQUE NOT NULL,
  contact TEXT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  status TEXT NOT NULL DEFAULT 'active',
  token_version INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER UNIQUE NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'trial',
  starts_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  override_limits_json TEXT NOT NULL DEFAULT '{}',
  updated_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  device_fingerprint TEXT NOT NULL,
  device_name TEXT NULL,
  client_type TEXT NOT NULL DEFAULT 'web',
  last_ip TEXT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT NULL,
  session_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, device_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_devices_user_active ON user_devices(user_id, revoked_at);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES user_devices(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT NULL,
  replaced_by_id INTEGER NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refresh_user_dev ON refresh_tokens(user_id, device_id);

CREATE TABLE IF NOT EXISTS tenant_integrations (
  tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  miaoshou_cookie_enc TEXT NULL,
  miaoshou_updated_at TEXT NULL,
  prompts_json TEXT NULL,
  client_prefs_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_storyboard_templates (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  system_prompt TEXT NOT NULL,
  default_template_id TEXT NOT NULL,
  templates_json TEXT NOT NULL,
  template_count INTEGER NOT NULL DEFAULT 0,
  is_customized INTEGER NOT NULL DEFAULT 0,
  submit_count INTEGER NOT NULL DEFAULT 0,
  last_submitted_at TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_storyboard_tenant ON user_storyboard_templates(tenant_id);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  product_id TEXT NULL,
  temu_main_id TEXT NULL,
  payload_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, platform, platform_id)
);
CREATE INDEX IF NOT EXISTS idx_products_tenant_order ON products(tenant_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_products_tenant_main ON products(tenant_id, temu_main_id);
CREATE INDEX IF NOT EXISTS idx_products_tenant_source ON products(tenant_id, platform, product_id);
CREATE INDEX IF NOT EXISTS idx_products_tenant_bound ON products(tenant_id, CAST(json_extract(payload_json, '$.bound_1688_platform_id') AS TEXT), sort_order, id) WHERE json_valid(payload_json);

-- One immutable receipt per compose, generation batch or adoption. Generated
-- pages and their settlement records stay in the existing toolbox task store.
CREATE TABLE IF NOT EXISTS product_image_operations (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  product_row_id INTEGER NOT NULL,
  key_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  job_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('compose','generate','adopt')),
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_product_image_jobs ON product_image_operations(tenant_id, job_id, action);
CREATE INDEX IF NOT EXISTS idx_product_image_recent ON product_image_operations(tenant_id, product_row_id, created_at DESC);

CREATE TABLE IF NOT EXISTS product_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  module TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, token)
);
CREATE INDEX IF NOT EXISTS idx_history_tenant ON product_history(tenant_id, id DESC);

CREATE TABLE IF NOT EXISTS image_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  source_url TEXT NULL,
  object_key TEXT NULL,
  source TEXT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, relative_path)
);

-- Local-only references can precede a server upload. Join on (tenant_id, sha256)
-- so attaching the file later does not require another product revision.
CREATE TABLE IF NOT EXISTS product_image_assets (
  tenant_id INTEGER NOT NULL,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  usage TEXT NOT NULL CHECK (usage IN ('gallery', 'detail', 'sku')),
  sku_index INTEGER NOT NULL,
  sku_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('upload', 'generated')),
  PRIMARY KEY (tenant_id, platform, platform_id, product_version, usage, sku_index, position),
  FOREIGN KEY (tenant_id, platform, platform_id) REFERENCES products(tenant_id, platform, platform_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_tasks (
  id TEXT NOT NULL,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  task_type TEXT NOT NULL,
  platform TEXT NULL,
  platform_id TEXT NULL,
  temu_main_id TEXT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  credit_tx_id INTEGER NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_type, id)
);
CREATE INDEX IF NOT EXISTS idx_ai_tasks_tenant ON ai_tasks(tenant_id, task_type, updated_at DESC);

CREATE TABLE IF NOT EXISTS daily_usage_counters (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  scored_count INTEGER NOT NULL DEFAULT 0,
  collected_count INTEGER NOT NULL DEFAULT 0,
  image_edit_count INTEGER NOT NULL DEFAULT 0,
  toolbox_count INTEGER NOT NULL DEFAULT 0,
  tuba_calls INTEGER NOT NULL DEFAULT 0,
  kimi_calls INTEGER NOT NULL DEFAULT 0,
  credits_spent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, usage_date)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NULL,
  user_id INTEGER NULL,
  action TEXT NOT NULL,
  resource TEXT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  ip TEXT NULL,
  request_method TEXT NULL,
  request_url TEXT NULL,
  request_json TEXT NOT NULL DEFAULT '{}',
  response_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ip_blocklist (
  ip TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'manual',
  expires_at TEXT NULL,
  created_by INTEGER NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS upstream_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  baseurl TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  quality TEXT NOT NULL DEFAULT 'high',
  timeout_ms INTEGER NOT NULL DEFAULT 120000,
  apikey_enc TEXT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  weight INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT NULL,
  last_test_at TEXT NULL,
  last_test_ok INTEGER NULL,
  last_latency_ms INTEGER NULL,
  last_error TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_upstream_channels_kind ON upstream_channels(kind, is_active, priority DESC);

CREATE TABLE IF NOT EXISTS risk_words (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  term TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'high',
  suggestion TEXT NOT NULL DEFAULT '',
  match_mode TEXT NOT NULL DEFAULT 'auto',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(category, term)
);
CREATE INDEX IF NOT EXISTS idx_risk_words_active ON risk_words(is_active, severity);

CREATE TABLE IF NOT EXISTS redemption_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'credits',
  credit_amount INTEGER NOT NULL DEFAULT 0,
  plan_code TEXT NULL,
  extend_days INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redemption_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id INTEGER NOT NULL REFERENCES redemption_codes(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NULL,
  delta_credits INTEGER NOT NULL DEFAULT 0,
  extend_days INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(code_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT UNIQUE NOT NULL,
  max_credits INTEGER NULL,
  used_credits INTEGER NOT NULL DEFAULT 0,
  allowed_models_json TEXT NULL,
  allowed_ips_json TEXT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["*"]',
  expires_at TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant ON api_tokens(tenant_id, id DESC);

CREATE TABLE IF NOT EXISTS model_invocation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NULL,
  category TEXT NOT NULL,
  model_id INTEGER NULL,
  model_code TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  channel_id INTEGER NULL,
  channel_name TEXT NOT NULL DEFAULT '',
  tenant_id INTEGER NULL,
  user_id INTEGER NULL,
  username TEXT NULL,
  account_class TEXT NULL,
  action TEXT NOT NULL DEFAULT '',
  batch_id TEXT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  done_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  threshold_used REAL NULL,
  prompt_tokens INTEGER NULL,
  completion_tokens INTEGER NULL,
  total_tokens INTEGER NULL,
  credits_cost INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  http_status INTEGER NOT NULL DEFAULT 200,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  inference_ms INTEGER NULL,
  download_ms INTEGER NULL,
  error_code TEXT NULL,
  error_message TEXT NULL,
  request_payload_json TEXT NOT NULL DEFAULT '{}',
  response_summary_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  finished_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_mil_created ON model_invocation_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_mil_cat_model ON model_invocation_logs(category, model_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mil_tenant ON model_invocation_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mil_batch ON model_invocation_logs(batch_id, tenant_id, id DESC);

CREATE TABLE IF NOT EXISTS ali1688_shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_key TEXT NOT NULL,
  name TEXT NOT NULL,
  login_status TEXT NOT NULL DEFAULT 'unknown',
  login_username TEXT NOT NULL DEFAULT '',
  publish_config_json TEXT NOT NULL DEFAULT '{}',
  last_checked_at TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, shop_key)
);
CREATE INDEX IF NOT EXISTS idx_ali1688_shops_tenant ON ali1688_shops(tenant_id, id ASC);

-- Reviews are historical records. Keep their snapshots after product or shop removal.
CREATE TABLE IF NOT EXISTS review_batches (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  request_key_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  shop_id INTEGER NOT NULL,
  shop_name TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, request_key_hash)
);
CREATE INDEX IF NOT EXISTS idx_review_batches_recent ON review_batches(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS review_items (
  tenant_id INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','redo')),
  reason TEXT NOT NULL DEFAULT '',
  decided_by INTEGER,
  decided_at TEXT,
  PRIMARY KEY (tenant_id, batch_id, id),
  UNIQUE (tenant_id, batch_id, ordinal),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES review_batches(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ali1688_order_summaries (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, shop_id, order_id)
);

CREATE TABLE IF NOT EXISTS shop_operations (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, record_key TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,shop_id,kind,record_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_request_once ON shop_operations(tenant_id,record_key) WHERE kind='request';
CREATE INDEX IF NOT EXISTS shop_schedule ON shop_operations(kind,json_extract(data,'$.next')) WHERE kind='schedule';
CREATE TABLE IF NOT EXISTS shop_access (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  shops TEXT NOT NULL, actions TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS ali1688_seller_summary (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  synced_at TEXT NOT NULL,
  source TEXT NOT NULL,
  groups_json TEXT NOT NULL,
  PRIMARY KEY(tenant_id, shop_id)
);
CREATE TABLE IF NOT EXISTS ali1688_seller_offers (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  offer_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  product TEXT NOT NULL,
  metrics TEXT,
  tasks TEXT,
  PRIMARY KEY(tenant_id, shop_id, offer_id)
);
CREATE INDEX IF NOT EXISTS idx_seller_updated ON ali1688_seller_offers(tenant_id, shop_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ali1688_publish_tasks (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  product_platform TEXT NOT NULL DEFAULT 'temu',
  product_platform_id TEXT NOT NULL,
  product_name TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'draft',
  cat_id TEXT NOT NULL DEFAULT '',
  cargo_number TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  stage TEXT NOT NULL DEFAULT 'queued',
  offer_id TEXT NOT NULL DEFAULT '',
  draft_id TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ali1688_matrix_tasks (
  task_id TEXT PRIMARY KEY REFERENCES ali1688_publish_tasks(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL,
  actor_json TEXT NOT NULL,
  source_task_id TEXT,
  decision_key TEXT,
  UNIQUE(tenant_id, source_task_id),
  UNIQUE(tenant_id, decision_key)
);
CREATE INDEX IF NOT EXISTS idx_ali1688_pub_tenant ON ali1688_publish_tasks(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ali1688_pub_batch ON ali1688_publish_tasks(tenant_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_ali1688_pub_shop ON ali1688_publish_tasks(tenant_id, shop_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ali1688_listing_events (
  seq INTEGER PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  actor INTEGER NOT NULL,
  actor_json TEXT,
  request_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  data TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE(tenant_id,request_key,target)
);
CREATE INDEX IF NOT EXISTS idx_listing_event ON ali1688_listing_events(tenant_id,shop_id,kind,target,seq);

-- Public field definitions only. Tenant overrides are stored in ali1688_listing_modules.
CREATE TABLE IF NOT EXISTS ali1688_category_templates (
  cat_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  custom_limit INTEGER NOT NULL,
  attributes_json TEXT NOT NULL CHECK(json_valid(attributes_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (cat_id,version)
);

CREATE TABLE IF NOT EXISTS ali1688_listing_modules (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((kind='logistics' AND shop_id IS NOT NULL) OR
         (kind IN ('category','content','rules') AND shop_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_listing_modules ON ali1688_listing_modules(tenant_id,shop_id,kind,target,version);

-- Offline references never participate in shop resolution or publishing.
CREATE TABLE IF NOT EXISTS ali1688_logistics_archive (
  tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  captured_at TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE TABLE IF NOT EXISTS ali1688_product_freight (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  binding TEXT NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  freight_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id,shop_id,binding,product_id)
);

CREATE TABLE IF NOT EXISTS production_runs (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_json TEXT NOT NULL,
  request_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  shop_id INTEGER NOT NULL,
  goal TEXT NOT NULL CHECK (goal IN ('preflight', 'draft')),
  status TEXT NOT NULL DEFAULT 'queued',
  stage TEXT NOT NULL DEFAULT 'queued',
  preflight_json TEXT,
  batch_id TEXT,
  task_id TEXT UNIQUE,
  draft_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_production_recent ON production_runs(tenant_id, updated_at DESC);

-- The shop worker, explicit retries and crash recovery all update the same receipt.
CREATE TRIGGER IF NOT EXISTS production_draft_progress
AFTER UPDATE OF status, stage ON ali1688_publish_tasks
WHEN NEW.mode='draft'
BEGIN
  UPDATE production_runs SET status=NEW.status, stage=NEW.stage, updated_at=NEW.updated_at,
    draft_id=CASE WHEN NEW.status='draft' THEN NEW.draft_id END,
    error_code=NULLIF(NEW.error_code,''), error_message=NULLIF(NEW.error_message,'')
  WHERE tenant_id=NEW.tenant_id AND task_id=NEW.id AND batch_id=NEW.batch_id;
END;

CREATE TABLE IF NOT EXISTS ali1688_traffic_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES ali1688_shops(id) ON DELETE CASCADE,
  stat_date TEXT NOT NULL,
  uv INTEGER NOT NULL DEFAULT 0,
  pv INTEGER NOT NULL DEFAULT 0,
  reveal_cnt INTEGER NOT NULL DEFAULT 0,
  ctr REAL NOT NULL DEFAULT 0,
  inquiry_count INTEGER NOT NULL DEFAULT 0,
  order_count INTEGER NOT NULL DEFAULT 0,
  gmv REAL NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT 'sync',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, shop_id, stat_date)
);
CREATE INDEX IF NOT EXISTS idx_ali1688_traffic_tenant ON ali1688_traffic_snapshots(tenant_id, stat_date DESC);

CREATE TABLE IF NOT EXISTS ali1688_companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_url TEXT NOT NULL,
  member_id TEXT NOT NULL DEFAULT '',
  company_name TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  product_count INTEGER NOT NULL DEFAULT 0,
  last_scraped_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, shop_url)
);
CREATE INDEX IF NOT EXISTS idx_ali1688_companies_tenant ON ali1688_companies(tenant_id, last_scraped_at DESC);

CREATE TABLE IF NOT EXISTS ali1688_scrape_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  company_url TEXT NOT NULL,
  shop_id INTEGER NULL REFERENCES ali1688_shops(id) ON DELETE SET NULL,
  max_pages INTEGER NOT NULL DEFAULT 2,
  max_products INTEGER NOT NULL DEFAULT 24,
  include_details INTEGER NOT NULL DEFAULT 0,
  detail_limit INTEGER NOT NULL DEFAULT 5,
  ingest_to_pool INTEGER NOT NULL DEFAULT 1,
  auto_publish_shop_ids_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  last_run_at TEXT NULL,
  last_job_id TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  last_count INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ali1688_tpl_tenant ON ali1688_scrape_templates(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ali1688_scrape_jobs (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_id INTEGER NULL REFERENCES ali1688_shops(id) ON DELETE SET NULL,
  company_id INTEGER NULL REFERENCES ali1688_companies(id) ON DELETE SET NULL,
  template_id INTEGER NULL REFERENCES ali1688_scrape_templates(id) ON DELETE SET NULL,
  target_url TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_json TEXT NOT NULL DEFAULT '{}',
  company_json TEXT NULL,
  products_json TEXT NULL,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ali1688_jobs_tenant ON ali1688_scrape_jobs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ali1688_jobs_company ON ali1688_scrape_jobs(tenant_id, company_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS ali1688_competitor_watch (
  template_id INTEGER PRIMARY KEY REFERENCES ali1688_scrape_templates(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  interval_hours INTEGER NOT NULL,
  next_at TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_ali1688_watch_due ON ali1688_competitor_watch(next_at);
CREATE TABLE IF NOT EXISTS ali1688_competitor_offers (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES ali1688_companies(id) ON DELETE CASCADE,
  offer_id TEXT NOT NULL,
  first_job TEXT NOT NULL, last_job TEXT NOT NULL,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
  published_at TEXT, platform_id TEXT, product_json TEXT NOT NULL,
  PRIMARY KEY(tenant_id, company_id, offer_id)
);
CREATE INDEX IF NOT EXISTS idx_ali1688_competitor_time ON ali1688_competitor_offers(tenant_id,company_id,published_at);

CREATE TABLE IF NOT EXISTS studio_pipelines (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  stages_json TEXT NOT NULL DEFAULT '{}',
  media_lineage_json TEXT NOT NULL DEFAULT '{}',
  compose_options_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, platform, platform_id)
);
CREATE INDEX IF NOT EXISTS idx_studio_pipelines_tenant ON studio_pipelines(tenant_id, updated_at DESC);

-- A draft note belongs to one workspace product row, even when its external ID is later reused.
CREATE TABLE IF NOT EXISTS studio_review_notes (
  product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (length(text) <= 600),
  version INTEGER NOT NULL CHECK (version > 0)
);

CREATE TABLE IF NOT EXISTS studio_revisions (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  step TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'superseded')),
  summary TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  actor_user_id INTEGER NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT NULL,
  archived_at TEXT NULL,
  resolution_note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_studio_revisions_product ON studio_revisions(tenant_id, platform, platform_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_revisions_status ON studio_revisions(tenant_id, status, created_at DESC);
`;

const DEFAULT_PLANS = [
  {
    code: "trial",
    name: "试用版",
    max_devices: 1,
    device_policy: "KICK_OLDEST",
    daily_score_limit: 500,
    daily_collect_limit: 100,
    rpm_limit: 60,
    max_sub_accounts: 2,
    monthly_credits_grant: 20,
    price_yuan: 0,
    features: {
      export_enabled: false,
      allow_1688: false,
      allow_image_edit: false,
      allow_toolbox: false,
      allow_local_scoring: false,
      allow_custom_model: false
    }
  },
  {
    code: "basic",
    name: "基础付费版",
    max_devices: 1,
    device_policy: "KICK_OLDEST",
    daily_score_limit: 5000,
    daily_collect_limit: 2000,
    rpm_limit: 180,
    max_sub_accounts: 3,
    monthly_credits_grant: 500,
    price_yuan: 0,
    features: {
      export_enabled: true,
      allow_1688: true,
      allow_image_edit: true,
      allow_toolbox: true,
      allow_local_scoring: false,
      allow_custom_model: false
    }
  },
  {
    code: "pro",
    name: "专业定制版",
    max_devices: 1,
    device_policy: "KICK_OLDEST",
    daily_score_limit: 50000,
    daily_collect_limit: 10000,
    rpm_limit: 600,
    max_sub_accounts: 10,
    monthly_credits_grant: 3000,
    price_yuan: 0,
    features: {
      export_enabled: true,
      allow_1688: true,
      allow_image_edit: true,
      allow_toolbox: true,
      allow_local_scoring: true,
      allow_custom_model: true
    }
  }
];

const DEFAULT_BILLING_RATES = {
  credits_per_yuan: 10,
  tuba_image_cost: 10,
  kimi_brief_cost: 2,
  canvas_plan_cost: 2,
  canvas_plan_always: true,
  kimi_listing_cost: 3,
  kimi_billing_mode: "fixed",
  kimi_credits_per_1k_tokens: 2,
  llm_scoring_cost: 1,
  llm_scoring_billing_mode: "fixed",
  llm_scoring_credits_per_1k_tokens: 1,
  model_multipliers: {}
};

const DEFAULT_HOMEPAGE_SETTINGS = {
  brand_title: "星绘空间",
  hero_tagline: "选品打分不用接外部 API、每天海量畅筛；越用越懂你的选品眼光，10 秒筛完 100 款直通找货、做套图与上架。",
  video_bilibili_url: "",
  video_title: "实拍演示：0 API 成本极速选品，一键做到套图上架",
  video_desc: "一镜看懂怎么不花 API 费用快速挑出爆款、越用越准，并直接 1688 找货核价、出套图传妙手。",
  contact_name: "星绘空间客服",
  contact_wechat: "",
  contact_phone: "",
  contact_email: "",
  contact_qq: "",
  contact_hours: "09:30 - 21:30（北京时间）",
  contact_note: "如需开通 Base / Pro 套餐、团队扩容或积分兑换充值，欢迎通过以上方式联系。",
  exchange_note: "选品打分与采集 0 积分 / 0 API 费用；AI 生图与文案按主账号共享积分池结算，失败自动全额退还。"
};

const DEFAULT_REGISTRATION_SETTINGS = {
  enabled: false,
  default_plan_code: "trial",
  valid_days: 7,
  initial_credits: 20
};

const DEFAULT_ANNOUNCEMENT_SETTINGS = {
  enabled: false,
  level: "info",
  title: "",
  content: "",
  maintenance_mode: false,
  maintenance_message: "系统正在维护升级，请稍后再试。"
};

const DEFAULT_IMAGE_QUEUE_SETTINGS = {
  server_max_concurrency: 1000,
  per_account_max_concurrency: 100,
  submit_interval_ms: 640
};

/** Recover version floors only from retained evidence of a prior product at this key. */
function backfillDeletedProductVersions(db, archiveDb) {
  const remember = db.prepare(`INSERT INTO deleted_product_versions(tenant_id,platform,platform_id,last_version)
    SELECT id,?,?,? FROM tenants WHERE id=?
    ON CONFLICT(tenant_id,platform,platform_id) DO UPDATE SET last_version=MAX(last_version,excluded.last_version)`);
  if (archiveDb) {
    // The private archive lives in a separate database and survives a workspace wipe.
    for (const row of archiveDb.prepare(`SELECT tenant_id,platform,workspace_platform_id,product_version
      FROM permanent_products WHERE workspace_deleted=1 AND workspace_platform_id<>''`).iterate()) {
      remember.run(row.platform, row.workspace_platform_id, row.product_version, row.tenant_id);
    }
  } else {
    db.exec(`INSERT INTO deleted_product_versions(tenant_id,platform,platform_id,last_version)
      SELECT tenant_id,platform,platform_id,MAX(base_version) FROM studio_revisions
      WHERE archived_at IS NOT NULL GROUP BY tenant_id,platform,platform_id`);
    const history = db.prepare(`SELECT tenant_id,module,snapshot_json FROM product_history
      WHERE module IN ('delete','clear_platform','import','restore_chunked') AND json_valid(snapshot_json)`);
    for (const row of history.iterate()) {
      const record = JSON.parse(row.snapshot_json)?.record;
      const items = row.module === "delete" ? [record] : record?.records;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const id = item?.platform_id || item?.main_id;
        const version = Number(item?.version || 1);
        if (id && Number.isSafeInteger(version) && version > 0) {
          remember.run(String(item.platform || "temu").toLowerCase(), String(id), version, row.tenant_id);
        }
      }
    }
  }
  // A pre-upgrade recreation may already be using an old version. Retain its row,
  // note and original image references, but require a fresh read before editing it.
  const collisions = db.prepare(`SELECT p.id,d.last_version FROM products p JOIN deleted_product_versions d
    USING (tenant_id,platform,platform_id) WHERE p.version<=d.last_version AND json_valid(p.payload_json)`).all();
  if (!collisions.length) return;
  const { ImageAssetRepository } = require("../repositories/image-asset.repository");
  const assets = new ImageAssetRepository({ db });
  const advance = db.prepare(`UPDATE products SET version=?,payload_json=json_set(payload_json,'$.version',CAST(? AS INTEGER))
    WHERE id=? RETURNING tenant_id,platform,platform_id,payload_json`);
  for (const { id, last_version } of collisions) {
    const row = advance.get(last_version + 1, last_version + 1, id);
    assets.indexProduct(JSON.parse(row.payload_json), row.platform, row.platform_id, row.tenant_id);
  }
}

function migrateArchivedProductVersions(db, archiveDb) {
  runInTransaction(db, () => {
    const first = db.prepare(`INSERT OR IGNORE INTO system_settings(key,value_json,updated_at)
      VALUES('archived_product_versions_v1','true',?)`).run(new Date().toISOString());
    if (first.changes) backfillDeletedProductVersions(db, archiveDb);
  });
}

/** Idempotently migrate schema without changing balances or established model policies. */
function migrateSchemaColumns(db) {
  const ensureColumn = (table, column, ddl) => {
    const cols = db.prepare("PRAGMA table_info(" + table + ")").all().map((c) => String(c.name));
    if (!cols.includes(column)) {
      db.exec("ALTER TABLE " + table + " ADD COLUMN " + ddl);
      return true;
    }
    return false;
  };
  if (ensureColumn("studio_revisions", "archived_at", "archived_at TEXT NULL")) {
    // Older releases left Studio data behind when the product was removed.
    db.exec(`
      DELETE FROM studio_pipelines AS s WHERE NOT EXISTS (
        SELECT 1 FROM products p WHERE p.tenant_id = s.tenant_id AND p.platform = s.platform AND p.platform_id = s.platform_id
      );
      UPDATE studio_revisions AS r SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE NOT EXISTS (
        SELECT 1 FROM products p WHERE p.tenant_id = r.tenant_id AND p.platform = r.platform AND p.platform_id = r.platform_id
      );
    `);
  }
  // Live rows carry their own version. This floor outlives all forms of product deletion,
  // including full-workspace clears that intentionally remove the undo history.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deleted_product_versions'").get()) {
    db.exec(`CREATE TABLE deleted_product_versions (
      tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      platform TEXT NOT NULL, platform_id TEXT NOT NULL, last_version INTEGER NOT NULL,
      PRIMARY KEY(tenant_id,platform,platform_id)
    ) WITHOUT ROWID`);
    db.exec("DELETE FROM system_settings WHERE key='archived_product_versions_v1'");
    backfillDeletedProductVersions(db);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS remember_deleted_product_version AFTER DELETE ON products
    WHEN EXISTS (SELECT 1 FROM tenants WHERE id=OLD.tenant_id)
    BEGIN
      INSERT INTO deleted_product_versions(tenant_id,platform,platform_id,last_version)
      VALUES(OLD.tenant_id,OLD.platform,OLD.platform_id,MAX(1,OLD.version))
      ON CONFLICT(tenant_id,platform,platform_id) DO UPDATE SET last_version=MAX(last_version,excluded.last_version);
    END;`);
  // Single deletion, bulk replacement and workspace clear all remove product rows.
  // Keep the audit trail but never attach old decisions to a reused product key.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS studio_archive_product AFTER DELETE ON products
    BEGIN
      DELETE FROM studio_pipelines
        WHERE tenant_id = OLD.tenant_id AND platform = OLD.platform AND platform_id = OLD.platform_id;
      UPDATE studio_revisions SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE tenant_id = OLD.tenant_id AND platform = OLD.platform AND platform_id = OLD.platform_id AND archived_at IS NULL;
    END;
  `);
  const addedObjectKey = ensureColumn("image_assets", "object_key", "object_key TEXT NULL");
  ensureColumn("image_assets", "source", "source TEXT NULL");
  // Historical local files may have different paths but identical contents.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_private_image_sha ON image_assets(tenant_id, sha256) WHERE object_key IS NOT NULL");
  if (addedObjectKey) {
    // Backfill existing references once, without opening files or changing stored product versions.
    const { ImageAssetRepository } = require("../repositories/image-asset.repository");
    const assets = new ImageAssetRepository({ db });
    const rows = db.prepare(`SELECT tenant_id,platform,platform_id,version,payload_json FROM products
      WHERE instr(payload_json, '/api/v1/cache/image/') > 0 AND json_valid(payload_json)`);
    for (const row of rows.iterate()) {
      assets.indexProduct({ ...JSON.parse(row.payload_json), version: row.version }, row.platform, row.platform_id, row.tenant_id);
    }
  }
  ensureColumn("plans", "rpm_limit", "rpm_limit INTEGER NOT NULL DEFAULT 120");
  const addedMaxSubAccounts = ensureColumn("plans", "max_sub_accounts", "max_sub_accounts INTEGER NOT NULL DEFAULT 0");
  ensureColumn("plans", "price_yuan", "price_yuan INTEGER NOT NULL DEFAULT 0");
  const addedPlanPlatformScoring = ensureColumn("plans", "platform_scoring_json", "platform_scoring_json TEXT NULL");
  ensureColumn("tenants", "custom_score_threshold", "custom_score_threshold REAL NULL");
  ensureColumn("tenants", "credits_balance", "credits_balance INTEGER NOT NULL DEFAULT 0");
  ensureColumn("tenants", "credit_pool_mode", "credit_pool_mode TEXT NOT NULL DEFAULT 'shared'");
  ensureColumn("tenants", "group_id", "group_id INTEGER NULL");
  ensureColumn("tenants", "parent_tenant_id", "parent_tenant_id INTEGER NULL");
  ensureColumn("tenants", "account_type", "account_type TEXT NOT NULL DEFAULT 'main'");
  ensureColumn("tenants", "risk_control_json", "risk_control_json TEXT NULL");
  ensureColumn("tenants", "platform_scoring_json", "platform_scoring_json TEXT NULL");
  ensureColumn("tenants", "sourcing_ranking_json", "sourcing_ranking_json TEXT NULL");
  const addedModelAccessMode = ensureColumn("tenants", "model_access_mode", "model_access_mode TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn("user_devices", "session_version", "session_version INTEGER NOT NULL DEFAULT 1");
  ensureColumn("users", "parent_user_id", "parent_user_id INTEGER NULL");
  ensureColumn("users", "account_class", "account_class TEXT NOT NULL DEFAULT 'main'");
  ensureColumn("users", "max_sub_accounts", "max_sub_accounts INTEGER NULL");
  ensureColumn("daily_usage_counters", "tuba_calls", "tuba_calls INTEGER NOT NULL DEFAULT 0");
  ensureColumn("daily_usage_counters", "kimi_calls", "kimi_calls INTEGER NOT NULL DEFAULT 0");
  ensureColumn("daily_usage_counters", "llm_scoring_calls", "llm_scoring_calls INTEGER NOT NULL DEFAULT 0");
  ensureColumn("daily_usage_counters", "credits_spent", "credits_spent INTEGER NOT NULL DEFAULT 0");
  ensureColumn("scoring_models", "description", "description TEXT NOT NULL DEFAULT ''");
  ensureColumn("scoring_models", "config_json", "config_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn("audit_logs", "request_method", "request_method TEXT NULL");
  ensureColumn("audit_logs", "request_url", "request_url TEXT NULL");
  ensureColumn("audit_logs", "request_json", "request_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn("audit_logs", "response_json", "response_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn("credit_ledger", "payer_tenant_id", "payer_tenant_id INTEGER NULL");
  ensureColumn("credit_ledger", "operation_key", "operation_key TEXT NULL");
  ensureColumn("credit_ledger", "original_ledger_id", "original_ledger_id INTEGER NULL");
  ensureColumn("credit_ledger", "settlement_outstanding", "settlement_outstanding INTEGER NOT NULL DEFAULT 0");
  ensureColumn("ali1688_shops", "publish_config_json", "publish_config_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn("ali1688_shops", "verified_at", "verified_at TEXT");
  ensureColumn("ali1688_shops", "cdp_json", "cdp_json TEXT");
  ensureColumn("production_runs", "existing_draft_id", "existing_draft_id TEXT");
  ensureColumn("production_runs", "listing_choice_json", "listing_choice_json TEXT");
  ensureColumn("ali1688_product_freight","address_id","address_id TEXT");
  ensureColumn("ali1688_product_freight","freight_type","freight_type TEXT NOT NULL DEFAULT 'T'");
  ensureColumn("ali1688_publish_tasks", "draft_check_json", "draft_check_json TEXT");
  ensureColumn("ali1688_publish_tasks", "flow_progress_json", "flow_progress_json TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_cdp_endpoint ON ali1688_shops(json_extract(cdp_json,'$.ip'),json_extract(cdp_json,'$.port')) WHERE cdp_json IS NOT NULL");
  ensureColumn("ali1688_traffic_snapshots", "reveal_cnt", "reveal_cnt INTEGER NOT NULL DEFAULT 0");
  ensureColumn("ali1688_traffic_snapshots", "meta_json", "meta_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn("ali1688_scrape_jobs", "template_id", "template_id INTEGER NULL");
  if (ensureColumn("ali1688_scrape_templates", "share_new", "share_new INTEGER NOT NULL DEFAULT 0")) {
    // Upgrade scheduled list-only watches without enabling disabled schedules or changing product imports.
    db.exec(`UPDATE ali1688_scrape_templates SET share_new=1
      WHERE ingest_to_pool=0 AND include_details=0
      AND id IN (SELECT template_id FROM ali1688_competitor_watch WHERE interval_hours>0)`);
  }
  // Materialize attribution once. Explicit historical payer metadata always wins over later account moves.
  db.exec(`UPDATE credit_ledger SET payer_tenant_id = COALESCE(
    CASE WHEN json_valid(meta_json) THEN CAST(json_extract(meta_json, '$.billing_tenant_id') AS INTEGER) END,
    (SELECT payer_tenant_id FROM credit_pool_migrations WHERE actor_tenant_id = credit_ledger.tenant_id),
    (SELECT COALESCE(parent_tenant_id, id) FROM tenants WHERE id = credit_ledger.tenant_id), tenant_id)
    WHERE payer_tenant_id IS NULL;
    UPDATE credit_ledger SET original_ledger_id = COALESCE(
      CASE WHEN json_valid(meta_json) THEN CAST(json_extract(meta_json, '$.original_ledger_id') AS INTEGER) END,
      CASE WHEN resource GLOB 'refund:[0-9]*' OR resource GLOB 'settle:[0-9]*' THEN CAST(substr(resource, instr(resource, ':') + 1) AS INTEGER) END)
      WHERE original_ledger_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_payer ON credit_ledger(payer_tenant_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_original ON credit_ledger(original_ledger_id, action_type);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_pending ON credit_ledger(tenant_id, id) WHERE settlement_outstanding > 0;
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_payer_pending ON credit_ledger(payer_tenant_id, id) WHERE settlement_outstanding > 0;
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_resource_action ON credit_ledger(resource, action_type, tenant_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_operation ON credit_ledger(tenant_id, operation_key) WHERE operation_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_credit_pool_payer ON credit_pool_migrations(payer_tenant_id, actor_tenant_id);
    CREATE TRIGGER IF NOT EXISTS credit_ledger_fixed_attribution AFTER INSERT ON credit_ledger
    BEGIN UPDATE credit_ledger SET
      payer_tenant_id = COALESCE(NEW.payer_tenant_id,
        CASE WHEN json_valid(NEW.meta_json) THEN CAST(json_extract(NEW.meta_json, '$.billing_tenant_id') AS INTEGER) END,
        (SELECT COALESCE(parent_tenant_id, id) FROM tenants WHERE id = NEW.tenant_id), NEW.tenant_id),
      original_ledger_id = COALESCE(NEW.original_ledger_id,
        CASE WHEN json_valid(NEW.meta_json) THEN CAST(json_extract(NEW.meta_json, '$.original_ledger_id') AS INTEGER) END,
        CASE WHEN NEW.resource GLOB 'refund:[0-9]*' OR NEW.resource GLOB 'settle:[0-9]*' THEN CAST(substr(NEW.resource, instr(NEW.resource, ':') + 1) AS INTEGER) END)
      WHERE id = NEW.id; END;`);
  const historicalRefundDuplicates = db.prepare("SELECT original_ledger_id FROM credit_ledger WHERE action_type = 'refund' AND original_ledger_id IS NOT NULL GROUP BY original_ledger_id HAVING COUNT(*) > 1 LIMIT 1").get();
  if (!historicalRefundDuplicates) {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_ledger_refund_original ON credit_ledger(original_ledger_id) WHERE action_type = 'refund' AND original_ledger_id IS NOT NULL");
  } else {
    process.stderr.write("[billing] Historical duplicate refunds require reconciliation; existing ledger entries were retained.\n");
  }
  // Old clients write attribution through meta/resource; enforce the same idempotency for those INSERTs too.
  db.exec(`CREATE TRIGGER IF NOT EXISTS credit_ledger_refund_once BEFORE INSERT ON credit_ledger
    WHEN NEW.action_type = 'refund' AND EXISTS (
      SELECT 1 FROM credit_ledger WHERE action_type = 'refund' AND original_ledger_id = COALESCE(NEW.original_ledger_id,
        CASE WHEN json_valid(NEW.meta_json) THEN CAST(json_extract(NEW.meta_json, '$.original_ledger_id') AS INTEGER) END,
        CASE WHEN NEW.resource GLOB 'refund:[0-9]*' THEN CAST(substr(NEW.resource, 8) AS INTEGER) END))
    BEGIN SELECT RAISE(ABORT, 'DUPLICATE_REFUND'); END;`);

  db.exec("CREATE INDEX IF NOT EXISTS idx_tenants_parent ON tenants(parent_tenant_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_tenants_group ON tenants(group_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_users_parent ON users(parent_user_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_users_class ON users(account_class);");

  // Backfill plan RPM defaults cleanly when existing rows were migrated with fallback 120
  db.prepare("UPDATE plans SET rpm_limit = 60 WHERE code = 'trial' AND rpm_limit = 120").run();
  db.prepare("UPDATE plans SET rpm_limit = 180 WHERE code = 'basic' AND rpm_limit = 120").run();
  db.prepare("UPDATE plans SET rpm_limit = 600 WHERE code = 'pro' AND rpm_limit = 120").run();
  if (addedMaxSubAccounts) {
    db.prepare("UPDATE plans SET max_sub_accounts = 0 WHERE code = 'trial'").run();
    db.prepare("UPDATE plans SET max_sub_accounts = 3 WHERE code = 'basic'").run();
    db.prepare("UPDATE plans SET max_sub_accounts = 10 WHERE code = 'pro'").run();
  }

  const now = new Date().toISOString();
  // Ensure existing admin/sub/main tenants and users carry normalized account_class ('main' | 'sub' | 'admin')
  db.prepare(
    "UPDATE tenants SET account_type = 'admin' "
    + "WHERE parent_tenant_id IS NULL AND account_type IN ('owner', 'main') "
    + "AND EXISTS (SELECT 1 FROM users u WHERE u.tenant_id = tenants.id AND u.role = 'admin')"
  ).run();
  db.prepare(
    "UPDATE tenants SET account_type = 'main' "
    + "WHERE parent_tenant_id IS NULL AND account_type = 'owner'"
  ).run();
  db.prepare(
    "UPDATE tenants SET account_type = 'sub' "
    + "WHERE parent_tenant_id IS NOT NULL AND account_type != 'sub'"
  ).run();
  db.prepare(
    "UPDATE users SET account_class = 'admin' WHERE role = 'admin'"
  ).run();
  db.prepare(
    "UPDATE users SET account_class = 'sub' "
    + "WHERE role != 'admin' AND (role = 'member' OR parent_user_id IS NOT NULL "
    + "OR EXISTS (SELECT 1 FROM tenants t WHERE t.id = users.tenant_id AND t.parent_tenant_id IS NOT NULL))"
  ).run();
  db.prepare(
    "UPDATE users SET account_class = 'main' "
    + "WHERE role != 'admin' AND account_class NOT IN ('main', 'sub')"
  ).run();
  // Sync max_sub_accounts onto main user rows when already set in user_groups
  db.prepare(
    "UPDATE users SET max_sub_accounts = (SELECT ug.max_sub_accounts FROM user_groups ug WHERE ug.owner_tenant_id = users.tenant_id LIMIT 1) "
    + "WHERE account_class = 'main' AND max_sub_accounts IS NULL "
    + "AND EXISTS (SELECT 1 FROM user_groups ug WHERE ug.owner_tenant_id = users.tenant_id AND ug.max_sub_accounts IS NOT NULL)"
  ).run();
  // Ensure existing main tenants have a corresponding internal linkage row if needed
  const missingGroups = db.prepare(
    "SELECT t.id AS tenant_id, t.name AS tenant_name, u.id AS user_id, u.username "
    + "FROM tenants t JOIN users u ON u.tenant_id = t.id "
    + "WHERE t.parent_tenant_id IS NULL AND t.account_type IN ('owner', 'main') AND u.role = 'owner' "
    + "AND NOT EXISTS (SELECT 1 FROM user_groups ug WHERE ug.owner_tenant_id = t.id) "
    + "GROUP BY t.id"
  ).all();
  for (const row of missingGroups) {
    const grpName = String(row.username || row.tenant_name || ("组" + row.tenant_id)) + " 用户组";
    const info = db.prepare(
      "INSERT OR IGNORE INTO user_groups (name, owner_user_id, owner_tenant_id, max_sub_accounts, status, created_at, updated_at) "
      + "VALUES (?, ?, ?, NULL, 'active', ?, ?)"
    ).run(grpName, Number(row.user_id), Number(row.tenant_id), now, now);
    const groupId = Number(info.lastInsertRowid || 0) || Number(
      (db.prepare("SELECT id FROM user_groups WHERE owner_tenant_id = ?").get(Number(row.tenant_id)) || {}).id || 0
    );
    if (groupId > 0) {
      db.prepare("UPDATE tenants SET group_id = ? WHERE id = ? AND group_id IS NULL").run(groupId, Number(row.tenant_id));
    }
  }
  // Translate legacy nonempty grant lists once; an empty list retains inheritance.
  if (addedModelAccessMode) {
    db.prepare(
      "UPDATE tenants SET model_access_mode = 'explicit' "
      + "WHERE EXISTS (SELECT 1 FROM tenant_models tm WHERE tm.tenant_id = tenants.id)"
    ).run();
  }

  // Enforce single-device single-place login policy across all plans and trim stale concurrent devices.
  db.prepare(
    "UPDATE plans SET max_devices = 1, device_policy = 'KICK_OLDEST' WHERE max_devices != 1 OR device_policy != 'KICK_OLDEST'"
  ).run();
  const multiDevUsers = db.prepare(
    "SELECT ud.user_id FROM user_devices ud JOIN users u ON u.id = ud.user_id "
    + "WHERE ud.revoked_at IS NULL AND u.role != 'admin' GROUP BY ud.user_id HAVING COUNT(*) > 1"
  ).all();
  for (const row of multiDevUsers) {
    const keep = db.prepare(
      "SELECT id FROM user_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY datetime(last_seen_at) DESC, id DESC LIMIT 1"
    ).get(Number(row.user_id));
    if (keep && keep.id) {
      db.prepare("UPDATE user_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?")
        .run(now, Number(row.user_id), Number(keep.id));
      db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND device_id != ? AND revoked_at IS NULL")
        .run(now, Number(row.user_id), Number(keep.id));
    }
  }

  // Enforce unified main-account shared credit pool: merge any legacy sub-account balance into its main account idempotently.
  const legacySubsWithCredits = db.prepare(
    "SELECT id, parent_tenant_id, credits_balance FROM tenants WHERE parent_tenant_id IS NOT NULL AND credits_balance > 0"
  ).all();
  for (const sub of legacySubsWithCredits) {
    const subId = Number(sub.id);
    const parentId = Number(sub.parent_tenant_id);
    const amount = Math.max(0, Number(sub.credits_balance || 0));
    if (amount <= 0) continue;
    const parentRow = db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(parentId);
    if (!parentRow) continue;
    const nextParentBal = Number(parentRow.credits_balance || 0) + amount;
    db.prepare("UPDATE tenants SET credits_balance = 0, credit_pool_mode = 'shared', updated_at = ? WHERE id = ?").run(now, subId);
    db.prepare("UPDATE tenants SET credits_balance = ?, credit_pool_mode = 'shared', updated_at = ? WHERE id = ?").run(nextParentBal, now, parentId);
    db.prepare(
      "INSERT INTO credit_pool_migrations (actor_tenant_id, payer_tenant_id, moved_credits, created_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(actor_tenant_id) DO UPDATE SET payer_tenant_id = excluded.payer_tenant_id, moved_credits = credit_pool_migrations.moved_credits + excluded.moved_credits, created_at = excluded.created_at"
    ).run(subId, parentId, amount, now);
    const meta = JSON.stringify({ billing_tenant_id: parentId, actor_tenant_id: subId, note: "历史子账号存量积分自动合入主池" });
    const insLedger = db.prepare(
      "INSERT INTO credit_ledger (tenant_id, delta, balance_after, action_type, provider, resource, meta_json, created_at) VALUES (?, ?, ?, 'pool_migration', 'group', ?, ?, ?)"
    );
    insLedger.run(subId, -amount, 0, "pool-migration:" + subId, meta, now);
    insLedger.run(parentId, amount, nextParentBal, "pool-migration:" + subId, meta, now);
  }
  db.prepare("UPDATE tenants SET credit_pool_mode = 'shared' WHERE credit_pool_mode != 'shared'").run();

  // Enforce full sub-account inheritance from main account: idempotently clear any legacy sub-account overrides.
  const subTenantScope = "(SELECT id FROM tenants WHERE parent_tenant_id IS NOT NULL)";
  db.prepare(
    "UPDATE subscriptions SET override_limits_json = '{}' "
    + "WHERE tenant_id IN " + subTenantScope + " AND override_limits_json != '{}'"
  ).run();
  db.prepare(
    "DELETE FROM tenant_models WHERE tenant_id IN " + subTenantScope
  ).run();
  db.prepare(
    "UPDATE tenants SET model_access_mode = 'inherit', active_model_id = NULL, custom_score_threshold = NULL, "
    + "risk_control_json = NULL, platform_scoring_json = NULL, sourcing_ranking_json = NULL "
    + "WHERE parent_tenant_id IS NOT NULL "
    + "AND (model_access_mode != 'inherit' OR active_model_id IS NOT NULL OR custom_score_threshold IS NOT NULL "
    + "OR risk_control_json IS NOT NULL OR platform_scoring_json IS NOT NULL OR sourcing_ranking_json IS NOT NULL)"
  ).run();

  // Repair legacy kimi/DeepSeek text channels erroneously saved with image endpoint or bogus model.
  db.prepare(
    "UPDATE upstream_channels SET endpoint = '/chat/completions', "
    + "fail_count = CASE WHEN LOWER(TRIM(endpoint)) IN ('/v1/images/edits', '/images/edits') THEN 0 ELSE fail_count END, "
    + "cooldown_until = CASE WHEN LOWER(TRIM(endpoint)) IN ('/v1/images/edits', '/images/edits') THEN NULL ELSE cooldown_until END, "
    + "last_test_ok = CASE WHEN LOWER(TRIM(endpoint)) IN ('/v1/images/edits', '/images/edits') THEN NULL ELSE last_test_ok END, "
    + "last_error = CASE WHEN LOWER(TRIM(endpoint)) IN ('/v1/images/edits', '/images/edits') THEN NULL ELSE last_error END "
    + "WHERE kind = 'kimi' AND LOWER(TRIM(endpoint)) IN ('', '/v1/images/edits', '/images/edits', '/v1/images/generations')"
  ).run();
  db.prepare(
    "UPDATE upstream_channels SET model = 'deepseek-flash', supports_vision = 1, fail_count = 0, cooldown_until = NULL, last_test_ok = NULL, last_error = NULL "
    + "WHERE kind = 'kimi' AND (LOWER(baseurl) LIKE '%deepseek.com%' OR LOWER(name) LIKE '%deepseek%') "
    + "AND LOWER(TRIM(model)) IN ('', 'gpt-image-2', 'moonshot-v1-8k', 'deepseek-flash-4.1', 'deepseek-v4.1-flash', 'deepseekv4.1flash', 'deepseek-chat')"
  ).run();
  db.prepare(
    "UPDATE upstream_channels SET supports_vision = 1 "
    + "WHERE kind = 'kimi' AND LOWER(TRIM(model)) IN ('deepseek-flash', 'deepseek-v4-pro') AND supports_vision = 0"
  ).run();
  // Repair scoring_llm channels erroneously saved with image endpoint or reasoning model.
  db.prepare(
    "UPDATE upstream_channels SET endpoint = '/chat/completions', fail_count = 0, cooldown_until = NULL, last_test_ok = NULL, last_error = NULL "
    + "WHERE kind = 'scoring_llm' AND LOWER(TRIM(endpoint)) IN ('', '/v1/images/edits', '/images/edits', '/v1/images/generations')"
  ).run();
  db.prepare(
    "UPDATE upstream_channels SET model = 'deepseek-chat', fail_count = 0, cooldown_until = NULL, last_test_ok = NULL, last_error = NULL "
    + "WHERE kind = 'scoring_llm' AND LOWER(TRIM(model)) IN ('', 'gpt-image-2', 'deepseek-reasoner', 'deepseek-r1')"
  ).run();
}

/** Seed default global billing prices, registration, announcement & image queue settings if missing. */
function seedDefaultSystemSettings(db) {
  const now = new Date().toISOString();
  const ins = db.prepare("INSERT OR IGNORE INTO system_settings (key, value_json, updated_at) VALUES (?, ?, ?)");
  ins.run("billing_rates", JSON.stringify(DEFAULT_BILLING_RATES), now);
  ins.run("registration", JSON.stringify(DEFAULT_REGISTRATION_SETTINGS), now);
  ins.run("announcement", JSON.stringify(DEFAULT_ANNOUNCEMENT_SETTINGS), now);
  const queueDefaults = JSON.stringify(DEFAULT_IMAGE_QUEUE_SETTINGS);
  ins.run("image_queue_policy", queueDefaults, now);
  // Only migrate the two unmodified seeds. Admin saves have legacy aliases
  // too, so an explicitly selected zero interval survives a restart.
  const automaticSeed = perAccount => JSON.stringify({
    server_max_concurrency: 1000, per_account_max_concurrency: perAccount, submit_interval_ms: 0
  });
  db.prepare("UPDATE system_settings SET value_json = ?, updated_at = ? WHERE key = 'image_queue_policy' AND value_json IN (?, ?)")
    .run(queueDefaults, now, automaticSeed(10), automaticSeed(100));
}

function seedCategoryTemplates(db) {
  const templates=require("./ali1688-attributes.json");
  const insert=db.prepare(`INSERT INTO ali1688_category_templates
    (cat_id,version,name,source,custom_limit,attributes_json,created_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(cat_id,version) DO NOTHING`);
  const now=new Date().toISOString();
  for (const [id,row] of Object.entries(templates)) {
    insert.run(id,row.version,row.name,row.source,row.maxCustomItems,JSON.stringify(row.attributes),now);
    if(id==="1037271"){
      const attributes=row.attributes.map(a=>a.id==="p-18066441"
        ? {...a,styleGroups:require("./ali1688-stud-styles.json")} : a);
      insert.run(id,4,row.name,row.source,row.maxCustomItems,JSON.stringify(attributes),now);
    }
  }
}

/** Open or create the multi-tenant SQLite database and seed base subscription plans. */
function openSqliteDatabase(dbFilePath) {
  const resolved = path.resolve(String(dbFilePath || "./data/db/fashionclip.db"));
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  const channelColumns = new Set(db.prepare("PRAGMA table_info(upstream_channels)").all().map(row => row.name));
  for (const [name, type] of [
    ["supports_multi_image", "INTEGER NOT NULL DEFAULT 0"],
    ["max_reference_images", "INTEGER NOT NULL DEFAULT 1"],
    ["image_max_concurrency", "INTEGER NOT NULL DEFAULT 100"],
    ["result_hosts_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["protocol_mode", "TEXT NOT NULL DEFAULT 'auto'"],
    ["poll_endpoint", "TEXT NOT NULL DEFAULT ''"],
    ["supports_vision", "INTEGER NOT NULL DEFAULT 0"],
    ["last_balance_json", "TEXT NULL"],
    ["last_balance_at", "TEXT NULL"]
  ]) {
    if (!channelColumns.has(name)) db.exec("ALTER TABLE upstream_channels ADD COLUMN " + name + " " + type);
  }
  const milColumns = new Set(db.prepare("PRAGMA table_info(model_invocation_logs)").all().map(row => row.name));
  if (!milColumns.has("download_ms")) {
    db.exec("ALTER TABLE model_invocation_logs ADD COLUMN download_ms INTEGER NULL");
  }
  const apiTokenColumns = new Set(db.prepare("PRAGMA table_info(api_tokens)").all().map(row => row.name));
  if (!apiTokenColumns.has("scopes_json")) {
    db.exec("ALTER TABLE api_tokens ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '[\"*\"]'");
  }
  runInTransaction(db, () => migrateSchemaColumns(db));
  runInTransaction(db, () => seedCategoryTemplates(db));
  seedDefaultPlans(db);
  seedDefaultSystemSettings(db);
  // Sync existing DB trial plan grant once from registration.initial_credits so trial UI matches actual gift credits.
  try {
    const trialRow = db.prepare("SELECT monthly_credits_grant, platform_scoring_json FROM plans WHERE code = 'trial'").get();
    const regRow = db.prepare("SELECT value_json FROM system_settings WHERE key = 'registration'").get();
    if (trialRow && regRow && Number(trialRow.monthly_credits_grant || 0) === 0 && !trialRow.platform_scoring_json) {
      const regParsed = JSON.parse(String(regRow.value_json || "{}"));
      const regCredits = Math.max(0, Math.floor(Number(regParsed.initial_credits || 0)));
      if (regCredits > 0) {
        db.prepare("UPDATE plans SET monthly_credits_grant = ? WHERE code = 'trial'").run(regCredits);
      }
    }
  } catch (_) {}
  return db;
}

/** Seed idempotent trial, basic and pro plans when missing. */
function seedDefaultPlans(db) {
  const now = new Date().toISOString();
  const insert = db.prepare(
    "INSERT OR IGNORE INTO plans (code, name, max_devices, device_policy, daily_score_limit, daily_collect_limit, rpm_limit, max_sub_accounts, features_json, monthly_credits_grant, price_yuan, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)"
  );
  for (let index = 0; index < DEFAULT_PLANS.length; index += 1) {
    const plan = DEFAULT_PLANS[index];
    insert.run(
      plan.code,
      plan.name,
      plan.max_devices,
      plan.device_policy,
      plan.daily_score_limit,
      plan.daily_collect_limit,
      Number(plan.rpm_limit || 120),
      Number(plan.max_sub_accounts || 0),
      JSON.stringify(plan.features),
      plan.monthly_credits_grant,
      Number(plan.price_yuan || 0),
      now
    );
  }
}

const transactionDepths = new WeakMap();
const transactionEffects = new WeakMap();

/** Publish runtime effects only when the owning outer transaction commits. */
function afterTransactionCommit(db, callback) {
  const frame = db && transactionEffects.get(db)?.at(-1);
  if (frame) frame.commit.push(callback);
  else callback();
}

/** Restore runtime state if this savepoint or any owning transaction rolls back. */
function afterTransactionRollback(db, callback) {
  const frame = db && transactionEffects.get(db)?.at(-1);
  if (frame) frame.rollback.push(callback);
}

/** Run synchronous SQLite statements atomically; nested service calls use savepoints. */
function runInTransaction(db, callback) {
  const depth = transactionDepths.get(db) || 0;
  const savepoint = "service_tx_" + depth;
  db.exec(depth ? "SAVEPOINT " + savepoint : "BEGIN IMMEDIATE;");
  const frames = transactionEffects.get(db) || [];
  const effects = { commit: [], rollback: [] };
  frames.push(effects);
  transactionEffects.set(db, frames);
  let committed = false;
  transactionDepths.set(db, depth + 1);
  try {
    const result = callback();
    db.exec(depth ? "RELEASE SAVEPOINT " + savepoint : "COMMIT;");
    committed = true;
    return result;
  } catch (error) {
    try {
      if (depth) {
        db.exec("ROLLBACK TO SAVEPOINT " + savepoint);
        db.exec("RELEASE SAVEPOINT " + savepoint);
      } else db.exec("ROLLBACK;");
    } catch (rollbackError) {
      // Ignore rollback noise if connection already aborted.
    }
    throw error;
  } finally {
    transactionDepths.set(db, depth);
    frames.pop();
    if (committed && frames.length) {
      frames.at(-1).commit.push(...effects.commit);
      frames.at(-1).rollback.push(...effects.rollback);
    } else if (committed) {
      for (const publish of effects.commit) publish();
    } else {
      for (const restore of effects.rollback.reverse()) {
        try { restore(); } catch (_) { /* Preserve the original transaction failure. */ }
      }
    }
  }
}

module.exports = {
  openSqliteDatabase: openSqliteDatabase,
  migrateArchivedProductVersions,
  seedDefaultPlans: seedDefaultPlans,
  runInTransaction: runInTransaction,
  afterTransactionCommit,
  afterTransactionRollback,
  DEFAULT_PLANS: DEFAULT_PLANS,
  DEFAULT_BILLING_RATES: DEFAULT_BILLING_RATES,
  DEFAULT_HOMEPAGE_SETTINGS: DEFAULT_HOMEPAGE_SETTINGS,
  DEFAULT_REGISTRATION_SETTINGS: DEFAULT_REGISTRATION_SETTINGS,
  DEFAULT_ANNOUNCEMENT_SETTINGS: DEFAULT_ANNOUNCEMENT_SETTINGS,
  DEFAULT_SECURITY_POLICY: DEFAULT_SECURITY_POLICY,
  DEFAULT_IMAGE_QUEUE_SETTINGS: DEFAULT_IMAGE_QUEUE_SETTINGS
};
