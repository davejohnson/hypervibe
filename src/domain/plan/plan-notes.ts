export const CI_ROLLBACK_NOTE =
  'Managed CI rollback restores application code from a previously verified exact Git SHA. It does not reverse database migrations or provider-side manual configuration; startup and release-command migrations must remain backward-compatible.';
