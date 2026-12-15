export interface GitHubRepositoryInfo {
  permissions?: { admin?: boolean };
  id?: number;
  owner?: { id?: number };
  full_name?: string;
  default_branch: string;
  html_url?: string;
  clone_url?: string;
  ssh_url?: string;
  private?: boolean;
  visibility?: 'private' | 'internal' | 'public';
  delete_branch_on_merge?: boolean;
  security_and_analysis?: {
    advanced_security?: { status: 'enabled' | 'disabled' };
    code_security?: { status: 'enabled' | 'disabled' };
    secret_scanning?: { status: 'enabled' | 'disabled' };
    secret_scanning_push_protection?: { status: 'enabled' | 'disabled' };
    dependabot_security_updates?: { status: 'enabled' | 'disabled' };
  };
}

export interface GitHubCodeScanningReader {
  hasCodeQLAnalysis(owner: string, repo: string): Promise<boolean>;
  listWorkflows(owner: string, repo: string, page: number): Promise<{
    total_count: number;
    workflows: Array<{ id: number; path: string }>;
  }>;
  getFileContent(owner: string, repo: string, path: string): Promise<string | null>;
}
