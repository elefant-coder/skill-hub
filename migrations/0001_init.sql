-- Skill Hub initial schema (plan.md §4)

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,                    -- 不変ID（16バイトランダムhex）
  token_hash TEXT NOT NULL UNIQUE,        -- SHA-256(hex)。平文は保存しない
  prefix TEXT NOT NULL,                   -- 表示用 先頭12文字
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','editor','member')),
  groups_json TEXT NOT NULL DEFAULT '["*"]' CHECK (json_valid(groups_json)),
  created_at TEXT NOT NULL,               -- ISO8601 UTC
  expires_at TEXT,                        -- member既定=発行+90日。NULL=無期限(admin用)
  revoked_at TEXT,
  last_used_at TEXT                       -- 1時間単位でthrottle更新
);

CREATE TABLE skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,              -- slug ^[a-z0-9][a-z0-9-]{0,40}$
  display_name TEXT NOT NULL,
  description TEXT NOT NULL,              -- ツールdescription＝発動条件を書く
  groups_json TEXT NOT NULL DEFAULT '["*"]' CHECK (json_valid(groups_json)),  -- OR判定（どれか1つ合えば可視）
  content TEXT NOT NULL,                  -- SKILL.md本文 最大32KB
  version INTEGER NOT NULL DEFAULT 1,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0,1)),  -- 既定=下書き
  updated_at TEXT NOT NULL,
  updated_by_token_id TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE skill_files (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  path TEXT NOT NULL,                     -- POSIX相対 ^[a-z0-9][a-zA-Z0-9._/-]{0,120}$ ・".."禁止・先頭"/"禁止・"\"禁止・各64KB・20個まで
  content TEXT NOT NULL,
  PRIMARY KEY (skill_id, path)
);

CREATE TABLE skill_versions (             -- 更新/削除時に旧版snapshot（ロールバック用）
  skill_id TEXT NOT NULL, version INTEGER NOT NULL,
  display_name TEXT NOT NULL, description TEXT NOT NULL, groups_json TEXT NOT NULL,
  content TEXT NOT NULL, files_json TEXT NOT NULL,  -- [{path,content}]
  saved_at TEXT NOT NULL, saved_by TEXT NOT NULL,
  PRIMARY KEY (skill_id, version)
);

CREATE TABLE invites (
  code TEXT PRIMARY KEY,                  -- 32hex
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role = 'member'),   -- ★招待はmember限定（editor/adminは管理画面で直接発行し手渡し）
  groups_json TEXT NOT NULL CHECK (json_valid(groups_json)),
  expires_at TEXT NOT NULL,               -- 既定72h
  claimed_at TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  token_id TEXT,                          -- 不変IDを必ず記録（無認証イベントはNULL）
  actor TEXT NOT NULL,                    -- 表示名 or 'anonymous'
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'ok',     -- ok / deny / fail
  target TEXT, detail TEXT, ip TEXT
);
CREATE INDEX idx_audit_id ON audit_log(id DESC);
