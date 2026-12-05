/*
  Warnings:

  - You are about to drop the `ItemVariant` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Location` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Site` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `StaffRole` table. If the table is not empty, all the data it contains will be lost.

*/
-- CreateEnum
CREATE TYPE "SiteKind" AS ENUM ('YARD', 'SHOWROOM', 'TRANSIT');

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('ADMINISTRATOR', 'YARD_SUPERVISOR', 'PURCHASE', 'SHOWROOM_MANAGER', 'SHOWROOM_STAFF', 'VIEWER');

-- DropForeignKey
ALTER TABLE "ItemVariant" DROP CONSTRAINT "ItemVariant_companyId_fkey";

-- DropForeignKey
ALTER TABLE "Location" DROP CONSTRAINT "Location_companyId_fkey";

-- DropForeignKey
ALTER TABLE "Location" DROP CONSTRAINT "Location_siteId_companyId_fkey";

-- DropForeignKey
ALTER TABLE "Site" DROP CONSTRAINT "Site_companyId_fkey";

-- DropForeignKey
ALTER TABLE "StaffRole" DROP CONSTRAINT "StaffRole_companyId_fkey";

-- DropTable
DROP TABLE "ItemVariant";

-- DropTable
DROP TABLE "Location";

-- DropTable
DROP TABLE "Site";

-- DropTable
DROP TABLE "StaffRole";

-- CreateTable
CREATE TABLE "site" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "SiteKind" NOT NULL,
    "has_weighbridge" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "site_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "location" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "location_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_user" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "app_user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_site" (
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,

    CONSTRAINT "user_site_pkey" PRIMARY KEY ("user_id","site_id")
);

-- CreateTable
CREATE TABLE "category" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brand" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "brand_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "unit" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "unit_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "item" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category_id" TEXT NOT NULL,
    "brand_id" TEXT NOT NULL,
    "size_grade" TEXT,
    "hsn" TEXT,
    "base_unit" TEXT NOT NULL,
    "length_mm" INTEGER,
    "kg_per_m" DECIMAL(18,6),
    "min_offcut_mm" INTEGER,
    "tracks_pieces" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "item_source_key" (
    "company_id" TEXT NOT NULL,
    "source_key" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,

    CONSTRAINT "item_source_key_pkey" PRIMARY KEY ("company_id","source_key")
);

-- CreateTable
CREATE TABLE "item_unit" (
    "company_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "unit_code" TEXT NOT NULL,
    "base_per_unit" DECIMAL(18,6),
    "pieces_per_unit" INTEGER,

    CONSTRAINT "item_unit_pkey" PRIMARY KEY ("item_id","unit_code")
);

-- CreateIndex
CREATE UNIQUE INDEX "site_id_company_id_key" ON "site"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "site_company_id_code_key" ON "site"("company_id", "code");

-- CreateIndex
CREATE INDEX "location_company_id_idx" ON "location"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "location_id_company_id_key" ON "location"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "location_site_id_code_key" ON "location"("site_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "app_user_login_key" ON "app_user"("login");

-- CreateIndex
CREATE INDEX "app_user_company_id_idx" ON "app_user"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "app_user_id_company_id_key" ON "app_user"("id", "company_id");

-- CreateIndex
CREATE INDEX "user_site_site_id_idx" ON "user_site"("site_id");

-- CreateIndex
CREATE INDEX "user_site_company_id_idx" ON "user_site"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "category_id_company_id_key" ON "category"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "category_company_id_name_key" ON "category"("company_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "brand_id_company_id_key" ON "brand"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "brand_company_id_name_key" ON "brand"("company_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_id_company_id_key" ON "supplier"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_company_id_name_key" ON "supplier"("company_id", "name");

-- CreateIndex
CREATE INDEX "item_category_id_idx" ON "item"("category_id");

-- CreateIndex
CREATE INDEX "item_brand_id_idx" ON "item"("brand_id");

-- CreateIndex
CREATE UNIQUE INDEX "item_id_company_id_key" ON "item"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "item_company_id_code_key" ON "item"("company_id", "code");

-- CreateIndex
CREATE INDEX "item_source_key_item_id_idx" ON "item_source_key"("item_id");

-- CreateIndex
CREATE INDEX "item_unit_company_id_idx" ON "item_unit"("company_id");

-- CreateIndex
CREATE INDEX "item_unit_unit_code_idx" ON "item_unit"("unit_code");

-- AddForeignKey
ALTER TABLE "site" ADD CONSTRAINT "site_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "location" ADD CONSTRAINT "location_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "location" ADD CONSTRAINT "location_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_site" ADD CONSTRAINT "user_site_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_site" ADD CONSTRAINT "user_site_user_id_company_id_fkey" FOREIGN KEY ("user_id", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_site" ADD CONSTRAINT "user_site_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "category" ADD CONSTRAINT "category_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brand" ADD CONSTRAINT "brand_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier" ADD CONSTRAINT "supplier_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item" ADD CONSTRAINT "item_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item" ADD CONSTRAINT "item_category_id_company_id_fkey" FOREIGN KEY ("category_id", "company_id") REFERENCES "category"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item" ADD CONSTRAINT "item_brand_id_company_id_fkey" FOREIGN KEY ("brand_id", "company_id") REFERENCES "brand"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item" ADD CONSTRAINT "item_base_unit_fkey" FOREIGN KEY ("base_unit") REFERENCES "unit"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_source_key" ADD CONSTRAINT "item_source_key_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_source_key" ADD CONSTRAINT "item_source_key_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_unit" ADD CONSTRAINT "item_unit_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_unit" ADD CONSTRAINT "item_unit_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_unit" ADD CONSTRAINT "item_unit_unit_code_fkey" FOREIGN KEY ("unit_code") REFERENCES "unit"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

--
-- Conversion rules for item_unit
ALTER TABLE "item_unit"
  ADD CONSTRAINT item_unit_one_factor
    CHECK ((base_per_unit IS NOT NULL) <> (pieces_per_unit IS NOT NULL)),
  ADD CONSTRAINT item_unit_positive
    CHECK (COALESCE(base_per_unit, 1) > 0 AND COALESCE(pieces_per_unit, 1) > 0);

-- Bar and pipe measurements on item
ALTER TABLE "item"
  ADD CONSTRAINT item_length_positive CHECK (length_mm IS NULL OR length_mm > 0),
  ADD CONSTRAINT item_kg_per_m_positive CHECK (kg_per_m IS NULL OR kg_per_m > 0),
  ADD CONSTRAINT item_min_offcut_ok CHECK (min_offcut_mm IS NULL OR min_offcut_mm >= 0);
    