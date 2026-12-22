-- Bits 0..6: Monday..Sunday. Preserve daily reminders for existing subscribers.
ALTER TABLE employees ADD COLUMN reminder_days INTEGER NOT NULL DEFAULT 127
  CHECK (reminder_days BETWEEN 0 AND 127);
