-- CreateEnum
CREATE TYPE "ReviewRequestStatus" AS ENUM ('SENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "review_requests" (
    "id" TEXT NOT NULL,
    "projectRequestId" TEXT NOT NULL,
    "recipientEmail" TEXT NOT NULL,
    "recipientName" TEXT,
    "promotionId" TEXT,
    "status" "ReviewRequestStatus" NOT NULL DEFAULT 'SENDING',
    "error" TEXT,
    "reviewUrl" TEXT,
    "firstSentAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    "resendCount" INTEGER NOT NULL DEFAULT 0,
    "lastSentById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "review_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "review_requests_projectRequestId_key" ON "review_requests"("projectRequestId");

-- CreateIndex
CREATE INDEX "review_requests_status_idx" ON "review_requests"("status");

-- AddForeignKey
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_projectRequestId_fkey" FOREIGN KEY ("projectRequestId") REFERENCES "project_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
