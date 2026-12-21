-- AlterEnum
ALTER TYPE "TransferStatus" ADD VALUE 'RESERVED';

-- AlterTable
ALTER TABLE "transfer" ADD COLUMN     "projectId" TEXT,
ADD COLUMN     "reservationExpiresAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "transfer_line" ADD COLUMN     "reserved_qty" DECIMAL(14,3);
