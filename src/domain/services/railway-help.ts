export interface RailwayGitHubRepoAccessHelp {
  code: 'railway_github_repo_access';
  helpTool: 'railway_setup_help';
  repo?: string;
  links: Array<{ label: string; url: string }>;
  nextSteps: string[];
}

export function isRailwayGitHubRepoAccessError(error: string | null | undefined): boolean {
  if (!error) {
    return false;
  }

  return /user does not have access to the repo/i.test(error);
}

export function buildRailwayGitHubRepoAccessHelp(repo?: string): RailwayGitHubRepoAccessHelp {
  const repoLabel = repo ? ` ${repo}` : ' the target repository';

  return {
    code: 'railway_github_repo_access',
    helpTool: 'railway_setup_help',
    ...(repo ? { repo } : {}),
    links: [
      {
        label: 'Railway GitHub autodeploy docs',
        url: 'https://docs.railway.com/deployments/github-autodeploys',
      },
      {
        label: 'Railway services docs',
        url: 'https://docs.railway.com/services',
      },
      {
        label: 'Install Railway GitHub App',
        url: 'https://github.com/apps/railway-app/installations/new',
      },
      {
        label: 'GitHub: installing a third-party GitHub App',
        url: 'https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party',
      },
      {
        label: 'GitHub: app installation repository APIs',
        url: 'https://docs.github.com/en/rest/apps/installations',
      },
    ],
    nextSteps: [
      `In GitHub, install the Railway GitHub App or open the existing installation and grant it access to${repoLabel}.`,
      `If the Railway GitHub App is installed with "Only select repositories", add${repoLabel} to that selected-repository list.`,
      'Make sure at least one Railway project member has connected their GitHub account and has contributor access to the repository.',
      'If GitHub shows pending permission updates for the Railway GitHub App, accept them.',
      'After changing access, wait a few minutes for Railway caches to refresh, then rerun hv_status or hv_plan.',
      'If Railway still cannot see the repo, disconnect and reconnect the Railway service source, refresh Add -> GitHub Repository in Railway, or reinstall the Railway GitHub App.',
      'This applies when deploy.trigger is "native": Railway reads the repository through its own GitHub App, not through Hypervibe\'s GitHub sign-in.',
    ],
  };
}
