-- Tool names change from `<source>.<name>` to `<source>_<name>` (TKT-174), so
-- the stored names follow: the activity log and the approvals show them.
-- Only the first dot of a name is the source separator and a tool name has no
-- other dot. Pseudo tools such as `_bulk_write` have no dot and stay as they are.
-- Safe to run twice (a renamed row has no dot any more).
--
-- Rollback (only together with the previous nexus-mcp image): the first
-- underscore of a `<source>_<name>` becomes a dot again, rows starting with
-- an underscore (pseudo tools) excluded:
--   UPDATE `activity_logs` SET `tool` = CONCAT(SUBSTRING_INDEX(`tool`, '_', 1), '.', SUBSTRING(`tool`, LOCATE('_', `tool`) + 1))
--     WHERE `tool` NOT LIKE '\_%' AND `tool` LIKE '%\_%';
--   UPDATE `approvals` SET `tool` = CONCAT(SUBSTRING_INDEX(`tool`, '_', 1), '.', SUBSTRING(`tool`, LOCATE('_', `tool`) + 1))
--     WHERE `tool` NOT LIKE '\_%' AND `tool` LIKE '%\_%';
UPDATE `activity_logs` SET `tool` = REPLACE(`tool`, '.', '_') WHERE `tool` LIKE '%.%';
UPDATE `approvals` SET `tool` = REPLACE(`tool`, '.', '_') WHERE `tool` LIKE '%.%';
