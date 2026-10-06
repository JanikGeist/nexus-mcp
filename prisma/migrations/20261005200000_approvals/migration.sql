-- CreateTable
CREATE TABLE `approvals` (
    `id` CHAR(36) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `client_id` VARCHAR(512) NOT NULL,
    `tool` VARCHAR(100) NOT NULL,
    `args_hash` CHAR(64) NOT NULL,
    `args` JSON NOT NULL,
    `preview_path` VARCHAR(512) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expires_at` DATETIME(3) NOT NULL,
    `decided_at` DATETIME(3) NULL,
    `used_at` DATETIME(3) NULL,

    INDEX `approvals_user_id_status_idx`(`user_id`, `status`),
    INDEX `approvals_user_id_client_id_tool_args_hash_idx`(`user_id`, `client_id`, `tool`, `args_hash`),
    INDEX `approvals_status_expires_at_idx`(`status`, `expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

