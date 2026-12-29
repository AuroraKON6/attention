BEGIN;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, plan TEXT NOT NULL, quota_month TEXT NOT NULL,
  voice_limit_sec INTEGER NOT NULL, voice_used_sec INTEGER NOT NULL DEFAULT 0,
  avatar_json TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  settings_rev INTEGER NOT NULL DEFAULT 0,
  ai_day TEXT NOT NULL DEFAULT '',
  ai_used INTEGER NOT NULL DEFAULT 0,
  storage_bytes BIGINT NOT NULL DEFAULT 0,
  plan_until TEXT
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
  url TEXT, url_hash TEXT, vod_manifest_url TEXT,
  origin TEXT NOT NULL, atoms_json TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id),
  snapshot_hash TEXT,
  blob_key TEXT,
  blob_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_url ON sources(url_hash);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  source_id TEXT NOT NULL REFERENCES sources(id), ordinal INTEGER NOT NULL,
  concept_key TEXT NOT NULL, body TEXT NOT NULL, start_sec INTEGER, end_sec INTEGER,
  annotations_json TEXT NOT NULL DEFAULT '[]',
  stability DOUBLE PRECISION, difficulty DOUBLE PRECISION, last_rating INTEGER,
  last_review_at TEXT, next_review_at TEXT NOT NULL,
  reader_json TEXT NOT NULL DEFAULT '{}',
  reader_rev INTEGER NOT NULL DEFAULT 0,
  review_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (review_enabled IN (0,1)),
  UNIQUE(user_id,source_id,ordinal), UNIQUE(user_id,id)
);
CREATE INDEX IF NOT EXISTS nodes_due ON nodes(user_id,next_review_at);
CREATE INDEX IF NOT EXISTS nodes_concept ON nodes(user_id,concept_key);
CREATE TABLE IF NOT EXISTS edges (
  user_id TEXT NOT NULL, to_id TEXT NOT NULL, prereq_key TEXT NOT NULL,
  PRIMARY KEY(user_id,to_id,prereq_key),
  FOREIGN KEY(user_id,to_id) REFERENCES nodes(user_id,id)
);
CREATE TABLE IF NOT EXISTS review_logs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, node_id TEXT NOT NULL,
  mode TEXT NOT NULL, rating INTEGER NOT NULL, reviewed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id)
);
CREATE INDEX IF NOT EXISTS logs_period ON review_logs(user_id,reviewed_at);
CREATE INDEX IF NOT EXISTS sources_owner ON sources(owner_id,id);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('folder','note')),
  title TEXT NOT NULL, name_key TEXT NOT NULL,
  markdown TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  ai_excluded INTEGER NOT NULL DEFAULT 0 CHECK (ai_excluded IN (0,1)),
  UNIQUE(user_id,id),
  FOREIGN KEY(user_id,parent_id) REFERENCES documents(user_id,id),
  CHECK (id<>'' AND (parent_id IS NULL OR parent_id<>id)),
  CHECK (kind='note' OR (markdown='' AND tags_json='[]' AND links_json='[]'))
);
CREATE UNIQUE INDEX IF NOT EXISTS documents_name
  ON documents(user_id,COALESCE(parent_id,''),name_key);
CREATE INDEX IF NOT EXISTS documents_tree ON documents(user_id,parent_id,name_key,id);
CREATE TABLE IF NOT EXISTS annotations (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL, anchor_json TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '',
  comment_text TEXT NOT NULL DEFAULT '', image_key TEXT, image_bytes INTEGER NOT NULL DEFAULT 0,
  client_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,client_id),
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id),
  CHECK ((image_key IS NULL AND image_bytes=0) OR (image_key IS NOT NULL AND image_bytes>0))
);
CREATE INDEX IF NOT EXISTS annotations_node ON annotations(user_id,node_id,created_at,id);
CREATE TABLE IF NOT EXISTS study_days (
  user_id TEXT NOT NULL REFERENCES users(id), local_day TEXT NOT NULL, tz TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('free','gentle','strict')),
  items_json TEXT NOT NULL DEFAULT '[]', focus_sec INTEGER NOT NULL DEFAULT 0,
  focus_started_at TEXT, quiz_node_id TEXT, quiz_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT, rev INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(user_id,local_day),
  FOREIGN KEY(user_id,quiz_node_id) REFERENCES nodes(user_id,id),
  CHECK (focus_sec>=0 AND (checked_at IS NULL OR mode<>'free'))
);
COMMIT;
