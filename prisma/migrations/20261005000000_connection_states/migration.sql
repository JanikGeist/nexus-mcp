-- AlterTable
ALTER TABLE `connections` ADD COLUMN `activated_at` DATETIME(3) NULL,
    ADD COLUMN `blocked_at` DATETIME(3) NULL,
    MODIFY `status` VARCHAR(16) NOT NULL DEFAULT 'PENDING';

-- Connections recorded before confirmation existed were never confirmed by
-- their user: they start over as PENDING.
UPDATE `connections` SET `status` = 'PENDING';

-- CreateTable
CREATE TABLE `user_states` (
    `user_id` VARCHAR(64) NOT NULL,
    `blocked_since` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `risk_acknowledgments` (
    `id` CHAR(36) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `version` INTEGER NOT NULL,
    `accepted_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `risk_acknowledgments_user_id_version_key`(`user_id`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `outbox_messages` (
    `id` CHAR(36) NOT NULL,
    `exchange` VARCHAR(64) NOT NULL,
    `routing_key` VARCHAR(255) NOT NULL,
    `payload` JSON NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `last_error` VARCHAR(1000) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `sent_at` DATETIME(3) NULL,

    INDEX `outbox_messages_sent_at_created_at_idx`(`sent_at`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

