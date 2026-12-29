-- Remove historical auto-ingested task-pair plumbing rows emitted by
-- global-task-summaries (`task_pair:` literal prefix). Using `starts_with`
-- avoids SQL LIKE wildcard matching (`_`). All AI-submitted (`mcp`),
-- work-plan, cron business, webhook, and digest work reports are preserved.
DELETE FROM work_reports
 WHERE source_kind = 'task_pair'
   AND dedup_key IS NOT NULL
   AND starts_with(dedup_key, 'task_pair:');
