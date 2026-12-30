import { createHash } from 'node:crypto';
import { z } from 'zod';

export const archiveName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,110}\.dump$/);
const reviewSchema = z.object({
  operation: z.literal('postgresArchiveImport'), projectId: z.string().min(1), environmentId: z.string().min(1),
  environmentName: z.string().min(1), cloudProject: z.string().min(1), region: z.string().min(1),
  instance: z.string().min(1), createdAt: z.iso.datetime(), database: z.literal('app'), oid: z.string().regex(/^\d+$/),
  version: z.number().int().positive(), fileName: archiveName, bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type DatabaseImportReview = z.infer<typeof reviewSchema>;

export function databaseImportAction(input: DatabaseImportReview) {
  return buildAction(reviewSchema.parse(input));
}

function buildAction(metadata: DatabaseImportReview) {
  const id = 'database-import:' + createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
  const { fileName, cloudProject, instance, database, region, sha256, bytes, environmentName } = metadata;
  const reason = `Import ${fileName} (${bytes} bytes, SHA-256 ${sha256}) into the empty ${database} database on ${instance} in ${cloudProject}, ${region} (${environmentName}). Only approve a trusted backup. It can run SQL with the app’s permissions.`;
  return { id, type: 'update' as const, verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'database' as const, provider: 'cloudsql', name: database }, reason, metadata };
}

export const reviewedDatabaseImport = z.object({
  id: z.string(), type: z.literal('update'), verified: z.literal(true), requiresConfirm: z.literal(true), dataBearing: z.literal(true),
  resource: z.object({ kind: z.literal('database'), provider: z.literal('cloudsql'), name: z.literal('app') }).strict(),
  reason: z.string(), metadata: reviewSchema,
}).strict().refine(action => {
  const expected = buildAction(action.metadata);
  return action.id === expected.id && action.reason === expected.reason;
});
