-- Promotions deleted from the dashboard. Published ones stay for their history.
ALTER TABLE "promotions" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE INDEX "promotions_deletedAt_idx" ON "promotions"("deletedAt");
