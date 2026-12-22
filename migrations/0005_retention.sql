ALTER TABLE processed_updates ADD COLUMN processed_at INTEGER NOT NULL DEFAULT 0;
UPDATE processed_updates SET processed_at=unixepoch();
CREATE INDEX processed_updates_age ON processed_updates(processed_at);

-- Include previously exported rows in the first successful cleanup.
UPDATE sheet_progress SET synced=-1;
