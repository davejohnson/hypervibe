/** A directly granted principal set can include every app identity. Folder and organization membership is unknown here. */
export function mayIncludeAllProjectServiceAccounts(member: string, projectId: string, projectNumber: string): boolean {
  if (member === 'allUsers' || member === 'allAuthenticatedUsers') return true;
  const set = /^principalSet:\/\/cloudresourcemanager\.googleapis\.com\/(projects|folders|organizations)\/([^/]+)\/type\/ServiceAccount$/.exec(member);
  return !!set && (set[1] !== 'projects' || set[2] === projectNumber || set[2] === projectId);
}
