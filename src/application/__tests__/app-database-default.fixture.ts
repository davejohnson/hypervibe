import { expect } from 'vitest';
import type { Project } from '../../domain/entities/project.entity.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { CommandRegistry } from '../commands.js';
import type { CommandContext } from '../context.js';

export async function declareAppDatabases(ctx: CommandContext, project: Project, provider: 'aws' | 'azure') {
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const environment = { hosting: { provider }, database: {} };
  for (const name of ['production', 'staging']) {
    const result = await commands.execute('hv_spec', { project: project.name, spec: { environments: { [name]: environment } } });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  }
  return new SpecStore().getForInspection(project)!.spec;
}
