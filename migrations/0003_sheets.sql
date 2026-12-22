CREATE TABLE sheet_progress (
  id INTEGER PRIMARY KEY CHECK(id=1),
  version INTEGER NOT NULL DEFAULT 1,
  synced INTEGER NOT NULL DEFAULT 0,
  day TEXT,
  history_id INTEGER NOT NULL DEFAULT 0,
  audit_id INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  expires INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sheet_progress(id) VALUES(1);

CREATE TRIGGER employee_added AFTER INSERT ON employees
BEGIN
  UPDATE sheet_progress SET version=version+1;
END;
CREATE TRIGGER employee_removed AFTER DELETE ON employees
BEGIN
  UPDATE sheet_progress SET version=version+1;
END;
CREATE TRIGGER employee_changed AFTER UPDATE OF state,name ON employees
BEGIN
  UPDATE sheet_progress SET version=version+1;
END;
CREATE TRIGGER admin_action AFTER INSERT ON audit
BEGIN
  UPDATE sheet_progress SET version=version+1;
END;
