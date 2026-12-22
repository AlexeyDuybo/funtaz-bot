ALTER TABLE employees ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1));

-- Clearing presence when hiding someone is not an attendance event.
DROP TRIGGER record_attendance;
CREATE TRIGGER record_attendance AFTER UPDATE OF state ON employees
WHEN new.hidden=0 AND new.state IS NOT NULL
BEGIN
  INSERT INTO attendance_history(employee_id, name, action, workshop, at, delay)
  VALUES (new.id, new.name, new.action, json_extract(new.state, '$.workshop'), new.changed_at,
          json_extract(new.state, '$.delay'));
END;
