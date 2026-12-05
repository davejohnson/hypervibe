/**
 * Hypervibe has no default version for any software it sets up. Versions change constantly, so a number in code is
 * out of date the day it is written.
 *
 * The rule, for every provider and every kind of software:
 * - Something new for an app that already runs that software follows the version the app records.
 * - Otherwise the agent doing the setup finds the provider's current stable version on the provider's own
 *   page, saves it in the setup and tells the person which it chose. The person is not asked to pick.
 * A provider's live list of accepted versions is shown when it has one, but it can include previews, so it never decides.
 */
export interface VersionChoice {
  /** For example "PostgreSQL". */
  software: string;
  /** What is being created, starting a sentence: for example "Staging's new database server". */
  subject: string;
  /** The setup field to save the choice in. */
  field: string;
  /** For example "Google". */
  provider: string;
  /** The provider's page naming its current stable version. */
  page: string;
  /** Versions the provider accepts now, previews included, when it reports them. */
  listed?: Array<number | string>;
}

export function chooseVersion(choice: VersionChoice): string {
  const listed = choice.listed?.length ? ` ${choice.provider} currently accepts ${choice.listed.join(', ')}; the newest of these can be a preview.` : '';
  return `${choice.subject} needs a ${choice.software} version, and Hypervibe has no default version. Agent: do not ask the user to pick. `
    + `Find ${choice.provider}'s current stable version on ${choice.page}, save it as ${choice.field}, and tell the user which you chose.${listed}`;
}

/** The one version an app already records for this software: every existing use must record it, and they must agree. */
export function versionTheAppRuns<T extends number | string>(recorded: Array<T | undefined>): T | undefined {
  const distinct = new Set(recorded);
  const [only] = [...distinct];
  return distinct.size === 1 ? only : undefined;
}
