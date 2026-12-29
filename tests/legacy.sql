CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, plan TEXT NOT NULL, quota_month TEXT NOT NULL,
  voice_limit_sec INTEGER NOT NULL, voice_used_sec INTEGER NOT NULL DEFAULT 0,
  avatar_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
  url TEXT, url_hash TEXT, vod_manifest_url TEXT,
  origin TEXT NOT NULL, atoms_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_url ON sources(url_hash);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  source_id TEXT NOT NULL REFERENCES sources(id), ordinal INTEGER NOT NULL,
  concept_key TEXT NOT NULL, body TEXT NOT NULL, start_sec INTEGER, end_sec INTEGER,
  annotations_json TEXT NOT NULL DEFAULT '[]',
  stability DOUBLE PRECISION, difficulty DOUBLE PRECISION, last_rating INTEGER,
  last_review_at TEXT, next_review_at TEXT NOT NULL,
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
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id)
);
CREATE INDEX IF NOT EXISTS logs_period ON review_logs(user_id,reviewed_at);
