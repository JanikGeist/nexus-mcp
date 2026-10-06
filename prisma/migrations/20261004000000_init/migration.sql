-- CreateTable
CREATE TABLE `processed_messages` (
    `message_id` CHAR(36) NOT NULL,
    `consumer` VARCHAR(255) NOT NULL,
    `processed_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `processed_messages_processed_at_idx`(`processed_at`),
    PRIMARY KEY (`message_id`, `consumer`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `connections` (
    `id` CHAR(36) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `client_id` VARCHAR(512) NOT NULL,
    `client_name` VARCHAR(255) NULL,
    `redirect_host` VARCHAR(255) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'active',
    `first_seen` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `last_seen` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `connections_user_id_idx`(`user_id`),
    UNIQUE INDEX `connections_user_id_client_id_key`(`user_id`, `client_id`(191)),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

