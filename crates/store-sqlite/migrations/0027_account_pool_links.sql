-- Hub-side manual overrides controlling cross-node account pool grouping
-- (explicit merges for providers without stable vendor identities, or explicit splits).
CREATE TABLE IF NOT EXISTS account_pool_links (
    node        TEXT NOT NULL,
    account_id  TEXT NOT NULL,
    provider    TEXT NOT NULL,
    group_key   TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (node, account_id)
);
