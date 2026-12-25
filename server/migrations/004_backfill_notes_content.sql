-- Backfill notes.content from legacy notes.body for rows missed by 003_notes_content.sql,
-- which mistakenly used `WHERE content IS NOT NULL` after adding the nullable column.
UPDATE notes SET content = body WHERE content IS NULL;
