import { sql } from "drizzle-orm";
import { payments } from "../db/schema/money.js";

/**
 * Payments that belong to a VOID invoice are cancelled money: they must not count toward
 * income, receivables, or a client's lifetime paid. Payments with no milestone (legacy rows
 * from before milestones were required) still count so history is not rewritten.
 */
export const paymentNotOnVoidInvoice = sql`NOT EXISTS (
  SELECT 1 FROM invoice_milestones im
  INNER JOIN invoices inv ON inv.id = im.invoice_id
  WHERE im.id = ${payments.milestoneId} AND inv.status = 'VOID'
)`;
