-- A store that the published lossless-core 0.1.6 filled with its own passes.
-- m1..m12: a leaf around another one. m16..m30: a parent across a leaf it does not
-- hold. m31..m38: two passes over the same messages, which hides nothing.
PRAGMA foreign_keys = OFF;
CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id   TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL,
  text       TEXT NOT NULL,
  tokens     INTEGER NOT NULL,
  timestamp  INTEGER NOT NULL,
  payload    TEXT,
  removed_at INTEGER
);
CREATE TABLE summaries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('leaf','condensed')),
  text           TEXT NOT NULL,
  tokens         INTEGER NOT NULL,
  depth          INTEGER NOT NULL,
  first_entry_id TEXT NOT NULL,
  last_entry_id  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  thorough_text       TEXT,
  thorough_tokens     INTEGER,
  quality TEXT NOT NULL DEFAULT 'clean' CHECK (quality IN ('clean','clipped','mechanical','derived')),
  status         TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('pending','committed')),
  run            TEXT
);
CREATE TABLE runs (
  token      TEXT PRIMARY KEY NOT NULL,
  pid        INTEGER NOT NULL,
  session    TEXT,
  started_at INTEGER NOT NULL
);
CREATE TABLE files (
  file_id        TEXT PRIMARY KEY,
  path           TEXT NOT NULL,
  bytes          INTEGER NOT NULL,
  sha256         TEXT NOT NULL,
  kind           TEXT NOT NULL,
  preview        TEXT NOT NULL,
  first_entry_id TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE TABLE message_files (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, file_id)
);
CREATE TABLE summary_files (
  summary_id INTEGER NOT NULL REFERENCES summaries(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  PRIMARY KEY (summary_id, file_id)
);
CREATE TABLE provenance (
  summary_id INTEGER NOT NULL REFERENCES summaries(id) ON DELETE CASCADE,
  child_type TEXT NOT NULL CHECK (child_type IN ('message','summary')),
  child_id   INTEGER NOT NULL,
  PRIMARY KEY (summary_id, child_type, child_id)
);
CREATE TABLE model_state (
  model_key       TEXT PRIMARY KEY,
  chars_per_token REAL,
  samples         INTEGER NOT NULL DEFAULT 0,
  context_window  INTEGER,
  window_source   TEXT,
  updated_at      INTEGER NOT NULL
);
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text, entry_id UNINDEXED, content='messages', content_rowid='id'
);
CREATE INDEX idx_messages_entry ON messages(entry_id);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, entry_id)
    VALUES (new.id, substr(new.text, 1, 100000), new.entry_id);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, entry_id)
    VALUES ('delete', old.id, substr(old.text, 1, 100000), old.entry_id);
