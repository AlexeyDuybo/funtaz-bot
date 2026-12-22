CREATE TABLE employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  action TEXT,
  changed_at INTEGER
);

CREATE TABLE attendance_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  action TEXT NOT NULL,
  workshop INTEGER,
  at INTEGER NOT NULL
);

CREATE TRIGGER record_attendance AFTER UPDATE OF state ON employees
BEGIN
  INSERT INTO attendance_history(employee_id, name, action, workshop, at)
  VALUES (new.id, new.name, new.action, json_extract(new.state, '$.workshop'), new.changed_at);
END;

CREATE TABLE processed_updates (id INTEGER PRIMARY KEY, attempt TEXT NOT NULL);
