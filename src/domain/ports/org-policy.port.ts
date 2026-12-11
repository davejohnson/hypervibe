export type OrgPolicyCloudProvider = 'gcp' | 'aws' | 'azure';

/**
 * Deterministic pre-flight state machine for cloud organization/tenant policy checks.
 *
 * States and priority invariants:
 * - 'action_required': >= 1 blocking policy finding requires operator/org-admin action before apply.
 * - 'partial': 0 findings, >= 1 applicable policy could not be read (e.g., 403/unauthenticated);
 *   never blocks setup with false positives, while honestly reporting what was unchecked.
 * - 'auto_mitigated': 0 findings, 0 unchecked, >= 1 active org policy was handled automatically
 *   by Hypervibe (for example, switching to keyless service-account impersonation).
 * - 'clear': 0 findings, 0 unchecked, >= 0 checked policies passed with no restrictions.
 */
export type OrgPolicyPreflightStatus = 'clear' | 'auto_mitigated' | 'action_required' | 'partial';

export interface OrgPolicyFinding {
  code: string;
  provider: OrgPolicyCloudProvider;
  policy: string;
  /** Advisory severity: pre-flight surfaces actionable setup requirements before the first apply without hard-blocking non-admin flows. */
  severity: 'warning';
  summary: string;
  remediation: string;
  /** Copy-pasteable CLI command pre-filled with observed org/project/identity values when available. */
  command?: string;
  /** Live permitted regions/locations extracted from an org/tenant location policy when the target region is disallowed. */
  allowedLocations?: string[];
  /** Direct cloud console URL for resolving the policy restriction. */
  consoleUrl?: string;
}

export interface OrgPolicyMitigation {
  code: string;
  provider: OrgPolicyCloudProvider;
  policy: string;
  summary: string;
}

export interface OrgPolicyPreflightReport {
  provider: OrgPolicyCloudProvider;
  status: OrgPolicyPreflightStatus;
  summary: string;
  checked: string[];
  findings: OrgPolicyFinding[];
  mitigations: OrgPolicyMitigation[];
  unchecked: string[];
}

export function evaluateOrgPolicyPreflight(input: {
  provider: OrgPolicyCloudProvider;
  checked: string[];
  findings: OrgPolicyFinding[];
  mitigations?: OrgPolicyMitigation[];
  unchecked: string[];
}): OrgPolicyPreflightReport {
  const checked = [...new Set(input.checked)].sort();
  const unchecked = [...new Set(input.unchecked)].sort();
  const findings = [...input.findings].sort((a, b) => a.code.localeCompare(b.code));
  const mitigations = [...(input.mitigations ?? [])].sort((a, b) => a.code.localeCompare(b.code));

  let status: OrgPolicyPreflightStatus;
  let summary: string;

  if (findings.length > 0) {
    status = 'action_required';
    summary = `${findings.length} organization policy restriction${findings.length === 1 ? '' : 's'} detected before setup: ${findings.map((f) => f.policy).join(', ')}.`;
  } else if (unchecked.length > 0) {
    status = 'partial';
    summary = mitigations.length > 0
      ? `No blocking organization policies detected (${mitigations.length} handled automatically), though ${unchecked.length} check${unchecked.length === 1 ? '' : 's'} could not be verified with current permissions.`
      : `No blocking organization policies detected among checked policies; ${unchecked.length} check${unchecked.length === 1 ? '' : 's'} could not be verified with current permissions.`;
  } else if (mitigations.length > 0) {
    status = 'auto_mitigated';
    summary = `All organization policies cleared (${mitigations.length} active restriction${mitigations.length === 1 ? '' : 's'} handled automatically by Hypervibe).`;
  } else {
    status = 'clear';
    summary = checked.length > 0
      ? `All ${checked.length} organization policy check${checked.length === 1 ? '' : 's'} passed; ready for one-shot setup.`
      : 'No organization policy restrictions apply to this target.';
  }

  return {
    provider: input.provider,
    status,
    summary,
    checked,
    findings,
    mitigations,
    unchecked,
  };
}