END;
CREATE UNIQUE INDEX idx_summaries_span ON summaries(first_entry_id, last_entry_id, kind);
CREATE INDEX idx_messages_role_timestamp ON messages(role, timestamp);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (1, 'm1', 'user', 'message 1 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (2, 'm2', 'assistant', 'message 2 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (3, 'm3', 'user', 'message 3 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (4, 'm4', 'assistant', 'message 4 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (5, 'm5', 'user', 'message 5 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (6, 'm6', 'assistant', 'message 6 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (7, 'm7', 'user', 'message 7 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (8, 'm8', 'assistant', 'message 8 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (9, 'm9', 'user', 'message 9 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (10, 'm10', 'assistant', 'message 10 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (11, 'm11', 'user', 'message 11 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (12, 'm12', 'assistant', 'message 12 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (13, 'm13', 'user', 'message 13 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (14, 'm14', 'assistant', 'message 14 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (15, 'm15', 'user', 'message 15 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (16, 'm16', 'assistant', 'message 16 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (17, 'm17', 'user', 'message 17 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (18, 'm18', 'assistant', 'message 18 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (19, 'm19', 'user', 'message 19 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (20, 'm20', 'assistant', 'message 20 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (21, 'm21', 'user', 'message 21 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (22, 'm22', 'assistant', 'message 22 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (23, 'm23', 'user', 'message 23 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (24, 'm24', 'assistant', 'message 24 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (25, 'm25', 'user', 'message 25 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (26, 'm26', 'assistant', 'message 26 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (27, 'm27', 'user', 'message 27 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (28, 'm28', 'assistant', 'message 28 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (29, 'm29', 'user', 'message 29 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (30, 'm30', 'assistant', 'message 30 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (31, 'm31', 'user', 'message 31 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (32, 'm32', 'assistant', 'message 32 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (33, 'm33', 'user', 'message 33 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (34, 'm34', 'assistant', 'message 34 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (35, 'm35', 'user', 'message 35 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (36, 'm36', 'assistant', 'message 36 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (37, 'm37', 'user', 'message 37 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (38, 'm38', 'assistant', 'message 38 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (39, 'm39', 'user', 'message 39 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO messages (id, entry_id, role, text, tokens, timestamp) VALUES (40, 'm40', 'assistant', 'message 40 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 20, 0);
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (1, 'leaf', 'summary 1', 3, 0, 'm5', 'm6', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (2, 'leaf', 'summary 2', 3, 0, 'm1', 'm7', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (3, 'leaf', 'summary 3', 3, 0, 'm8', 'm12', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (4, 'leaf', 'summary 4', 3, 0, 'm20', 'm21', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (5, 'leaf', 'summary 5', 3, 0, 'm16', 'm17', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (6, 'leaf', 'summary 6', 3, 0, 'm18', 'm19', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (7, 'leaf', 'summary 8', 3, 0, 'm22', 'm23', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (8, 'leaf', 'summary 9', 3, 0, 'm24', 'm25', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (9, 'leaf', 'summary 10', 3, 0, 'm26', 'm27', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (10, 'leaf', 'summary 11', 3, 0, 'm28', 'm29', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (11, 'leaf', 'summary 12', 3, 0, 'm30', 'm30', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (12, 'condensed', 'summary 13', 3, 1, 'm16', 'm30', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (13, 'leaf', 'summary 15', 3, 0, 'm31', 'm33', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (14, 'leaf', 'summary 16', 3, 0, 'm34', 'm36', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (15, 'leaf', 'summary 17', 3, 0, 'm31', 'm32', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (16, 'leaf', 'summary 18', 3, 0, 'm33', 'm34', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (17, 'leaf', 'summary 19', 3, 0, 'm35', 'm36', 0, 'clean', 'committed');
INSERT INTO summaries (id, kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, quality, status) VALUES (18, 'leaf', 'summary 20', 3, 0, 'm37', 'm38', 0, 'clean', 'committed');
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (1, 'message', 5);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (1, 'message', 6);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (2, 'message', 1);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (2, 'message', 2);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (2, 'message', 3);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (2, 'message', 4);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (2, 'message', 7);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (3, 'message', 8);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (3, 'message', 9);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (3, 'message', 10);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (3, 'message', 11);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (3, 'message', 12);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (4, 'message', 20);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (4, 'message', 21);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (5, 'message', 16);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (5, 'message', 17);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (6, 'message', 18);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (6, 'message', 19);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (7, 'message', 22);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (7, 'message', 23);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (8, 'message', 24);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (8, 'message', 25);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (9, 'message', 26);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (9, 'message', 27);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (10, 'message', 28);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (10, 'message', 29);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (11, 'message', 30);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 5);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 6);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 7);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 8);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 9);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 10);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (12, 'summary', 11);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (13, 'message', 31);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (13, 'message', 32);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (13, 'message', 33);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (14, 'message', 34);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (14, 'message', 35);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (14, 'message', 36);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (15, 'message', 31);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (15, 'message', 32);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (16, 'message', 33);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (16, 'message', 34);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (17, 'message', 35);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (17, 'message', 36);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (18, 'message', 37);
INSERT INTO provenance (summary_id, child_type, child_id) VALUES (18, 'message', 38);
PRAGMA user_version = 2;
