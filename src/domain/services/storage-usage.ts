const largestLimit = 5;

/** Accumulate across inventory pages without retaining names or a second full listing. */
export class StorageUsage {
  objectCount = 0;
  sizeBytes = 0;
  readonly largestObjectSizesBytes: number[] = [];

  add(size: number | undefined): void {
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
      throw new Error('Storage inventory contains a missing or invalid object size.');
    }
    this.objectCount++;
    this.sizeBytes += size;
    const largest = this.largestObjectSizesBytes;
    if (largest.length === largestLimit && size <= largest[largestLimit - 1]) return;
    largest.push(size);
    largest.sort((a, b) => b - a);
    if (largest.length > largestLimit) largest.pop();
  }
}
