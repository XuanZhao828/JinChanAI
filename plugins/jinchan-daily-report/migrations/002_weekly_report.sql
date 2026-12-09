-- Additive migration: preserve existing employee identities, audit and historical daily rows.
CREATE TABLE IF NOT EXISTS jinchan_weekly_report (
 id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
 employee_id BIGINT UNSIGNED NOT NULL,
 week_start DATE NOT NULL,
 week_end DATE NOT NULL,
 revision INT UNSIGNED NOT NULL,
 raw_text MEDIUMTEXT NOT NULL,
 -- Validated JSON: this_week_work and next_week_work. No daily aggregation.
 body TEXT NOT NULL,
 source_message_id VARCHAR(160) CHARACTER SET ascii NOT NULL,
 confirmation_message_id VARCHAR(160) CHARACTER SET ascii NOT NULL,
 model_route VARCHAR(160) NOT NULL,
 confirmed_at DATETIME(3) NOT NULL,
 UNIQUE KEY employee_revision (employee_id, week_start, revision),
 UNIQUE KEY confirmed_event (confirmation_message_id),
 CONSTRAINT jinchan_weekly_report_member FOREIGN KEY (employee_id) REFERENCES jinchan_report_member(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
