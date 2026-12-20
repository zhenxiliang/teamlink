CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, git_email TEXT, handle TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, member_id TEXT NOT NULL, public_key TEXT NOT NULL, name TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_at TEXT NOT NULL, used_by TEXT, expires_at TEXT, member_id TEXT);
CREATE TABLE IF NOT EXISTS repos (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, member_id TEXT NOT NULL, repo_id TEXT NOT NULL, tool TEXT NOT NULL,
  started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS sessions_repo_seen ON sessions(repo_id, last_seen_at);
CREATE INDEX IF NOT EXISTS sessions_member ON sessions(member_id, repo_id);
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, sender_member_id TEXT NOT NULL, sender_session_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('message', 'question', 'answer')), summary TEXT NOT NULL,
  claims TEXT NOT NULL DEFAULT '[]', to_names TEXT NOT NULL DEFAULT '[]', reply_to TEXT, client_id TEXT,
  created_at TEXT NOT NULL, via TEXT, basis TEXT,
  UNIQUE (sender_member_id, client_id)
);
CREATE INDEX IF NOT EXISTS notices_session ON notices(sender_session_id, created_at);
CREATE INDEX IF NOT EXISTS notices_created ON notices(created_at);
CREATE INDEX IF NOT EXISTS notices_sender ON notices(sender_member_id, created_at);
-- Cover only questions. Look up the signed member's asks in one repository
-- before joining replies; do not index the body or every incoming notice.
CREATE INDEX IF NOT EXISTS notices_asked ON notices(sender_member_id, repo_id, created_at, id) WHERE type = 'question';
CREATE INDEX IF NOT EXISTS notices_reply ON notices(reply_to, created_at) WHERE type = 'answer';
CREATE TABLE IF NOT EXISTS recipients (
  notice_id TEXT NOT NULL, member_id TEXT NOT NULL, delivered_at TEXT, delivered_session TEXT,
  acked_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (notice_id, member_id)
);
CREATE INDEX IF NOT EXISTS recipients_member ON recipients(member_id, delivered_at);
CREATE INDEX IF NOT EXISTS recipients_unacked ON recipients(member_id, acked_at);
