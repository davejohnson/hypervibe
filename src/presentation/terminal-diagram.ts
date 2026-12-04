import type { PlanReport } from '../domain/plan/plan-report.js';
import { environmentName } from '../domain/spec/environment-names.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { environmentDomains } from '../domain/services/infrastructure-engine-selection.js';
import { actionTitle, buildReportMap, isNamedResource, providerName } from './plan-report-map.js';

// Names can come from a checkout or an old report. Keep them on one line in a terminal.
const label = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
const cloud = (id: string) => providerName(id === 'cloudrun' ? 'gcp' : id);
const branches = (names: string[]) => names.map((name, i) => '  ' + (i === names.length - 1 ? '\\-- ' : '|-- ') + name);

export function environmentDiagram(spec: ProjectSpec, key: string, env: EnvironmentSpec): string {
  const display = (name: string) => label(environmentName(spec.environmentNames, name));
  const lines = [`${label(spec.project)} / ${display(key)} / ${label(cloud(env.hosting.provider))}`, 'Configured infrastructure', ''];
  const routes = environmentDomains(env);
  const edge = env.edgeDomain;
  if (edge && !routes.some(route => route.domain === edge.hostname)) {
    routes.push({ domain: edge.hostname, service: edge.service, dns: undefined });
  }
  for (const route of routes) {
    const target = route.domain === env.domain && env.domainTarget ? display(env.domainTarget.environment) + ' / ' + label(env.domainTarget.service)
      : route.service ? label(route.service) : undefined;
    lines.push(label(route.domain) + (target ? ' --> ' + target : ' (service unspecified)'));
  }
  if (routes.length) lines.push('');
  const storage = Object.entries(env.storage ?? {});
  const db = env.database;
  const server = db?.hostEnvironment ? ' (server shared with ' + display(db.hostEnvironment) + ')'
    : db?.placement === 'app' ? ' (app-shared server)' : '';
  const database = display(key) + ' PostgreSQL database' + server;
  const services = Object.entries(env.services);
  for (const [name, service] of services) {
    lines.push(label(name) + ' (' + ({ web: 'web service', worker: 'worker', cron: 'scheduled job' } as const)[service.workloadKind] + ')');
    const resources = storage.filter(([, bucket]) => bucket.injectInto.includes(name)).map(([bucket]) => 'Bucket ' + label(bucket));
    if (db) resources.unshift(database);
    if (service.volume) resources.push('Volume ' + label(service.volume.mountPath));
    lines.push(...branches(resources));
  }
  if (db && !services.length) lines.push(database);
  for (const [name, bucket] of storage) if (!bucket.injectInto.length) lines.push('Bucket ' + label(name));
  if (env.cache) lines.push('Redis cache');
  for (const name of Object.keys(env.queues ?? {})) lines.push('Queue ' + label(name));
  if (lines.length === 3) lines.push('No app resources declared.');
  return lines.join('\n').trimEnd();
}

export function planDiagram(report: PlanReport): string {
  const { groups, edges } = buildReportMap(report.actions);
  const host = report.hostingProvider ?? report.cloudTarget?.provider;
  const providers = host ? cloud(host) : [...new Set(report.actions.map(action => cloud(action.provider)))].join(', ');
  const header = [report.project, report.environment, providers].filter((v): v is string => Boolean(v)).map(label).join(' / ');
  const lines = [header, 'Saved plan', ''];
  const titles = groups.map(group => {
    const first = group.actions[0]!;
    return label(isNamedResource(first) || (group.actions.length === 1 && first.kind === 'storage')
      ? first.kind + ' ' + first.name : group.title);
  });
  const prerequisites = new Map<number, string[]>();
  for (const { from, to } of edges) {
    const names = prerequisites.get(to) ?? [];
    names.push('needs ' + titles[from]!);
    prerequisites.set(to, names);
  }
  for (const group of groups) {
    const changes = group.actions.map(action => action.type === 'noop' ? 'unchanged' : action.type);
    const children = group.actions.length > 1
      ? group.actions.map((action, i) => label(actionTitle(action)) + ' [' + changes[i] + ']') : [];
    lines.push(titles[group.index] + (changes.length === 1 ? ' [' + changes[0] + ']' : ''),
      ...branches([...children, ...(prerequisites.get(group.index) ?? [])]));
  }
  if (!groups.length) lines.push('No resources in this plan.');
  return lines.join('\n');
}
