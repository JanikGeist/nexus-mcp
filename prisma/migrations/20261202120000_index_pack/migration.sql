-- The approval lookup for a retry matches user, client, tool and the sha256
-- of the arguments. (user_id, args_hash) finds it as precisely as the old
-- four-column index, whose key (up to ~2.9 KB with the 512-character
-- client_id) made every insert and every scan expensive.
-- connections_user_id_idx is a left prefix of the unique (user_id, client_id).
-- Each table is changed in one ALTER: secondary index changes run in place
-- without blocking reads or writes.
ALTER TABLE `approvals`
    ADD INDEX `approvals_user_id_args_hash_idx`(`user_id`, `args_hash`),
    DROP INDEX `approvals_user_id_client_id_tool_args_hash_idx`;

ALTER TABLE `connections` DROP INDEX `connections_user_id_idx`;
