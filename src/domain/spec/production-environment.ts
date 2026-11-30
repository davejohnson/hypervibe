/** A setup that predates explicit environment roles still needs a verified release source. */
export function requiresPublishedSource(production?: boolean): boolean {
  return production !== false;
}
