ALTER TABLE global_task_pair_summaries
  ADD COLUMN IF NOT EXISTS checklist_items_json TEXT;

ALTER TABLE global_task_pair_summaries
  ADD COLUMN IF NOT EXISTS rework_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE global_task_pair_summaries
  ADD COLUMN IF NOT EXISTS audit_history_json TEXT;
