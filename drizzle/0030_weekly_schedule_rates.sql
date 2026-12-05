-- Create both tables before deploying. Weekly Save fills the rate history automatically.
-- Payroll group coverage is recorded by the application.
CREATE TABLE IF NOT EXISTS group_schedule_rate_history (
  group_id INT NOT NULL,
  day_of_week INT NOT NULL,
  effective_date DATE NOT NULL,
  daily_rate DECIMAL(10,2) NULL,
  is_active TINYINT NOT NULL,
  PRIMARY KEY (group_id, day_of_week, effective_date),
  CONSTRAINT schedule_rate_group_fk FOREIGN KEY (group_id) REFERENCES `groups` (id)
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS payroll_batch_groups (
  batch_id INT NOT NULL,
  group_id INT NOT NULL,
  PRIMARY KEY (batch_id, group_id),
  KEY idx_payroll_batch_groups_group (group_id, batch_id),
  CONSTRAINT schedule_lock_batch_fk FOREIGN KEY (batch_id) REFERENCES payroll_batches (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT schedule_lock_group_fk FOREIGN KEY (group_id) REFERENCES `groups` (id)
    ON DELETE RESTRICT ON UPDATE CASCADE
);
