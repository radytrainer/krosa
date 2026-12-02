-- Telegram group notices (docs/plan-group-chat-notifications.md). Additive only: three new tables
-- and their enums; no existing table changes.
--
-- The application role gets these tables through the default privileges set by
-- 20261118120000_app_role (this migration runs as the same owner), so no grants here.
--
-- generation_chats is configuration: unlinking deletes the row (audited). chat_link_codes and
-- chat_notifications are kept as history. Link codes are stored only as SHA-256 hashes.

-- CreateEnum
CREATE TYPE "ChatLinkStatus" AS ENUM ('LINKED', 'BROKEN');

-- CreateEnum
CREATE TYPE "ChatNotificationKind" AS ENUM ('TERM_RELEASED', 'TERM_UPDATED', 'TEST');

-- CreateEnum
CREATE TYPE "ChatNotificationStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED');

-- CreateTable
CREATE TABLE "generation_chats" (
    "id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "status" "ChatLinkStatus" NOT NULL DEFAULT 'LINKED',
    "broken_reason" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMPTZ(3),
    "linked_at" TIMESTAMPTZ(3) NOT NULL,
    "linked_by_code_id" UUID,
    "last_sent_at" TIMESTAMPTZ(3),
    "last_error_code" TEXT,
    "last_error_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "generation_chats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_link_codes" (
    "id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_link_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_notifications" (
    "id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "term_id" UUID,
    "kind" "ChatNotificationKind" NOT NULL,
    "status" "ChatNotificationStatus" NOT NULL DEFAULT 'PENDING',
    "dedupe_key" TEXT NOT NULL,
    "requested_by_id" UUID,
    "chat_id" TEXT,
    "text" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "external_message_id" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "chat_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "generation_chats_generation_id_key" ON "generation_chats"("generation_id");

-- CreateIndex
CREATE UNIQUE INDEX "generation_chats_chat_id_key" ON "generation_chats"("chat_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_link_codes_code_hash_key" ON "chat_link_codes"("code_hash");

-- CreateIndex
CREATE INDEX "chat_link_codes_generation_id_created_at_idx" ON "chat_link_codes"("generation_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "chat_notifications_dedupe_key_key" ON "chat_notifications"("dedupe_key");

-- CreateIndex
CREATE INDEX "chat_notifications_generation_id_created_at_idx" ON "chat_notifications"("generation_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "chat_notifications_term_id_created_at_idx" ON "chat_notifications"("term_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "chat_notifications_status_created_at_idx" ON "chat_notifications"("status", "created_at");

-- AddForeignKey
ALTER TABLE "generation_chats" ADD CONSTRAINT "generation_chats_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_link_codes" ADD CONSTRAINT "chat_link_codes_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_notifications" ADD CONSTRAINT "chat_notifications_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_notifications" ADD CONSTRAINT "chat_notifications_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints Prisma cannot express.
ALTER TABLE "chat_link_codes"
  ADD CONSTRAINT "chat_link_codes_code_hash_check" CHECK ("code_hash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "chat_link_codes_expires_check" CHECK ("expires_at" > "created_at");

ALTER TABLE "generation_chats"
  ADD CONSTRAINT "generation_chats_chat_id_check" CHECK ("chat_id" ~ '^-?[0-9]{1,20}$'),
  ADD CONSTRAINT "generation_chats_broken_reason_check"
    CHECK ("status" = 'BROKEN' OR "broken_reason" IS NULL);

-- Release and update notices always name a term; test messages never do.
ALTER TABLE "chat_notifications"
  ADD CONSTRAINT "chat_notifications_term_check"
    CHECK (("kind" = 'TEST') = ("term_id" IS NULL)),
  ADD CONSTRAINT "chat_notifications_attempts_check" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "chat_notifications_sent_check"
    CHECK ("status" <> 'SENT' OR "sent_at" IS NOT NULL);
