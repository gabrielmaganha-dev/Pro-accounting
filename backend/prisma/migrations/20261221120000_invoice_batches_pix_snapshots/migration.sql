-- =============================================================================
-- Faturas em lote, Pix estático, competência e cópia dos dados da emissão
-- =============================================================================
-- Só ACRESCENTA: nenhuma coluna existente muda de tipo, nenhuma linha é
-- apagada. As faturas já emitidas continuam com o mesmo número, valor, datas e
-- situação. O que elas ganham:
--
--   • `competence` e `contract_competence_key` ficam NULL — não há como saber
--     com segurança a competência de uma fatura antiga, e inventar uma poderia
--     colidir no índice único e bloquear a migração em produção;
--   • `client_snapshot` é preenchido com o cadastro ATUAL do cliente, marcado
--     com "backfilled": true. É o melhor dado disponível: daqui em diante
--     mudanças no cadastro já não alteram essas faturas.
-- =============================================================================

-- CreateEnum
CREATE TYPE "InvoiceBatchItemStatus" AS ENUM ('PENDING', 'CREATED', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "PixKeyType" AS ENUM ('CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP');

-- AlterEnum
ALTER TYPE "AuditEntity" ADD VALUE 'INVOICE_BATCH';

-- -----------------------------------------------------------------------------
-- Faturas
-- -----------------------------------------------------------------------------

-- `client_snapshot` entra anulável, é preenchido e só então vira NOT NULL:
-- um ADD COLUMN ... NOT NULL direto falharia em qualquer banco com faturas.
ALTER TABLE "invoices" ADD COLUMN     "batch_id" TEXT,
ADD COLUMN     "client_snapshot" JSONB,
ADD COLUMN     "competence" VARCHAR(7),
ADD COLUMN     "contract_competence_key" VARCHAR(80),
ADD COLUMN     "contract_snapshot" JSONB;

UPDATE "invoices" AS i
SET "client_snapshot" = jsonb_build_object(
      'name',         c."name",
      'companyName',  c."company_name",
      'cpfCnpj',      c."cpf_cnpj",
      'email',        c."email",
      'street',       c."street",
      'number',       c."number",
      'complement',   c."complement",
      'neighborhood', c."neighborhood",
      'city',         c."city",
      'state',        c."state",
      'zipCode',      c."zip_code",
      'capturedAt',   to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'backfilled',   true
    )
FROM "clients" AS c
WHERE c."id" = i."client_id";

UPDATE "invoices" AS i
SET "contract_snapshot" = jsonb_build_object(
      'number',      ct."number",
      'serviceType', ct."service_type",
      'capturedAt',  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'backfilled',  true
    )
FROM "contracts" AS ct
WHERE ct."id" = i."contract_id";

-- Toda fatura tem cliente (FK NOT NULL com Restrict), então nenhuma linha fica
-- sem cópia. Se ficasse, o comando abaixo falharia e a migração inteira
-- pararia aqui — melhor do que seguir com uma fatura sem destinatário.
ALTER TABLE "invoices" ALTER COLUMN "client_snapshot" SET NOT NULL;

-- Competência no formato `YYYY-MM`, mês de 01 a 12.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_competence_format"
  CHECK ("competence" IS NULL OR "competence" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

-- A chave de unicidade só existe para fatura ativa, com contrato e competência,
-- e é sempre exatamente `<contrato>:<competência>`. Uma chave montada errada
-- por um bug futuro deixaria passar justamente a duplicidade que ela barra.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_contract_competence_key_consistent"
  CHECK (
    "contract_competence_key" IS NULL
    OR (
      "status" <> 'CANCELLED'
      AND "contract_id" IS NOT NULL
      AND "competence" IS NOT NULL
      AND "contract_competence_key" = "contract_id" || ':' || "competence"
    )
  );

-- -----------------------------------------------------------------------------
-- Configurações: Pix e permissões
-- -----------------------------------------------------------------------------

ALTER TABLE "settings" ADD COLUMN     "employees_can_issue_invoices" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "employees_can_register_payments" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pix_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pix_key" VARCHAR(77),
ADD COLUMN     "pix_key_type" "PixKeyType",
ADD COLUMN     "pix_merchant_city" VARCHAR(15),
ADD COLUMN     "pix_merchant_name" VARCHAR(25);

-- Pix ligado exige todos os dados do recebedor: um QR Code sem chave ou sem
-- beneficiário não é pagável, e sairia impresso em todas as faturas.
ALTER TABLE "settings" ADD CONSTRAINT "settings_pix_complete"
  CHECK (
    NOT "pix_enabled"
    OR (
      "pix_key_type" IS NOT NULL
      AND "pix_key" IS NOT NULL
      AND "pix_merchant_name" IS NOT NULL
      AND "pix_merchant_city" IS NOT NULL
    )
  );

-- -----------------------------------------------------------------------------
-- Lotes de faturas
-- -----------------------------------------------------------------------------

-- CreateTable
CREATE TABLE "invoice_batches" (
    "id" TEXT NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "idempotency_key" VARCHAR(64) NOT NULL,
    "competence" VARCHAR(7) NOT NULL,
    "description" VARCHAR(255),
    "issue_date" DATE NOT NULL,
    "total_items" INTEGER NOT NULL,
    "total_amount" DECIMAL(14,2) NOT NULL,
    "created_by_id" TEXT,
    "created_by_name" VARCHAR(120) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoice_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_batch_items" (
    "id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "client_id" TEXT,
    "contract_id" TEXT,
    "client_name" VARCHAR(180) NOT NULL,
    "contract_number" VARCHAR(30) NOT NULL,
    "description" VARCHAR(255) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "due_date" DATE NOT NULL,
    "status" "InvoiceBatchItemStatus" NOT NULL DEFAULT 'PENDING',
    "invoice_id" TEXT,
    "message" VARCHAR(500),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoice_batch_items_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "invoice_batches" ADD CONSTRAINT "invoice_batches_competence_format"
  CHECK ("competence" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

ALTER TABLE "invoice_batches" ADD CONSTRAINT "invoice_batches_totals_non_negative"
  CHECK ("total_items" >= 0 AND "total_amount" >= 0);

ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_amount_positive"
  CHECK ("amount" > 0);

-- Item gerado ou ignorado sempre aponta para a fatura que o explica.
-- (A FK é SetNull, então a exclusão definitiva daquela fatura zera o vínculo;
-- por isso a regra é só no sentido "pendente não tem fatura".)
ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_pending_without_invoice"
  CHECK ("status" <> 'PENDING' OR "invoice_id" IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "invoice_batches_number_key" ON "invoice_batches"("number");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_batches_idempotency_key_key" ON "invoice_batches"("idempotency_key");

-- CreateIndex
CREATE INDEX "invoice_batches_created_at_idx" ON "invoice_batches"("created_at" DESC);

-- CreateIndex
CREATE INDEX "invoice_batches_competence_idx" ON "invoice_batches"("competence");

-- CreateIndex
CREATE INDEX "invoice_batches_created_by_id_idx" ON "invoice_batches"("created_by_id");

-- CreateIndex
CREATE INDEX "invoice_batch_items_batch_id_status_position_idx" ON "invoice_batch_items"("batch_id", "status", "position");

-- CreateIndex
CREATE INDEX "invoice_batch_items_client_id_idx" ON "invoice_batch_items"("client_id");

-- CreateIndex
CREATE INDEX "invoice_batch_items_contract_id_idx" ON "invoice_batch_items"("contract_id");

-- CreateIndex
CREATE INDEX "invoice_batch_items_invoice_id_idx" ON "invoice_batch_items"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_batch_items_batch_id_contract_id_key" ON "invoice_batch_items"("batch_id", "contract_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_contract_competence_key_key" ON "invoices"("contract_competence_key");

-- CreateIndex
CREATE INDEX "invoices_batch_id_idx" ON "invoices"("batch_id");

-- CreateIndex
CREATE INDEX "invoices_competence_idx" ON "invoices"("competence");

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "invoice_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_batches" ADD CONSTRAINT "invoice_batches_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "invoice_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "contracts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_batch_items" ADD CONSTRAINT "invoice_batch_items_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- -----------------------------------------------------------------------------
-- Segurança por linha (mesma regra de 20261014120000): RLS ligado e nenhuma
-- política fecha as tabelas novas para a API pública do Supabase. A aplicação
-- conecta como dona das tabelas e não é afetada.
-- -----------------------------------------------------------------------------
ALTER TABLE "invoice_batches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoice_batch_items" ENABLE ROW LEVEL SECURITY;
