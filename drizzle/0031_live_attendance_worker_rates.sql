-- Run once before deploying worker amount editing in the live attendance report.
-- These amounts belong to this report only; payroll and weekly rates are unchanged.
CREATE TABLE IF NOT EXISTS live_attendance_worker_rates (
  worker_id INT NOT NULL,
  work_date DATE NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (worker_id, work_date),
  KEY idx_live_worker_rates_date (work_date, worker_id),
  CONSTRAINT live_attendance_rate_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT live_attendance_rate_user_fk FOREIGN KEY (updated_by) REFERENCES users (id)
    ON DELETE SET NULL ON UPDATE CASCADE
);
