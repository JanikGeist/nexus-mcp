-- AlterTable
ALTER TABLE `approvals` ADD COLUMN `approve_token_hash` CHAR(64) NULL,
    ADD COLUMN `deny_token_hash` CHAR(64) NULL,
    ADD COLUMN `decided_via` VARCHAR(16) NULL;
