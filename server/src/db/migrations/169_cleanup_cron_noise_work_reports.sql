-- Remove historical auto-ingested cron execution noise rows emitted by the
-- server cron dispatcher (`cron_exec:` literal prefix). Using `starts_with`
-- avoids SQL `LIKE` wildcard matching (`_`) that would delete `cron-exec:` or
-- `cronXexec:` rows. Non-cron reports and AI-submitted `cron_job` reports
-- without the literal `cron_exec:` prefix are preserved.
DELETE FROM work_reports
 WHERE source_kind = 'cron_job'
   AND dedup_key IS NOT NULL
   AND starts_with(dedup_key, 'cron_exec:');
