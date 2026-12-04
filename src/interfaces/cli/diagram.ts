import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { environmentKey } from '../../domain/spec/environment-names.js';
import { readRepoSpecFile } from '../../domain/spec/repo-spec-file.js';
import { environmentDiagram, planDiagram } from '../../presentation/terminal-diagram.js';
import type { CliIo } from './io.js';

const usage = 'Usage: hypervibe diagram [--env <environment> | --plan <saved-plan-id>]\n';

export function runDiagram(args: string[], io: CliIo): number {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    io.writeOut(usage + 'Show the infrastructure declared in this checkout or the changes in a saved plan.\n');
    return 0;
  }
  const [option, value] = args;
  if (args.length && (args.length !== 2 || !['--env', '--plan'].includes(option!) || !value || value.startsWith('--'))) {
    io.writeErr(usage);
    return 2;
  }
  try {
    if (option === '--plan') {
      const report = new LocalReviewCatalog().get(value!)?.report;
      if (!report) {
        io.writeErr('No resource map is available for that saved plan.\n');
        return 1;
      }
      io.writeOut(planDiagram(report) + '\n');
      return 0;
    }
    const spec = readRepoSpecFile()?.spec;
    if (!spec) {
      io.writeErr('Run this command in a checkout with .hypervibe/spec.json.\n');
      return 1;
    }
    const key = value && environmentKey(spec.environmentNames, value);
    const environments = Object.entries(spec.environments).filter(([name]) => !key || name === key);
    if (!environments.length) {
      io.writeErr(key ? 'That environment is not in the project settings. Run hypervibe diagram to see the environments.\n'
        : 'This project has no declared environments.\n');
      return 1;
    }
    io.writeOut(environments.map(([name, env]) => environmentDiagram(spec, name, env)).join('\n\n') + '\n');
    return 0;
  } catch {
    io.writeErr(option === '--plan' ? 'The saved plan could not be read.\n' : 'Check that .hypervibe/spec.json is readable and contains valid project settings.\n');
    return 1;
  }
}
