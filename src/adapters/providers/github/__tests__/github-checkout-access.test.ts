import { describe, expect, it, vi } from 'vitest';
import { checkoutWarnings } from '../github-checkout-access.js';

const path = '.github/workflows/verify.yaml';
const workflow = { path, state: 'active' };
function fixture(files: Record<string, string>) {
  return {
    getFileContent: vi.fn(async (_owner: string, _repo: string, file: string) => files[file] ?? null),
    observeSecretInventory: vi.fn(async () => ({ state: 'present' as const, secrets: [] })),
  };
}

describe('GitHub checkout access warnings', () => {
  it('prefills review for one private checkout without suggesting unsupported jobs or sending data', async () => {
    const lines = ['on: [schedule, workflow_dispatch]', 'jobs:', '  compare:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v7', '        with: {repository: team/client, token: "${{ secrets.READ || github.token }}"}'];
    const inspect = (text: string) => checkoutWarnings(fixture({ [path]: text }), 'team', 'app', [workflow]);
    const text = lines.join('\n');
    expect((await inspect(text))[0]).toContain('https://hypervibe.dev/app/workflow-access?source=team%2Fapp&target=team%2Fclient&workflow=verify.yaml');
    for (const other of [text.replace('team/client', 'other/client'), text.replace('schedule', 'pull_request'),
      text.replace('ubuntu-latest', 'self-hosted'), text.replace('steps:', 'environment: live\n    steps:')]) {
      expect((await inspect(other))[0]).not.toContain('hypervibe.dev');
    }
  });
  it.each(['workflow_call', '[workflow_call]', '{workflow_call: {secrets: {CLIENT_READ: {required: true}}}}'])(
    'leaves secret mapping to the caller for on: %s', async event => {
      const reader = fixture({ [path]: [
        'on: ' + event,
        'jobs:', '  check:', '    steps:', '      - uses: actions/checkout@v6',
        '        with: {repository: team/client, token: "${{ secrets.CLIENT_READ }}"}',
      ].join('\n') });
      expect(await checkoutWarnings(reader, 'team', 'app', [workflow])).toEqual([]);
      expect(reader.observeSecretInventory).not.toHaveBeenCalled();
    },
  );

  it('ignores ordinary checkouts, other actions, computed selectors and unrelated secrets without requesting the inventory', async () => {
    const reader = fixture({ [path]: [
      'jobs:', '  test:', '    steps:',
      '      - uses: actions/checkout@v6',
      '        with: {repository: TEAM/APP, token: "${{ secrets.LOCAL }}"}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: example/public}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: example/open, token: "${{ secrets.GITHUB_TOKEN }}"}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: "${{ matrix.repo }}", token: "${{ secrets.READ }}"}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: example/private, token: "${{ steps.app.outputs.token }}"}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: example/private, token: "${{ secrets.READ }}", github-server-url: "https://ghe.example.org"}',
      '      - uses: actions/checkout@v6',
      '        with: {repository: example/private, token: "${{ secrets.READ }}", GITHUB-SERVER-URL: "${{ inputs.server }}"}',
      '      - uses: other/checkout@v4',
      '        with: {repository: example/tools, token: "${{ secrets.OTHER }}"}',
      '      - run: echo "${{ secrets.BUILD }}"',
    ].join('\n') });
    expect(await checkoutWarnings(reader, 'team', 'app', [workflow])).toEqual([]);
    expect(reader.observeSecretInventory).not.toHaveBeenCalled();
  });

  it('reports partial coverage without leaking YAML, reading unsafe paths or discarding other findings', async () => {
    const reader = fixture({
      [path]: 'private-source-marker: [',
      '.github/workflows/compare.yml': [
        'jobs:', '  check:', '    steps:',
        '      - uses: actions/checkout@v6',
        '        with: {repository: team/client, token: "${{ secrets[\'CLIENT_READ\'] }}"}',
        '      - uses: actions/checkout@v6',
        '        with: {repository: team/client, token: "${{ secrets.CLIENT_READ }}"}',
      ].join('\n'),
    });
    const warnings = await checkoutWarnings(reader, 'team', 'app', [
      workflow, { ...workflow, path: '.github/workflows/compare.yml' },
      { ...workflow, path: '.github/workflows/../../elsewhere.yml' },
      { ...workflow, path: '.github/workflows/disabled.yml', state: 'disabled_manually' },
    ]);
    expect(reader.getFileContent.mock.calls.map(args => args[2])).toEqual([path, '.github/workflows/compare.yml']);
    expect(warnings).toEqual([
      expect.stringMatching(/paths could not be checked/),
      expect.stringMatching(/files could not be checked/),
      expect.stringMatching(/compare\.yml.*team\/client.*CLIENT_READ.*organization or environment/),
    ]);
    expect(warnings.join(' ')).not.toContain('private-source-marker');
    expect(reader.observeSecretInventory).toHaveBeenCalledOnce();
  });
});
