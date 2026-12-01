-- Re-enable remote execution / remote control by default on newly enrolled
-- controlled nodes without altering existing rows where exec_enabled may reflect
-- an intentional owner toggle-off. Shared-user exec_granted stays opt-in (false).
ALTER TABLE servers ALTER COLUMN exec_enabled SET DEFAULT true;
