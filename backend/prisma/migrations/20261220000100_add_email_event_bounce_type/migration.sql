-- AlterTable: store provider bounce type (Permanent vs Transient) on EmailEvent (#777)
ALTER TABLE "EmailEvent" ADD COLUMN "bounceType" TEXT;

