-- Design fixture for a single T3 environment. No changes to the deployed database.
-- Use a namespaced migration and the server's SQL service in the implementation.
PRAGMA foreign_keys = ON;

CREATE TABLE thread_live_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  session_ordinal INTEGER NOT NULL CHECK (session_ordinal > 0),
  owner_session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  offer_digest TEXT NOT NULL,
  live_model_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('reserved','signaling','awaiting_peer','active','closing','ended','failed')),
  provider_call_id TEXT,
  start_thread_sequence INTEGER NOT NULL,
  anchor_source_thread_id TEXT,
  anchor_item_id TEXT,
  first_delegated_message_id TEXT,
  lease_until_ms INTEGER NOT NULL,
  started_ms INTEGER NOT NULL,
  ended_ms INTEGER,
  end_reason TEXT,
  cleanup_pending INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending IN (0,1)),
  UNIQUE (thread_id, session_ordinal),
  UNIQUE (owner_session_id, request_id),
  CHECK ((state IN ('ended','failed')) = (ended_ms IS NOT NULL))
);

-- SQLite is local to one environment. Cover every nonterminal state.
CREATE UNIQUE INDEX thread_live_one_open ON thread_live_sessions ((1))
  WHERE ended_ms IS NULL;

CREATE TABLE thread_live_turns (
  session_id TEXT NOT NULL REFERENCES thread_live_sessions ON DELETE CASCADE,
  session_seq INTEGER NOT NULL CHECK (session_seq > 0),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  provider_turn_id TEXT,
  transcript TEXT NOT NULL,
  anchor_item_id TEXT,
  recorded_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id, session_seq),
  UNIQUE (session_id, role, provider_turn_id)
);

CREATE TABLE thread_live_delegations (
  session_id TEXT NOT NULL REFERENCES thread_live_sessions ON DELETE CASCADE,
  delegation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  pending_text TEXT,
  command_id TEXT NOT NULL UNIQUE,
  message_id TEXT NOT NULL UNIQUE,
  run_id TEXT,
  result_run_id TEXT,
  receipt_sequence INTEGER,
  disposition TEXT NOT NULL,
  PRIMARY KEY (session_id, delegation_id),
  UNIQUE (session_id, generation)
);

CREATE TABLE thread_live_context (
  session_id TEXT NOT NULL REFERENCES thread_live_sessions ON DELETE CASCADE,
  message_id TEXT PRIMARY KEY NOT NULL,
  from_seq INTEGER NOT NULL,
  through_seq INTEGER NOT NULL CHECK (through_seq >= from_seq),
  context_text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('delegation','tail'))
);
CREATE UNIQUE INDEX thread_live_one_tail ON thread_live_context(session_id)
  WHERE kind = 'tail';

CREATE TABLE thread_live_replies (
  session_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL,
  result_run_id TEXT NOT NULL,
  assistant_item_id TEXT NOT NULL,
  delivery TEXT NOT NULL CHECK (delivery IN ('claimed','written','unknown','suppressed')),
  PRIMARY KEY (session_id, result_run_id, assistant_item_id),
  FOREIGN KEY (session_id, delegation_id)
    REFERENCES thread_live_delegations(session_id, delegation_id) ON DELETE CASCADE
);
