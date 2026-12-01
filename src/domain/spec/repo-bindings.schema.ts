import { z } from 'zod';

/** Shared repository binding envelope; values require boundary-specific projection. */
export const repoBindingsFileSchema = z.object({
  version: z.literal(1),
  /**
   * The Hypervibe version that last wrote the file and the oldest version able to read it. This version reads and
   * keeps them and never adds them: a version that writes them must not ship before every pinned CI runner can read them.
   */
  hypervibe: z.object({ writtenBy: z.string().regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/),
    oldestReader: z.string().regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/) }).strict().optional(),
  project: z.string().trim().min(1),
  environments: z.record(z.string().min(1), z.object({
    platformBindings: z.record(z.string(), z.unknown()),
  }).strict()),
}).strict();
