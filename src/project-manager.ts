#!/usr/bin/env node
import { googleIapOperator } from './adapters/providers/gcp/gcp-iap-operator.js';
import { computeProject } from './adapters/providers/gcp/project-host-identity.js';
import { startProjectManager } from './interfaces/project-manager.js';

if (process.argv.length !== 3) {
  process.stderr.write('Usage: hypervibe-project-manager <private-host-config.json>\n');
  process.exitCode = 2;
} else {
  startProjectManager(process.argv[2]!, googleIapOperator, computeProject).catch(() => {
    process.stderr.write('The project manager could not open its configured Google Cloud workspace.\n');
    process.exitCode = 1;
  });
}
