-- AlterTable
ALTER TABLE `approvals` ADD COLUMN `gate_consumed_at` DATETIME(3) NULL,
    ADD COLUMN `request_hash` CHAR(64) NULL;

-- CreateIndex
CREATE INDEX `approvals_user_id_request_hash_idx` ON `approvals`(`user_id`, `request_hash`);

