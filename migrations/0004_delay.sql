ALTER TABLE attendance_history ADD COLUMN delay TEXT CHECK (delay IN ('10','15','30+'));

DROP TRIGGER record_attendance;
CREATE TRIGGER record_attendance AFTER UPDATE OF state ON employees
BEGIN
  INSERT INTO attendance_history(employee_id, name, action, workshop, at, delay)
  VALUES (new.id, new.name, new.action, json_extract(new.state, '$.workshop'), new.changed_at,
          json_extract(new.state, '$.delay'));
END;
