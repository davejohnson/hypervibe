import { z } from 'zod';

export const GITHUB_PUSH_PAUSE = 'pauseGitHubWorkflowPush';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const githubPushPauseAction = z.object({
  id: z.string(),
  type: z.enum(['update', 'noop']),
  resource: z.object({ kind: z.literal('ci'), provider: z.literal('github'), name: z.string().min(1) }).strict(),
  verified: z.literal(true),
  requiresConfirm: z.boolean(),
  reason: z.string().min(1),
  metadata: z.object({
    operation: z.literal(GITHUB_PUSH_PAUSE),
    projectId: z.string().min(1),
    environmentId: z.string().min(1),
    repository: z.string().min(1),
    repositoryId: z.number().int().positive(),
    ownerId: z.number().int().positive(),
    provider: z.string().min(1),
    branch: z.string().min(1),
    path: z.string().min(1),
    inputHash: hash,
    acceptedHash: hash,
    publishedSpecHash: hash,
    observedHash: hash,
    pausedHash: hash,
  }).strict(),
}).strict().refine(action => action.id === 'ci:pause-push:' + action.resource.name
  && action.requiresConfirm === (action.type === 'update')
  && (action.type === 'update'
    ? action.metadata.observedHash === action.metadata.acceptedHash && action.metadata.observedHash !== action.metadata.pausedHash
    : action.metadata.observedHash === action.metadata.pausedHash));
