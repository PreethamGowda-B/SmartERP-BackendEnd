-- Migration 061: Additive profile avatar_url columns for users and customers.
-- Safe and idempotent; does not modify or drop any existing columns or data.
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS avatar_url TEXT;
