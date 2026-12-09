-- Run only after 002_weekly_report.sql and switching the service to weekly reports.
-- Export and verify a restorable backup before applying to an existing installation.
-- Retires only the obsolete daily table; employee, weekly and audit records remain intact.
DROP TABLE IF EXISTS jinchan_daily_report;
