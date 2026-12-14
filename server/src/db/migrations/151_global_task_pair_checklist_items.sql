ALTER TABLE global_task_pair_summaries
  ADD COLUMN IF NOT EXISTS checklist_items_json TEXT;
