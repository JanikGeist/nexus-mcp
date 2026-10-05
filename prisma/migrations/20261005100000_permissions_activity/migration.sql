-- AlterTable
ALTER TABLE `connections` ADD COLUMN `last_scopes` VARCHAR(1000) NULL;

-- CreateTable
CREATE TABLE `scope_overrides` (
    `id` CHAR(36) NOT NULL,
    `connection_id` CHAR(36) NOT NULL,
    `scope` VARCHAR(64) NOT NULL,
    `disabled_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `scope_overrides_connection_id_scope_key`(`connection_id`, `scope`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `activity_logs` (
    `id` CHAR(36) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `client_id` VARCHAR(512) NOT NULL,
    `tool` VARCHAR(100) NOT NULL,
    `outcome` VARCHAR(32) NOT NULL,
    `status` INTEGER NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `activity_logs_user_id_created_at_idx`(`user_id`, `created_at`),
    INDEX `activity_logs_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `scope_overrides` ADD CONSTRAINT `scope_overrides_connection_id_fkey` FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

