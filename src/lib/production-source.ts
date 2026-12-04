import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

export const productionSourceSchema = z.object({
  repository: z.string().min(1),
  environment: z.string().min(1),
  branch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
}).strict();

export type ProductionSource = z.infer<typeof productionSourceSchema>;
/** A plan created inside a checked production command records exactly what the caller reviewed. */
export const productionSource = new AsyncLocalStorage<ProductionSource | null>();
