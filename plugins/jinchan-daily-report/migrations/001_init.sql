CREATE TABLE IF NOT EXISTS jinchan_report_member (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 app_id VARCHAR(64) CHARACTER SET ascii NOT NULL,
 open_id VARCHAR(64) CHARACTER SET ascii NOT NULL,
 display_name VARCHAR(100) NOT NULL,
 role VARCHAR(16) NOT NULL,
 active TINYINT NOT NULL DEFAULT 1,
 UNIQUE KEY member_identity (app_id, open_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS jinchan_daily_report (
 id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
 employee_id BIGINT UNSIGNED NOT NULL,
 report_date DATE NOT NULL,
 revision INT UNSIGNED NOT NULL,
 raw_text MEDIUMTEXT NOT NULL,
 -- New reports use validated JSON text; historical plain text remains readable.
 body TEXT NOT NULL,
 source_message_id VARCHAR(160) CHARACTER SET ascii NOT NULL,
 confirmation_message_id VARCHAR(160) CHARACTER SET ascii NOT NULL,
 model_route VARCHAR(160) NOT NULL,
 confirmed_at DATETIME(3) NOT NULL,
 UNIQUE KEY employee_revision (employee_id, report_date, revision),
 UNIQUE KEY confirmed_event (confirmation_message_id),
 CONSTRAINT jinchan_daily_report_member FOREIGN KEY (employee_id) REFERENCES jinchan_report_member(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS jinchan_report_audit (
 event_id VARCHAR(160) CHARACTER SET ascii NOT NULL PRIMARY KEY,
 actor_id BIGINT UNSIGNED NOT NULL,
 action VARCHAR(32) NOT NULL,
 target_ids VARCHAR(1000) NOT NULL,
 range_start DATE NULL,
 range_end DATE NULL,
 result_count INT NOT NULL,
 created_at DATETIME(3) NOT NULL,
 CONSTRAINT jinchan_report_audit_member FOREIGN KEY (actor_id) REFERENCES jinchan_report_member(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
