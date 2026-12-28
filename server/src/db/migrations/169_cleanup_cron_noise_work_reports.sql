-- Remove historical auto-ingested cron execution noise rows emitted by the
-- server cron dispatcher (`cron_exec:` dedup key prefix). Non-cron reports
-- (`mcp`, `task_pair`, `webhook`, `digest`) and AI-submitted `cron_job` reports
-- without the `cron_exec:` prefix are preserved.
DELETE FROM work_reports
 WHERE source_kind = 'cron_job'
   AND dedup_key LIKE 'cron_exec:%';
