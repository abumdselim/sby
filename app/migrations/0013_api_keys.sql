-- 0013_api_keys.sql — API keys for AI agents (Pass 18): any coding agent
-- (Cursor, Claude Code, Copilot…) can install and configure the widget via
-- the agent REST API (/api/agent/v1) or the MCP server (/mcp) with a
-- Bearer key. One key per account — rotate = replace. The plaintext key is
-- shown ONCE at creation; D1 stores only an HMAC-SHA256 hash (keyed by
-- MASTER_SECRET) + a display prefix, so a D1 leak never leaks usable keys.
-- Agent calls are rare (an install, a few config tweaks), so last_used_at
-- writes don't dent the rows-written budget.

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,      -- HMAC-SHA256(MASTER_SECRET, 'apikey:<key>')
  key_prefix TEXT NOT NULL,           -- first 14 chars, for display only
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
