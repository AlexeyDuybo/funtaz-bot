ALTER TABLE employees ADD COLUMN name_key TEXT;
-- Existing rows are backfilled by the deployment script using Unicode case folding.
CREATE UNIQUE INDEX employee_names ON employees(name_key);
ALTER TABLE employees ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN late INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN arrive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN leave INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN reminder INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN reminded_on TEXT;
ALTER TABLE employees ADD COLUMN dialog TEXT;

CREATE TABLE invitations (
  hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  author INTEGER NOT NULL
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  details TEXT NOT NULL
);
