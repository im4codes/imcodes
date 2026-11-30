ALTER TABLE global_task_pair_summaries
  ADD COLUMN IF NOT EXISTS scheduling_json TEXT;
