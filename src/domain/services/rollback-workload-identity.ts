import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });

/** A provider can reuse this exact resource path only after deleting its old
 * instance. A creation time strictly before the successful GitHub attempt
 * therefore identifies a surviving instance for receipts without its UID. */
export function existedBeforeRelease(createdAt: unknown, runStartedAt?: string) {
  const creation = timestamp.safeParse(createdAt), start = timestamp.safeParse(runStartedAt);
  return creation.success && start.success && Date.parse(creation.data) < Date.parse(start.data) && Date.parse(start.data) <= Date.now();
}
