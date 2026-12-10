export interface OrgPolicyFinding {
  cloud: 'gcp' | 'aws' | 'azure';
  code: string;
  constraint: string;
  severity: 'blocker' | 'warning';
  message: string;
}

export interface OrgPolicyPreflightResult {
  findings: OrgPolicyFinding[];
  unchecked: string[];
}
