import { expect, it } from 'vitest';
import { StorageUsage } from '../storage-usage.js';

it('distinguishes a measured empty bucket from a zero-byte object', () => {
  const usage = new StorageUsage();
  expect({ ...usage }).toEqual({ objectCount: 0, sizeBytes: 0, largestObjectSizesBytes: [] });
  usage.add(0);
  expect({ ...usage }).toEqual({ objectCount: 1, sizeBytes: 0, largestObjectSizesBytes: [0] });
});

it('keeps all bytes in the total and the largest five sizes across pages including ties', () => {
  const usage = new StorageUsage();
  for (const size of [7, 8, 9, 10, 11, 6, 7, 10, 100]) usage.add(size);
  expect({ ...usage }).toEqual({ objectCount: 9, sizeBytes: 168, largestObjectSizesBytes: [100, 11, 10, 10, 9] });
});

it.each([undefined, -1, NaN, 0.5])('does not invent a size for an invalid inventory entry (%s)', size => {
  const usage = new StorageUsage();
  expect(() => usage.add(size)).toThrow(/missing or invalid object size/);
  expect(usage.objectCount).toBe(0);
});
