// Used with Node --import so the bundled reviewer can run without any network access.
const page = (nodes = []) => ({ nodes, pageInfo: { hasNextPage: false } });
const createdAt = '2024-01-01T00:00:00Z';
const repo = { id: 71, node_id: 'repository', full_name: 'team/site', default_branch: 'main' };
const issues = Array.from({ length: Number(process.env.TEST_CLOSURES) }, (_, i) => ({
  id: 'issue-' + (i + 1), number: i + 1, title: 'Historical request ' + (i + 1), body: '', state: 'OPEN',
  url: 'https://github.com/team/site/issues/' + (i + 1), createdAt, updatedAt: createdAt,
  labels: page([{ name: 'wontfix' }]), blockedBy: page(), closedByPullRequestsReferences: page(),
  timelineItems: page([{ id: 'event-' + i, __typename: 'LabeledEvent', actor: { __typename: 'User', login: 'maintainer' },
    createdAt, label: { name: 'wontfix' } }]),
}));
globalThis.fetch = async (address, options) => {
  const { pathname } = new URL(address);
  if (options.method === 'GET' && pathname === '/repositories/71') return Response.json(repo);
  if (options.method === 'POST' && pathname === '/graphql') {
    const { query } = JSON.parse(options.body);
    if (query.includes('BacklogMergedTitles')) return Response.json({ data: { node: { id: repo.node_id, pullRequests: page() } } });
    if (query.includes('items:')) return Response.json({ data: { node: { id: repo.node_id,
      databaseId: repo.id, items: page(query.includes('items: issues(') ? issues : []) } } });
  }
  if (options.method === 'GET' && pathname === '/repositories/71/issues') return Response.json([]);
  if (options.method === 'POST' && pathname === '/repositories/71/issues') throw new Error('Reached journal creation');
  throw new Error('Unexpected test GitHub request ' + options.method + ' ' + pathname);
};
