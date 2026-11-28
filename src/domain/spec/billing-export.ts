import { z } from 'zod';

export const billingExportSchema = z.object({
  /** A native standard or detailed Cloud Billing export table. Wildcards and views cannot be selected. */
  table: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z0-9_]{1,128}\.gcp_billing_export_(?:resource_)?v1_[A-Fa-f0-9]{6}_[A-Fa-f0-9]{6}_[A-Fa-f0-9]{6}$/),
  /** Hard on-demand scan cap per approved query, in bytes. BigQuery checks the cap before billing. */
  maximumBytesBilled: z.number().int().min(10 * 1024 ** 2).max(1024 ** 4),
}).strict();
export type BillingExport = z.infer<typeof billingExportSchema>;
