-- AlterTable
ALTER TABLE "storage_keys" ADD COLUMN     "external_bucket" TEXT,
ADD COLUMN     "external_etag" TEXT,
ADD COLUMN     "external_key" TEXT,
ADD COLUMN     "source_mode" TEXT NOT NULL DEFAULT 'managed';

-- CreateIndex
CREATE INDEX "storage_keys_source_mode_external_bucket_external_key_idx" ON "storage_keys"("source_mode", "external_bucket", "external_key");
