import type { PlanReport, PlanReportAction } from '../domain/plan/plan-report.js';
import { environmentName } from '../domain/spec/environment-names.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { environmentDomains } from '../domain/services/infrastructure-engine-selection.js';
import { actionTitle, buildReportMap, isNamedResource, lanes as reportLanes, providerName } from './plan-report-map.js';

export type NodeTone = 'ok' | 'warn' | 'err' | 'info' | 'replace' | 'muted' | 'default';

export interface DiagramCardLine {
  text: string;
  tone?: NodeTone;
}

export interface DiagramNode {
  id: string;
  laneId: string;
  title: string;
  badge: string;
  icon: string;
  tone: NodeTone;
  dashed?: boolean;
  body: DiagramCardLine[];
  footer?: DiagramCardLine;
  details: string[];
  unchanged?: boolean;
}

export interface DiagramLane {
  id: string;
  label: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface DiagramSummaryPill {
  text: string;
  tone?: NodeTone;
  emphasis?: 'badge' | 'strong' | 'normal' | 'muted';
}

export interface DiagramModel {
  kind: 'environment' | 'plan';
  title: string;
  subtitle: string;
  subtitleTone?: NodeTone;
  bannerTone?: NodeTone;
  summary: DiagramSummaryPill[];
  lanes: DiagramLane[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  notices: Array<{ tone: 'warn' | 'err' | 'info'; text: string }>;
  emptyMessage: string;
}

export interface LiveServiceRuntime {
  status?: string;
  health?: 'healthy' | 'degraded' | 'failed' | 'unknown';
  activity?: 'running' | 'idle' | 'failed' | 'starting' | 'unknown';
  running?: number;
  desired?: number;
  pending?: number;
  url?: string;
  httpStatus?: number;
  latencyMs?: number;
  cpuPct?: number;
  memoryPct?: number;
  rps?: number;
  errorRatePct?: number;
  lastRun?: string;
  nextRun?: string;
  reason?: string;
}

export interface LiveEnvironmentOverlay {
  observedAt?: string;
  spend?: string;
  services?: Record<string, LiveServiceRuntime>;
  database?: {
    status?: string;
    health?: 'healthy' | 'degraded' | 'failed' | 'unknown';
    backupSummary?: string;
    storageSummary?: string;
    cpuPct?: number;
    memoryPct?: number;
    storagePct?: number;
    capacityPct?: number;
    connections?: number;
    reason?: string;
  };
  storage?: Record<string, {
    sizeLabel?: string;
    objectCount?: number;
    backupSummary?: string;
  }>;
  cache?: {
    memoryPct?: number;
  };
  queues?: Record<string, {
    lagLabel?: string;
    oldestUnackedSeconds?: number;
  }>;
  alarms?: Array<{ name: string; state: 'ok' | 'firing' | 'no-data'; since?: string }>;
  warnings?: string[];
  note?: string;
}

export interface DiagramRenderOptions {
  color?: boolean;
  width?: number;
  selectedNodeId?: string;
  hideUnchanged?: boolean;
  live?: LiveEnvironmentOverlay;
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
const GUTTER_WIDTH = 10;
const CARD_GAP = 2;

// Names can come from a checkout or an old report. Keep them on one line in a terminal.
const label = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
const cloud = (id: string) => providerName(id === 'cloudrun' ? 'gcp' : id);

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, '');
}

function visibleLength(value: string): number {
  return [...stripAnsi(value)].length;
}

function truncate(value: string, max: number): string {
  if (max <= 0) return '';
  const chars = [...value];
  if (chars.length <= max) return value;
  if (max === 1) return chars[0]!;
  return chars.slice(0, max - 1).join('') + '…';
}

function padRight(value: string, width: number): string {
  const len = visibleLength(value);
  return len >= width ? value : value + ' '.repeat(width - len);
}

interface Palette {
  enabled: boolean;
  bold: (s: string) => string;
  dim: (s: string) => string;
  tone: (t: NodeTone | undefined, s: string) => string;
  strong: (t: NodeTone | undefined, s: string) => string;
  badge: (t: NodeTone | undefined, s: string) => string;
  border: (state: 'normal' | 'selected' | 'connected' | 'dim' | 'dashed', tone: NodeTone, s: string) => string;
  wire: (hot: boolean, s: string) => string;
  lane: (s: string) => string;
  rule: (tone: NodeTone | undefined, s: string) => string;
}

function createPalette(enabled: boolean): Palette {
  const wrap = (code: string, s: string) => (enabled && s ? `\x1b[${code}m${s}\x1b[0m` : s);
  const toneCode = (t: NodeTone | undefined): string => {
    switch (t) {
      case 'ok': return '32';
      case 'warn': return '33';
      case 'err': return '31';
      case 'info': return '36';
      case 'replace': return '35';
      case 'muted': return '2';
      default: return '';
    }
  };
  const badgeCode = (t: NodeTone | undefined): string => {
    switch (t) {
      case 'err': return '1;37;41';
      case 'warn': return '1;30;43';
      case 'ok': return '1;30;42';
      case 'replace': return '1;37;45';
      case 'info': return '1;30;46';
      default: return '1';
    }
  };
  return {
    enabled,
    bold: (s) => wrap('1', s),
    dim: (s) => wrap('2', s),
    tone: (t, s) => {
      const code = toneCode(t);
      return code ? wrap(code, s) : s;
    },
    strong: (t, s) => {
      const code = toneCode(t);
      return code ? wrap(`1;${code}`, s) : wrap('1', s);
    },
    badge: (t, s) => wrap(badgeCode(t), s),
    border: (state, tone, s) => {
      if (state === 'selected') return wrap('1;36', s);
      if (state === 'connected') return wrap('36', s);
      if (state === 'dim') return wrap('2;90', s);
      if (state === 'dashed') return tone === 'warn' ? wrap('2;33', s) : wrap('90', s);
      if (tone === 'err') return wrap('31', s);
      if (tone === 'warn') return wrap('33', s);
      if (tone === 'replace') return wrap('35', s);
      return wrap('90', s);
    },
    wire: (hot, s) => wrap(hot ? '36' : '90', s),
    lane: (s) => wrap('1;90', s),
    rule: (t, s) => {
      if (t === 'err') return wrap('31', s);
      if (t === 'warn') return wrap('33', s);
      if (t === 'ok') return wrap('32', s);
      if (t === 'muted') return wrap('2;90', s);
      return wrap('90', s);
    },
  };
}

function miniBar(pct: number, slots = 6): string {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const filled = Math.round((clamped / 100) * slots);
  return '█'.repeat(filled) + '░'.repeat(slots - filled) + ` ${clamped}%`;
}

function pctTone(pct: number): NodeTone {
  if (pct >= 85) return 'err';
  if (pct >= 65) return 'warn';
  return 'ok';
}

function formatServiceStatus(
  kind: 'web' | 'worker' | 'cron',
  live?: LiveServiceRuntime,
  specFlags?: { alwaysOn?: boolean; onDemand?: boolean; workerPaused?: boolean; cronSchedule?: string; maintenancePaused?: boolean },
): { icon: string; tone: NodeTone; summary: string; paused?: boolean } {
  if (specFlags?.maintenancePaused) {
    if (live && (live.activity === 'running' || (live.running !== undefined && live.running > 0))) {
      const instances = live.running !== undefined && live.desired !== undefined ? ` ${live.running}/${live.desired}` : '';
      return { icon: '▲', tone: 'err', summary: `running (maint on!)${instances}`, paused: false };
    }
    return { icon: '○', tone: 'warn', summary: 'off (maintenance)', paused: true };
  }
  if (live) {
    const failed = live.health === 'failed' || live.activity === 'failed';
    const healthy = live.health === 'healthy' || live.activity === 'running';
    const idle = live.activity === 'idle';
    const starting = live.activity === 'starting';
    const instances = live.running !== undefined && live.desired !== undefined
      ? ` ${live.running}/${live.desired}`
      : live.desired !== undefined
        ? ` (${live.desired})`
        : '';
    if (failed) {
      return { icon: '✗', tone: 'err', summary: label(live.status ?? 'Failed') + instances };
    }
    if (starting) {
      return { icon: '◐', tone: 'warn', summary: label(live.status ?? 'Starting') + instances };
    }
    if (idle) {
      return { icon: '○', tone: 'muted', summary: label(live.status ?? 'Idle') + instances, paused: true };
    }
    if (healthy) {
      return {
        icon: kind === 'cron' ? '✓' : '●',
        tone: 'ok',
        summary: label(live.status ?? (kind === 'cron' ? 'Last run ok' : 'Online')) + instances,
      };
    }
    if (live.health === 'degraded') {
      return { icon: '▲', tone: 'warn', summary: label(live.status ?? 'Degraded') + instances };
    }
    return { icon: '◌', tone: 'muted', summary: label(live.status ?? 'Status unknown') + instances };
  }
  if (specFlags?.workerPaused) return { icon: '○', tone: 'muted', summary: 'paused', paused: true };
  if (kind === 'cron') return { icon: '◷', tone: 'info', summary: specFlags?.cronSchedule ? label(specFlags.cronSchedule) : 'scheduled' };
  if (kind === 'worker') return { icon: '●', tone: 'default', summary: specFlags?.onDemand ? 'on-demand' : 'always-on' };
  return { icon: '●', tone: 'info', summary: specFlags?.alwaysOn ? 'always-on' : 'web service' };
}

function dnsProviderBadge(provider: string): string {
  switch (provider) {
    case 'cloudflare': return 'CF DNS';
    case 'aws': return 'R53 DNS';
    case 'gcp': return 'GCP DNS';
    case 'azure': return 'AZ DNS';
    default: return 'DNS';
  }
}

export function buildEnvironmentDiagramModel(
  spec: ProjectSpec,
  key: string,
  env: EnvironmentSpec,
  live?: LiveEnvironmentOverlay,
): DiagramModel {
  const display = (name: string) => label(environmentName(spec.environmentNames, name));
  const envLabel = display(key);
  const provider = label(cloud(env.hosting.provider));
  const region = env.hosting.region ? label(env.hosting.region) : undefined;
  const title = `${label(spec.project)} / ${envLabel} / ${provider}${region ? ` (${region})` : ''}`;

  const maint = env.maintenance?.enabled === true ? env.maintenance : undefined;
  const maintMode = maint ? (maint.mode ?? 'data') : undefined;
  const primaryDomain = env.domain?.trim().toLowerCase().replace(/\.$/, '');
  const forwardingTarget = primaryDomain && env.domainTarget
    ? `${display(env.domainTarget.environment)} / ${label(env.domainTarget.service)}`
    : undefined;
  const maintPageActive = Boolean(maint && maint.page !== 'off' && !forwardingTarget);

  const baseSubtitle = live ? 'Live architecture' : 'Configured infrastructure';
  const subtitle = maint
    ? forwardingTarget
      ? `${live ? 'Live · ' : ''}OFF (maintenance) · traffic forwarded to ${forwardingTarget}`
      : maintMode === 'application'
        ? `${live ? 'Live · ' : ''}OFF (app maintenance · data stores remain available)`
        : `${live ? 'Live · ' : ''}OFF (full maintenance · app and data paused)`
    : baseSubtitle;

  const lanes: DiagramLane[] = [
    { id: 'ingress', label: 'INGRESS' },
    { id: 'compute', label: 'COMPUTE' },
    { id: 'storage', label: 'STORAGE' },
    { id: 'external', label: 'EXTERNAL' },
  ];
  const nodes: DiagramNode[] = [];
  const edges: DiagramEdge[] = [];
  const notices: DiagramModel['notices'] = [];

  const routes = environmentDomains(env);
  const edge = env.edgeDomain;
  if (edge && !routes.some(route => route.domain === edge.hostname)) {
    routes.push({ domain: edge.hostname, service: edge.service, dns: undefined });
  }
  const lb = env.googleHttpsLoadBalancer;
  if (lb && !routes.some(route => route.domain === lb.hostname)) {
    routes.push({ domain: lb.hostname, service: lb.service, dns: lb.dns });
  }

  const serviceEntries = Object.entries(env.services);
  const serviceNameSet = new Set(serviceEntries.map(([name]) => name));
  const domainsByService = new Map<string, string[]>();

  for (const [idx, route] of routes.entries()) {
    const domain = label(route.domain);
    const isPrimary = Boolean(primaryDomain && route.domain === primaryDomain);
    const isEdge = Boolean(edge && route.domain === edge.hostname);
    const isLb = Boolean(lb && route.domain === lb.hostname);
    const routeDns = route.dns ?? (isPrimary ? env.dns : undefined);
    const crossEnvTarget = isPrimary ? forwardingTarget : undefined;
    const targetService = crossEnvTarget ? undefined : route.service ? label(route.service) : undefined;
    const legacyRailwayCf = isPrimary && env.hosting.provider === 'railway' && !routeDns;
    const cfProxyOn = routeDns?.policy?.proxy === 'on'
      || (routeDns?.policy?.proxy !== 'off' && isPrimary && (env.domainProxy === true || (legacyRailwayCf && env.domainProxy !== false)));
    const isCloudflare = routeDns?.provider === 'cloudflare'
      || (isPrimary && env.domainProxy !== undefined)
      || legacyRailwayCf
      || isEdge
      || Boolean(crossEnvTarget)
      || (isPrimary && env.domainRegistration?.provider === 'cloudflare');
    const nodeId = `ingress:${idx}:${domain}`;

    let badge = 'HTTPS';
    let icon = '▸';
    let tone: NodeTone = targetService || crossEnvTarget ? 'info' : 'warn';
    let dashed = false;
    const body: DiagramCardLine[] = [];

    if (crossEnvTarget) {
      badge = 'CF WORKER';
      icon = '↪';
      tone = 'info';
      body.push({ text: 'Cloudflare Worker', tone: 'info' });
      body.push({ text: `→ ${crossEnvTarget}`, tone: 'info' });
    } else if (isEdge) {
      badge = 'CF EDGE';
      icon = '▸';
      tone = 'info';
      body.push({ text: `Cloudflare (${display(edge!.fromEnvironment)})`, tone: 'info' });
      body.push({ text: targetService ? `→ ${targetService}` : 'service unspecified', tone: targetService ? 'info' : 'warn' });
      if (targetService && !maint) {
        const list = domainsByService.get(route.service!) ?? [];
        list.push(domain);
        domainsByService.set(route.service!, list);
        if (serviceNameSet.has(route.service!)) {
          edges.push({ from: nodeId, to: `service:${route.service!}`, label: 'https' });
        }
      }
    } else if (maintPageActive) {
      badge = isCloudflare ? 'CF MAINT' : 'MAINT';
      icon = '○';
      tone = 'warn';
      dashed = true;
      body.push({ text: isCloudflare ? 'Cloudflare maint page' : 'Maintenance page', tone: 'warn' });
      body.push({ text: 'traffic paused', tone: 'muted' });
    } else if (isLb) {
      badge = 'GCP LB';
      body.push({ text: isCloudflare ? 'Google LB · Cloudflare' : 'Google HTTPS LB', tone: 'info' });
      body.push({ text: targetService ? `→ ${targetService}` : 'service unspecified', tone: targetService ? 'info' : 'warn' });
      if (targetService && !maint) {
        const list = domainsByService.get(route.service!) ?? [];
        list.push(domain);
        domainsByService.set(route.service!, list);
        if (serviceNameSet.has(route.service!)) {
          edges.push({ from: nodeId, to: `service:${route.service!}`, label: 'https' });
        }
      }
    } else {
      if (isCloudflare) {
        badge = cfProxyOn ? 'CF PROXY' : 'CF DNS';
        body.push({ text: cfProxyOn ? 'Cloudflare · proxied' : 'Cloudflare DNS', tone: 'info' });
      } else if (routeDns) {
        badge = dnsProviderBadge(routeDns.provider);
        body.push({ text: `${providerName(routeDns.provider)} DNS`, tone: 'muted' });
      }
      if (targetService) {
        body.push({ text: `→ ${targetService}`, tone: 'info' });
        const list = domainsByService.get(route.service!) ?? [];
        list.push(domain);
        domainsByService.set(route.service!, list);
        if (serviceNameSet.has(route.service!) && !maint) {
          edges.push({ from: nodeId, to: `service:${route.service!}`, label: 'https' });
        }
      } else {
        body.push({ text: 'service unspecified', tone: 'warn' });
      }
    }

    const details = [
      `Hostname: ${domain}`,
      ...(isCloudflare ? [`Edge / DNS: Cloudflare${cfProxyOn ? ' (proxied)' : isEdge ? ' (Worker edge)' : crossEnvTarget ? ' (Worker forwarding)' : ' (DNS only)'}`]
        : routeDns ? [`DNS provider: ${providerName(routeDns.provider)}`] : []),
      ...(routeDns?.zone?.name ? [`DNS zone: ${label(routeDns.zone.name)}`] : []),
      ...(isPrimary && env.domainRegistration ? [`Registrar: ${providerName(env.domainRegistration.provider)}`] : []),
      crossEnvTarget
        ? `Forwarding target: ${crossEnvTarget} (cross-environment)`
        : isEdge
          ? `Forwarded from: ${display(edge!.fromEnvironment)} → ${targetService ?? 'unspecified'}`
          : maintPageActive
            ? 'Routing: maintenance page active (local app traffic paused)'
            : targetService
              ? `Target service: ${targetService}`
              : 'Target service: unspecified',
    ];
    nodes.push({
      id: nodeId,
      laneId: 'ingress',
      title: domain,
      badge,
      icon,
      tone,
      dashed,
      body,
      details,
    });
  }

  const storageEntries = Object.entries(env.storage ?? {});
  const db = env.database;
  const dbNodeId = db ? 'data:database' : undefined;
  const cacheNodeId = env.cache ? 'data:cache' : undefined;
  const queueEntries = Object.entries(env.queues ?? {});

  let onlineCount = 0;
  let failedCount = 0;
  let idleCount = 0;

  for (const [name, service] of serviceEntries) {
    const safeName = label(name);
    const kind = service.workloadKind;
    const badge = ({ web: 'WEB', worker: 'WORKER', cron: 'CRON' } as const)[kind];
    const svcLive = live?.services?.[name];
    const status = formatServiceStatus(kind, svcLive, {
      alwaysOn: service.alwaysOn,
      onDemand: Boolean(service.onDemand),
      workerPaused: service.workerPaused,
      cronSchedule: service.cronSchedule,
      maintenancePaused: Boolean(maint),
    });

    if (svcLive) {
      if (status.tone === 'ok') onlineCount++;
      else if (status.tone === 'err') failedCount++;
      else if (svcLive.activity === 'idle') idleCount++;
    }

    const body: DiagramCardLine[] = [{ text: status.summary, tone: status.tone }];
    const primaryDomain = domainsByService.get(name)?.[0];
    if (svcLive?.httpStatus !== undefined || svcLive?.latencyMs !== undefined) {
      const parts = [
        svcLive.httpStatus !== undefined ? `HTTP ${svcLive.httpStatus}` : undefined,
        svcLive.latencyMs !== undefined ? `${Math.round(svcLive.latencyMs)}ms` : undefined,
      ].filter(Boolean);
      body.push({ text: parts.join(' · '), tone: svcLive.httpStatus && svcLive.httpStatus >= 400 ? 'err' : 'ok' });
    } else if (primaryDomain) {
      body.push({ text: primaryDomain, tone: 'info' });
    } else if (kind === 'cron' && svcLive?.lastRun) {
      body.push({ text: label(svcLive.lastRun), tone: svcLive.lastRun.includes('failed') ? 'err' : 'ok' });
    } else if (kind === 'cron' && svcLive?.nextRun) {
      body.push({ text: `◷ ${label(svcLive.nextRun)}`, tone: 'muted' });
    } else if (kind === 'cron' && service.cronSchedule && svcLive) {
      body.push({ text: `◷ ${label(service.cronSchedule)}`, tone: 'muted' });
    }

    if (svcLive?.cpuPct !== undefined) {
      body.push({ text: `CPU ${miniBar(svcLive.cpuPct)}`, tone: pctTone(svcLive.cpuPct) });
    }
    if (svcLive?.memoryPct !== undefined) {
      body.push({ text: `MEM ${miniBar(svcLive.memoryPct)}`, tone: pctTone(svcLive.memoryPct) });
    }
    if (svcLive?.rps !== undefined) {
      const rpsText = `${svcLive.rps.toFixed(svcLive.rps >= 10 ? 0 : 1)} req/s`
        + (svcLive.errorRatePct !== undefined ? ` · ${svcLive.errorRatePct.toFixed(1)}% err` : '');
      body.push({ text: rpsText, tone: svcLive.errorRatePct && svcLive.errorRatePct >= 5 ? 'err' : 'info' });
    }

    const resourcesMeta = [
      service.cpu ? `${label(service.cpu)} vCPU` : undefined,
      service.memory ? label(service.memory) : undefined,
    ].filter(Boolean).join(' · ');
    if (resourcesMeta && body.length < 3) {
      body.push({ text: resourcesMeta, tone: 'muted' });
    } else if (!svcLive && kind === 'worker' && !resourcesMeta) {
      body.push({ text: 'internal', tone: 'muted' });
    }

    const volumeFooter = service.volume
      ? { text: `◫ ${label(service.volume.mountPath)}`, tone: 'muted' as NodeTone }
      : undefined;

    const nodeId = `service:${name}`;
    const connectedStores: string[] = [];
    if (dbNodeId) {
      edges.push({ from: nodeId, to: dbNodeId, label: 'sql' });
      connectedStores.push('PostgreSQL');
    }
    for (const [bucketName, bucket] of storageEntries) {
      if (bucket.injectInto.includes(name)) {
        edges.push({ from: nodeId, to: `storage:${bucketName}`, label: 'bucket' });
        connectedStores.push(`Bucket ${label(bucketName)}`);
      }
    }
    if (cacheNodeId) {
      edges.push({ from: nodeId, to: cacheNodeId, label: 'redis' });
      connectedStores.push('Redis');
    }
    for (const [queueName] of queueEntries) {
      edges.push({ from: nodeId, to: `queue:${queueName}`, label: 'queue' });
      connectedStores.push(`Queue ${label(queueName)}`);
    }

    const details = [
      `Workload: ${safeName} (${({ web: 'web service', worker: 'worker', cron: 'scheduled job' } as const)[kind]})`,
      ...(domainsByService.get(name)?.length ? [`Domains: ${domainsByService.get(name)!.join(', ')}`] : []),
      ...(resourcesMeta ? [`Sizing: ${resourcesMeta}`] : []),
      ...(service.alwaysOn ? ['Mode: always-on'] : []),
      ...(service.onDemand ? ['Mode: on-demand worker'] : []),
      ...(service.workerPaused ? ['Mode: paused'] : []),
      ...(service.cronSchedule ? [`Schedule: ${label(service.cronSchedule)}${service.timeZone ? ` (${label(service.timeZone)})` : ''}`] : []),
      ...(service.healthCheckPath ? [`Health check: ${label(service.healthCheckPath)}`] : []),
      ...(service.volume ? [`Volume: ${label(service.volume.mountPath)}`] : []),
      ...(connectedStores.length ? [`Uses: ${connectedStores.join(', ')}`] : []),
      ...(svcLive?.url ? [`Observed URL: ${label(svcLive.url)}`] : []),
      ...(svcLive?.reason ? [`Live note: ${label(svcLive.reason)}`] : []),
    ];

    nodes.push({
      id: nodeId,
      laneId: 'compute',
      title: safeName,
      badge,
      icon: status.icon,
      tone: status.tone,
      dashed: Boolean(status.paused || service.workerPaused || svcLive?.activity === 'idle'),
      body,
      footer: volumeFooter,
      details: [
        ...(maint ? [`Maintenance: off (${maintMode} maintenance enabled)`] : []),
        ...details,
      ],
    });
  }

  // Data & Storage tier
  const dataPaused = Boolean(maint && maintMode === 'data');
  if (db) {
    const serverNote = db.hostEnvironment
      ? `shared w/ ${display(db.hostEnvironment)}`
      : db.placement === 'app'
        ? 'app-shared server'
        : 'dedicated server';
    const replicas = Object.keys(db.resilience?.replicas ?? {});
    const dbLive = live?.database;
    const dbTone: NodeTone = dataPaused
      ? 'warn'
      : dbLive?.health === 'failed'
        ? 'err'
        : dbLive?.health === 'degraded'
          ? 'warn'
          : dbLive?.health === 'healthy'
            ? 'ok'
            : 'info';
    const dbIcon = dataPaused ? '○' : dbTone === 'err' ? '✗' : dbTone === 'warn' ? '▲' : '●';
    const dbBody: DiagramCardLine[] = [];
    if (dataPaused) dbBody.push({ text: 'off (maintenance)', tone: 'warn' });
    else if (dbLive?.status) dbBody.push({ text: label(dbLive.status), tone: dbTone });
    else if (maint && maintMode === 'application') dbBody.push({ text: 'available (app off)', tone: 'info' });
    dbBody.push({ text: serverNote, tone: 'muted' });
    if (dbLive?.backupSummary) dbBody.push({ text: label(dbLive.backupSummary), tone: 'ok' });
    else if (db.automatedBackups) dbBody.push({ text: 'backups enabled', tone: 'ok' });
    if (dbLive?.cpuPct !== undefined) dbBody.push({ text: `CPU ${miniBar(dbLive.cpuPct)}`, tone: pctTone(dbLive.cpuPct) });
    if (dbLive?.memoryPct !== undefined) dbBody.push({ text: `MEM ${miniBar(dbLive.memoryPct)}`, tone: pctTone(dbLive.memoryPct) });
    if (dbLive?.capacityPct !== undefined) dbBody.push({ text: `ACU ${miniBar(dbLive.capacityPct)}`, tone: pctTone(dbLive.capacityPct) });
    else if (dbLive?.storagePct !== undefined) dbBody.push({ text: `DSK ${miniBar(dbLive.storagePct)}`, tone: pctTone(dbLive.storagePct) });
    if (dbLive?.connections !== undefined) dbBody.push({ text: `${dbLive.connections} conn`, tone: 'info' });
    if (dbLive?.storageSummary) dbBody.push({ text: label(dbLive.storageSummary), tone: 'muted' });
    if (replicas.length) dbBody.push({ text: `${replicas.length} replica${replicas.length === 1 ? '' : 's'}`, tone: 'info' });

    const callers = serviceEntries.map(([name]) => label(name));
    nodes.push({
      id: 'data:database',
      laneId: 'storage',
      title: 'postgres',
      badge: 'DB',
      icon: dbIcon,
      tone: dbTone,
      dashed: dataPaused,
      body: dbBody,
      footer: callers.length
        ? { text: `← ${callers.join(', ')}`, tone: 'muted' }
        : { text: 'no linked services', tone: 'muted' },
      details: [
        `Database: ${envLabel} PostgreSQL database (${serverNote})`,
        ...(dataPaused ? ['Maintenance: paused (data maintenance)'] : maint ? ['Maintenance: remains available while app is paused'] : []),
        ...(db.automatedBackups ? ['Automated backups: enabled'] : []),
        ...(env.backups?.mode === 'disabled' ? [`Backups: disabled (${label(env.backups.reason)})`] : []),
        ...(db.resilience?.availability ? [`Availability: ${label(db.resilience.availability)}`] : []),
        ...(replicas.length ? [`Read replicas: ${replicas.map(label).join(', ')}`] : []),
        ...(dbLive?.status ? [`Live status: ${label(dbLive.status)}`] : []),
        ...(dbLive?.cpuPct !== undefined ? [`CPU: ${dbLive.cpuPct}%`] : []),
        ...(dbLive?.memoryPct !== undefined ? [`Memory: ${dbLive.memoryPct}%`] : []),
        ...(dbLive?.capacityPct !== undefined ? [`Aurora ACU: ${dbLive.capacityPct}%`] : []),
        ...(dbLive?.storagePct !== undefined ? [`Disk used: ${dbLive.storagePct}%`] : []),
        ...(dbLive?.connections !== undefined ? [`Active connections: ${dbLive.connections}`] : []),
        ...(dbLive?.backupSummary ? [`Backups: ${label(dbLive.backupSummary)}`] : []),
        ...(dbLive?.reason ? [`Note: ${label(dbLive.reason)}`] : []),
        ...(callers.length ? [`Connected services: ${callers.join(', ')}`] : []),
      ],
    });
  }

  for (const [bucketName, bucket] of storageEntries) {
    const safeName = label(bucketName);
    const linked = bucket.injectInto.filter(name => serviceNameSet.has(name)).map(label);
    const bucketLive = live?.storage?.[bucketName];
    const unlinked = linked.length === 0;
    const isEmpty = bucketLive?.sizeLabel?.toLowerCase() === 'empty';
    const body: DiagramCardLine[] = [];
    if (bucketLive?.sizeLabel) {
      body.push({ text: label(bucketLive.sizeLabel), tone: isEmpty ? 'warn' : 'info' });
    } else {
      body.push({ text: providerName(bucket.provider), tone: 'muted' });
    }
    if (bucket.region) body.push({ text: label(bucket.region), tone: 'muted' });
    if (bucketLive?.backupSummary) body.push({ text: label(bucketLive.backupSummary), tone: 'ok' });

    nodes.push({
      id: `storage:${bucketName}`,
      laneId: 'storage',
      title: safeName,
      badge: 'BUCKET',
      icon: unlinked ? '○' : '◆',
      tone: unlinked || isEmpty ? 'warn' : 'info',
      dashed: unlinked,
      body,
      footer: unlinked
        ? { text: 'unlinked', tone: 'warn' }
        : { text: `← ${linked.join(', ')}`, tone: 'muted' },
      details: [
        `Storage bucket: ${safeName}`,
        `Provider: ${providerName(bucket.provider)}${bucket.region ? ` (${label(bucket.region)})` : ''}`,
        ...(bucketLive?.sizeLabel ? [`Usage: ${label(bucketLive.sizeLabel)}`] : []),
        ...(bucketLive?.objectCount !== undefined ? [`Objects: ${bucketLive.objectCount.toLocaleString()}`] : []),
        ...(bucketLive?.backupSummary ? [`Backups: ${label(bucketLive.backupSummary)}`] : []),
        linked.length ? `Injected into: ${linked.join(', ')}` : 'Injected into: none (unlinked)',
      ],
    });
  }

  if (env.cache) {
    const callers = serviceEntries.map(([name]) => label(name));
    const cacheMem = live?.cache?.memoryPct;
    const cacheBody: DiagramCardLine[] = [{ text: dataPaused ? 'off (maintenance)' : 'Redis cache', tone: dataPaused ? 'warn' : 'muted' }];
    if (!dataPaused && cacheMem !== undefined) {
      cacheBody.push({ text: `MEM ${miniBar(cacheMem)}`, tone: pctTone(cacheMem) });
    }
    nodes.push({
      id: 'data:cache',
      laneId: 'storage',
      title: 'redis',
      badge: 'CACHE',
      icon: dataPaused ? '○' : '◆',
      tone: dataPaused ? 'warn' : cacheMem !== undefined ? pctTone(cacheMem) : 'info',
      dashed: dataPaused,
      body: cacheBody,
      footer: callers.length ? { text: `← ${callers.join(', ')}`, tone: 'muted' } : undefined,
      details: [
        'Cache: Redis',
        ...(cacheMem !== undefined ? [`Memory usage: ${cacheMem}%`] : []),
        ...(dataPaused ? ['Maintenance: paused (data maintenance)'] : []),
        ...(callers.length ? [`Used by: ${callers.join(', ')}`] : []),
      ],
    });
  }

  for (const [queueName] of queueEntries) {
    const safeName = label(queueName);
    const callers = serviceEntries.map(([name]) => label(name));
    const queueLive = live?.queues?.[queueName];
    const lagSec = queueLive?.oldestUnackedSeconds;
    const lagTone: NodeTone = lagSec !== undefined && lagSec >= 600
      ? 'err'
      : lagSec !== undefined && lagSec >= 120
        ? 'warn'
        : 'info';
    const queueBody: DiagramCardLine[] = [{ text: 'Message queue', tone: 'muted' }];
    if (queueLive?.lagLabel) {
      queueBody.push({ text: `lag ${label(queueLive.lagLabel)}`, tone: lagTone });
    }
    nodes.push({
      id: `queue:${queueName}`,
      laneId: 'storage',
      title: safeName,
      badge: 'QUEUE',
      icon: '◆',
      tone: queueLive ? lagTone : 'info',
      body: queueBody,
      footer: callers.length ? { text: `← ${callers.join(', ')}`, tone: 'muted' } : undefined,
      details: [
        `Queue: ${safeName}`,
        ...(queueLive?.lagLabel ? [`Oldest unacked message: ${label(queueLive.lagLabel)}`] : []),
        ...(callers.length ? [`Used by: ${callers.join(', ')}`] : []),
      ],
    });
  }

  // External services lane (Cloudflare Turnstile, reCAPTCHA, email, payments, webhooks)
  if (env.turnstile) {
    const count = env.turnstile.allowedDomains.length;
    nodes.push({
      id: 'ext:turnstile',
      laneId: 'external',
      title: 'turnstile',
      badge: 'CF BOT',
      icon: '◆',
      tone: 'info',
      body: [
        { text: 'Cloudflare Turnstile', tone: 'info' },
        { text: `${label(env.turnstile.mode)} · ${count} domain${count === 1 ? '' : 's'}`, tone: 'muted' },
      ],
      details: [
        `Bot protection: Cloudflare Turnstile (${label(env.turnstile.mode)})`,
        `Allowed domains: ${env.turnstile.allowedDomains.map(label).join(', ')}`,
      ],
    });
  }
  if (env.recaptcha) {
    const count = env.recaptcha.allowedDomains.length;
    nodes.push({
      id: 'ext:recaptcha',
      laneId: 'external',
      title: 'recaptcha',
      badge: 'BOT',
      icon: '◆',
      tone: 'info',
      body: [
        { text: 'Google reCAPTCHA', tone: 'info' },
        { text: `${count} domain${count === 1 ? '' : 's'}`, tone: 'muted' },
      ],
      details: [
        'Bot protection: Google reCAPTCHA',
        `Allowed domains: ${env.recaptcha.allowedDomains.map(label).join(', ')}`,
      ],
    });
  }
  if (env.email?.enabled) {
    const sender = env.email.sender?.address ? label(env.email.sender.address) : undefined;
    const inbound = env.email.inbound?.hostname ? label(env.email.inbound.hostname) : undefined;
    nodes.push({
      id: 'ext:email',
      laneId: 'external',
      title: 'email',
      badge: 'EMAIL',
      icon: '◆',
      tone: 'info',
      body: [{ text: sender ?? inbound ?? 'Transactional email', tone: 'muted' }],
      details: [
        'Email: enabled',
        ...(sender ? [`Sender: ${sender}`] : []),
        ...(inbound ? [`Inbound: ${inbound}`] : []),
      ],
    });
  }
  if (env.payments?.stripe) {
    const mode = env.payments.stripe.mode ? label(env.payments.stripe.mode) : 'configured';
    nodes.push({
      id: 'ext:stripe',
      laneId: 'external',
      title: 'stripe',
      badge: 'PAY',
      icon: '◆',
      tone: 'info',
      body: [{ text: `Stripe (${mode})`, tone: 'muted' }],
      details: [`Payments: Stripe (${mode})`],
    });
  }
  for (const [hookName, hook] of Object.entries(env.webhooks ?? {})) {
    const safeName = label(hookName);
    const vendor = providerName(hook.vendor);
    nodes.push({
      id: `ext:webhook:${hookName}`,
      laneId: 'external',
      title: safeName,
      badge: 'HOOK',
      icon: '◆',
      tone: 'info',
      body: [
        { text: `${vendor} → ${label(hook.service)}`, tone: 'info' },
        { text: label(hook.path), tone: 'muted' },
      ],
      details: [
        `Webhook: ${safeName} (${vendor})`,
        `Target: ${label(hook.service)} ${label(hook.path)}`,
      ],
    });
  }

  // Summary pills ordered by importance (critical/off badges first, metadata last)
  const summary: DiagramSummaryPill[] = [];
  let hasFiringAlarms = false;
  if (maint) {
    summary.push({
      text: forwardingTarget ? `○ OFF · → ${display(env.domainTarget!.environment)}` : '○ OFF (maintenance)',
      tone: 'warn',
      emphasis: 'badge',
    });
  }
  if (live) {
    if (failedCount) summary.push({ text: `✗ ${failedCount} failed`, tone: 'err', emphasis: 'badge' });
    if (live.alarms?.length) {
      const firing = live.alarms.filter(a => a.state === 'firing');
      if (firing.length) {
        hasFiringAlarms = true;
        summary.push({ text: `▲ ${firing.length} alarm${firing.length === 1 ? '' : 's'} firing`, tone: 'err', emphasis: 'badge' });
        notices.push({ tone: 'err', text: `Alarms firing: ${firing.map(a => label(a.name)).join(', ')}` });
      }
    }
    if (onlineCount) summary.push({ text: `● ${onlineCount} online`, tone: 'ok', emphasis: 'strong' });
    if (idleCount) summary.push({ text: `○ ${idleCount} idle`, tone: 'muted', emphasis: 'muted' });
    if (live.alarms?.length && !hasFiringAlarms) {
      summary.push({ text: `✓ ${live.alarms.length} alarms ok`, tone: 'ok', emphasis: 'normal' });
    }
    if (live.spend) summary.push({ text: label(live.spend), tone: 'info', emphasis: 'normal' });
  } else {
    const serviceCount = serviceEntries.length;
    const storeCount = (db ? 1 : 0) + storageEntries.length + (env.cache ? 1 : 0) + queueEntries.length;
    if (serviceCount) summary.push({ text: `${serviceCount} service${serviceCount === 1 ? '' : 's'}`, tone: maint ? 'muted' : 'info', emphasis: maint ? 'muted' : 'normal' });
    if (storeCount) summary.push({ text: `${storeCount} store${storeCount === 1 ? '' : 's'}`, tone: 'muted', emphasis: 'muted' });
    if (env.backups?.mode === 'disabled') summary.push({ text: 'backups off', tone: 'muted', emphasis: 'muted' });
    if (env.deploy?.autoDeploy === false) summary.push({ text: 'auto-deploy off', tone: 'muted', emphasis: 'muted' });
    if (env.alarms) summary.push({ text: 'alarms on', tone: 'ok', emphasis: 'normal' });
  }

  const bannerTone: NodeTone = (failedCount > 0 || hasFiringAlarms)
    ? 'err'
    : maint
      ? 'warn'
      : live && onlineCount > 0
        ? 'ok'
        : 'default';
  const subtitleTone: NodeTone = (failedCount > 0 || hasFiringAlarms)
    ? 'err'
    : maint
      ? 'warn'
      : 'muted';

  if (live?.note) notices.push({ tone: 'info', text: label(live.note) });
  for (const warning of live?.warnings ?? []) {
    notices.push({ tone: 'warn', text: label(warning) });
  }

  return {
    kind: 'environment',
    title,
    subtitle,
    subtitleTone,
    bannerTone,
    summary,
    lanes: lanes.filter(lane => nodes.some(node => node.laneId === lane.id)),
    nodes,
    edges,
    notices,
    emptyMessage: 'No app resources declared.',
  };
}

const PLAN_LANE_META: Record<typeof reportLanes[number], DiagramLane> = {
  'Project setup': { id: 'setup', label: 'SETUP' },
  'Identity and access': { id: 'access', label: 'ACCESS' },
  'Public entry': { id: 'ingress', label: 'INGRESS' },
  'App services': { id: 'services', label: 'SERVICES' },
  'Data and storage': { id: 'data', label: 'DATA' },
  'Outside services': { id: 'external', label: 'EXTERNAL' },
};

function actionMarker(type: PlanReportAction['type']): { icon: string; badge: string; tone: NodeTone; word: string } {
  switch (type) {
    case 'create': return { icon: '+', badge: 'CREATE', tone: 'ok', word: 'create' };
    case 'update': return { icon: '~', badge: 'UPDATE', tone: 'warn', word: 'update' };
    case 'replace': return { icon: '↻', badge: 'REPLACE', tone: 'replace', word: 'replace' };
    case 'destroy': return { icon: '-', badge: 'DESTROY', tone: 'err', word: 'destroy' };
    case 'noop': return { icon: '·', badge: 'UNCHANGED', tone: 'muted', word: 'unchanged' };
  }
}

export function buildPlanDiagramModel(report: PlanReport): DiagramModel {
  const { groups, edges } = buildReportMap(report.actions);
  const host = report.hostingProvider ?? report.cloudTarget?.provider;
  const providers = host ? cloud(host) : [...new Set(report.actions.map(action => cloud(action.provider)))].join(', ');
  const title = [report.project, report.environment, providers].filter((v): v is string => Boolean(v)).map(label).join(' / ');
  const subtitle = `Saved plan · ${label(report.scope)}${report.siteHostname ? ` · ${label(report.siteHostname)}` : ''}`;

  const groupTitles = groups.map(group => {
    const first = group.actions[0]!;
    return label(
      isNamedResource(first) || (group.actions.length === 1 && first.kind === 'storage')
        ? `${first.kind} ${first.name}`
        : group.title,
    );
  });

  const prerequisites = new Map<number, string[]>();
  const diagramEdges: DiagramEdge[] = [];
  for (const { from, to } of edges) {
    const names = prerequisites.get(to) ?? [];
    names.push(groupTitles[from]!);
    prerequisites.set(to, names);
    diagramEdges.push({ from: `group:${from}`, to: `group:${to}`, label: 'needs' });
  }

  const counts = { create: 0, update: 0, replace: 0, destroy: 0, noop: 0 };
  for (const action of report.actions) counts[action.type]++;

  const nodes: DiagramNode[] = [];
  for (const group of groups) {
    const types = [...new Set(group.actions.map(action => action.type))];
    const activeTypes = types.filter(type => type !== 'noop');
    const dominantType = activeTypes.length === 1
      ? activeTypes[0]!
      : activeTypes.includes('destroy')
        ? 'destroy'
        : activeTypes.includes('replace')
          ? 'replace'
          : activeTypes.includes('create')
            ? 'create'
            : activeTypes.includes('update')
              ? 'update'
              : 'noop';
    const marker = actionMarker(dominantType);
    const unchanged = activeTypes.length === 0;
    const isMixed = activeTypes.length > 1;
    const billable = group.actions.some(a => a.billable);
    const dataBearing = group.actions.some(a => a.dataBearing);
    const requiresConfirm = group.actions.some(a => a.requiresConfirm);

    const body: DiagramCardLine[] = [];
    if (group.actions.length === 1) {
      const only = group.actions[0]!;
      const flags = [
        billable ? '$ billable' : undefined,
        dataBearing ? 'data' : undefined,
        requiresConfirm ? '! confirm' : undefined,
      ].filter(Boolean);
      if (flags.length) body.push({ text: flags.join(' · '), tone: dataBearing || requiresConfirm ? 'warn' : 'info' });
      if (only.fieldChanges?.length) {
        body.push({ text: label(only.fieldChanges[0]!), tone: 'muted' });
      } else if (only.reason) {
        body.push({ text: label(only.reason), tone: 'muted' });
      } else {
        body.push({ text: providerName(group.provider), tone: 'muted' });
      }
    } else {
      const visible = group.actions.slice(0, 3);
      for (const action of visible) {
        const m = actionMarker(action.type);
        body.push({ text: `${m.icon} ${label(actionTitle(action))}`, tone: m.tone });
      }
      if (group.actions.length > 3) {
        body.push({ text: `+${group.actions.length - 3} more actions`, tone: 'muted' });
      }
    }

    const reqs = prerequisites.get(group.index) ?? [];
    const footer = reqs.length
      ? { text: `← needs ${reqs.join(', ')}`, tone: 'muted' as NodeTone }
      : undefined;

    const details: string[] = [
      `Resource group: ${groupTitles[group.index]!}`,
      `Lane: ${group.lane} (${providerName(group.provider)})`,
      `Actions (${group.actions.length}):`,
      ...group.actions.map(action => {
        const m = actionMarker(action.type);
        const tags = [
          action.billable ? 'billable' : undefined,
          action.dataBearing ? 'data-bearing' : undefined,
          action.requiresConfirm ? 'confirm' : undefined,
        ].filter(Boolean);
        return `  ${m.icon} ${label(actionTitle(action))} [${m.word}]${tags.length ? ` (${tags.join(', ')})` : ''}`;
      }),
      ...group.actions.flatMap(action => (action.fieldChanges ?? []).map(change => `  Change: ${label(change)}`)),
      ...group.actions.flatMap(action => (action.reason ? [`  Why: ${label(action.reason)}`] : [])),
      ...(reqs.length ? [`Needs: ${reqs.join(', ')}`] : []),
    ];

    nodes.push({
      id: `group:${group.index}`,
      laneId: PLAN_LANE_META[group.lane].id,
      title: groupTitles[group.index]!,
      badge: isMixed ? 'MIXED' : marker.badge,
      icon: isMixed ? '±' : marker.icon,
      tone: marker.tone,
      dashed: unchanged,
      unchanged,
      body,
      footer,
      details,
    });
  }

  const summary: DiagramSummaryPill[] = [];
  if (counts.destroy) summary.push({ text: `-${counts.destroy} destroy`, tone: 'err', emphasis: 'badge' });
  if (counts.replace) summary.push({ text: `↻${counts.replace} replace`, tone: 'replace', emphasis: 'strong' });
  if (counts.create) summary.push({ text: `+${counts.create} create`, tone: 'ok', emphasis: 'strong' });
  if (counts.update) summary.push({ text: `~${counts.update} update`, tone: 'warn', emphasis: 'strong' });
  if (counts.noop) summary.push({ text: `·${counts.noop} unchanged`, tone: 'muted', emphasis: 'muted' });

  const bannerTone: NodeTone = (report.blocked.length > 0 || counts.destroy > 0)
    ? 'err'
    : (counts.replace > 0 || counts.update > 0)
      ? 'warn'
      : counts.create > 0
        ? 'ok'
        : 'muted';

  const notices: DiagramModel['notices'] = [
    ...report.blocked.map(text => ({ tone: 'err' as const, text: `Blocked: ${label(text)}` })),
    ...report.warnings.map(text => ({ tone: 'warn' as const, text: label(text) })),
  ];

  const orderedLanes = reportLanes.map(name => PLAN_LANE_META[name]);
  return {
    kind: 'plan',
    title,
    subtitle,
    subtitleTone: report.blocked.length > 0 ? 'err' : 'muted',
    bannerTone,
    summary,
    lanes: orderedLanes.filter(lane => nodes.some(node => node.laneId === lane.id)),
    nodes,
    edges: diagramEdges,
    notices,
    emptyMessage: 'No resources in this plan.',
  };
}

function wrapText(text: string, maxWidth: number, maxLines = 2): string[] {
  if (maxWidth <= 0) return [''];
  if ([...text].length <= maxWidth) return [text];
  const lines: string[] = [];
  let remaining = text;
  while (remaining.length > 0 && lines.length < maxLines) {
    const chars = [...remaining];
    if (chars.length <= maxWidth) {
      lines.push(remaining);
      remaining = '';
      break;
    }
    if (lines.length === maxLines - 1) {
      lines.push(truncate(remaining, maxWidth));
      break;
    }
    const slice = chars.slice(0, maxWidth).join('');
    const breakAt = Math.max(slice.lastIndexOf(', '), slice.lastIndexOf(' '));
    if (breakAt > 4) {
      const cut = slice.slice(0, slice[breakAt] === ',' ? breakAt + 1 : breakAt).trimEnd();
      lines.push(cut);
      remaining = remaining.slice(cut.length).trimStart();
    } else {
      lines.push(slice);
      remaining = chars.slice(maxWidth).join('');
    }
  }
  return lines;
}

function renderCard(
  node: DiagramNode,
  cardWidth: number,
  bodyHeight: number,
  footerHeight: number,
  bottomPortOffset: number | undefined,
  highlight: 'normal' | 'selected' | 'connected' | 'dim',
  palette: Palette,
): string[] {
  const inner = cardWidth - 2;
  const dashed = Boolean(node.dashed && highlight !== 'selected');
  const h = dashed ? '┄' : '─';
  const v = dashed ? '┆' : '│';
  const borderState = highlight === 'normal' && dashed ? 'dashed' : highlight;
  const b = (text: string) => palette.border(borderState, node.tone, text);
  const dimAll = highlight === 'dim';
  const styleText = (tone: NodeTone | undefined, text: string) =>
    dimAll ? palette.dim(text) : palette.tone(tone, text);

  const topLine = b('╭' + h.repeat(inner) + '╮');

  // Header row: keep full resource name legible rather than truncating it to fit a secondary badge
  const prefix = highlight === 'selected' ? '▸' : node.icon;
  const badgeText = node.badge;
  const fullTitleLen = [...node.title].length;
  const maxTitleWithBadge = inner - 2 - [...prefix].length - 1 - [...badgeText].length - 1;
  const showBadge = Boolean(badgeText) && fullTitleLen <= maxTitleWithBadge;
  const maxTitle = showBadge ? maxTitleWithBadge : Math.max(4, inner - 2 - [...prefix].length - 1);
  const titleText = truncate(node.title, maxTitle);
  const headerContent = showBadge
    ? ' '
      + styleText(node.tone, prefix) + ' '
      + (dimAll ? palette.dim(titleText) : palette.bold(titleText))
      + ' '.repeat(Math.max(1, inner - 2 - [...prefix].length - 1 - [...titleText].length - [...badgeText].length))
      + (dimAll ? palette.dim(badgeText) : palette.tone(node.tone === 'default' ? 'muted' : node.tone, badgeText))
      + ' '
    : ' '
      + styleText(node.tone, prefix) + ' '
      + (dimAll ? palette.dim(titleText) : palette.bold(titleText))
      + ' ';
  const headerLine = b(v) + padRight(headerContent, inner) + b(v);

  const bodyLines: string[] = [];
  for (let i = 0; i < bodyHeight; i++) {
    const entry = node.body[i];
    if (!entry) {
      bodyLines.push(b(v) + ' '.repeat(inner) + b(v));
      continue;
    }
    const clipped = truncate(entry.text, inner - 2);
    const styled = styleText(entry.tone, clipped);
    bodyLines.push(b(v) + ' ' + padRight(styled, inner - 1) + b(v));
  }

  const footerLines: string[] = [];
  if (footerHeight > 0) {
    footerLines.push(b((dashed ? '┆' : '├') + h.repeat(inner) + (dashed ? '┆' : '┤')));
    const foot = node.footer;
    const wrapped = foot ? wrapText(foot.text, inner - 2, footerHeight) : [];
    for (let i = 0; i < footerHeight; i++) {
      const line = wrapped[i] ?? '';
      const styled = foot && line ? styleText(foot.tone, line) : '';
      footerLines.push(b(v) + ' ' + padRight(styled, inner - 1) + b(v));
    }
  }

  let bottomBorder: string;
  if (bottomPortOffset !== undefined && bottomPortOffset > 0 && bottomPortOffset < cardWidth - 1) {
    const leftCount = bottomPortOffset - 1;
    const rightCount = inner - leftCount - 1;
    bottomBorder = b('╰' + h.repeat(leftCount) + '┬' + h.repeat(rightCount) + '╯');
  } else {
    bottomBorder = b('╰' + h.repeat(inner) + '╯');
  }

  return [topLine, headerLine, ...bodyLines, ...footerLines, bottomBorder];
}

function busGlyph(up: boolean, down: boolean, left: boolean, right: boolean): string {
  const mask = (up ? 8 : 0) | (down ? 4 : 0) | (left ? 2 : 0) | (right ? 1 : 0);
  const table: Record<number, string> = {
    0: ' ', 1: '─', 2: '─', 3: '─',
    4: '│', 5: '┌', 6: '┐', 7: '┬',
    8: '│', 9: '└', 10: '┘', 11: '┴',
    12: '│', 13: '├', 14: '┤', 15: '┼',
  };
  return table[mask] ?? ' ';
}

function renderConnector(
  sourceCols: number[],
  targetCols: number[],
  hotSources: ReadonlySet<number>,
  hotTargets: ReadonlySet<number>,
  totalWidth: number,
  palette: Palette,
  direction: 'down' | 'up' = 'down',
): string[] {
  if (!sourceCols.length || !targetCols.length) return [];
  const srcSet = new Set(sourceCols);
  const dstSet = new Set(targetCols);
  const allCols = [...srcSet, ...dstSet];
  const minCol = Math.min(...allCols);
  const maxCol = Math.max(...allCols);
  const anyHot = hotSources.size > 0 || hotTargets.size > 0;
  const arrowChar = direction === 'down' ? '▼' : '▲';

  // Direct vertical drop when single aligned column
  if (minCol === maxCol) {
    const col = minCol;
    const prefix = ' '.repeat(col);
    return direction === 'down'
      ? [prefix + palette.wire(anyHot, '│'), prefix + palette.wire(anyHot, arrowChar)]
      : [prefix + palette.wire(anyHot, arrowChar), prefix + palette.wire(anyHot, '│')];
  }

  const topRowChars = Array.from({ length: totalWidth }, (_, x) => (
    srcSet.has(x) ? (direction === 'up' ? arrowChar : '│') : ' '
  ));
  const bus = Array.from({ length: totalWidth }, (_, x) => {
    if (x < minCol || x > maxCol) return ' ';
    return busGlyph(srcSet.has(x), dstSet.has(x), x > minCol, x < maxCol);
  });
  const bottomRowChars = Array.from({ length: totalWidth }, (_, x) => (
    dstSet.has(x) ? (direction === 'down' ? arrowChar : '│') : ' '
  ));

  const paintRow = (chars: string[], hotCols: ReadonlySet<number>, paintHorizontal: boolean) => {
    const trimmed = chars.join('').trimEnd();
    if (!palette.enabled) return trimmed;
    let out = '';
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (ch === ' ') {
        out += ch;
      } else {
        const isHot = hotCols.has(i) || (paintHorizontal && anyHot);
        out += palette.wire(isHot, ch);
      }
    }
    return out;
  };

  return [
    paintRow(topRowChars, hotSources, false),
    paintRow(bus, new Set([...hotSources, ...hotTargets]), true),
    paintRow(bottomRowChars, hotTargets, false),
  ];
}

function computeConnectedSet(edges: DiagramEdge[], selectedNodeId?: string): Set<string> {
  const connected = new Set<string>();
  if (!selectedNodeId) return connected;
  for (const edge of edges) {
    if (edge.from === selectedNodeId) connected.add(edge.to);
    if (edge.to === selectedNodeId) connected.add(edge.from);
  }
  return connected;
}

export function renderDiagram(model: DiagramModel, options: DiagramRenderOptions = {}): string {
  const width = Math.max(40, Math.floor(options.width ?? 88));
  const palette = createPalette(Boolean(options.color));

  const visibleNodes = options.hideUnchanged
    ? model.nodes.filter(node => !node.unchanged)
    : model.nodes;
  const visibleIds = new Set(visibleNodes.map(node => node.id));
  const visibleEdges = model.edges.filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to));
  const visibleLanes = model.lanes.filter(lane => visibleNodes.some(node => node.laneId === lane.id));
  const connectedSet = computeConnectedSet(visibleEdges, options.selectedNodeId);

  const lines: string[] = [];

  // Header line: title on left, importance-styled summary pills on right
  const stylePill = (pill: DiagramSummaryPill): string => {
    if (pill.emphasis === 'badge') return palette.badge(pill.tone, pill.text);
    if (pill.emphasis === 'strong') return palette.strong(pill.tone, pill.text);
    if (pill.emphasis === 'muted') return palette.dim(pill.text);
    return palette.tone(pill.tone, pill.text);
  };
  const summaryRaw = model.summary.map(p => p.text).join('  ');
  const summaryStyled = model.summary.map(stylePill).join('  ');
  const headerArea = width - 1;
  const styledTitle = model.bannerTone === 'err'
    ? palette.strong('err', model.title)
    : model.bannerTone === 'warn'
      ? palette.strong('warn', model.title)
      : palette.bold(model.title);
  if (summaryRaw && visibleLength(model.title) + 2 + visibleLength(summaryRaw) <= headerArea) {
    const gap = headerArea - visibleLength(model.title) - visibleLength(summaryRaw);
    lines.push(' ' + styledTitle + ' '.repeat(gap) + summaryStyled);
  } else {
    lines.push(' ' + (model.bannerTone === 'err'
      ? palette.strong('err', truncate(model.title, headerArea))
      : model.bannerTone === 'warn'
        ? palette.strong('warn', truncate(model.title, headerArea))
        : palette.bold(truncate(model.title, headerArea))));
    if (summaryRaw) lines.push(' ' + summaryStyled);
  }
  const subtitleText = truncate(model.subtitle, headerArea);
  lines.push(' ' + (model.subtitleTone && model.subtitleTone !== 'muted'
    ? palette.tone(model.subtitleTone, subtitleText)
    : palette.dim(subtitleText)));
  lines.push(' ' + palette.rule(model.bannerTone, '━'.repeat(Math.max(10, headerArea))));

  if (!visibleNodes.length) {
    lines.push('');
    lines.push(' ' + palette.dim(options.hideUnchanged && model.nodes.length
      ? 'No changes in this plan (all resources unchanged).'
      : model.emptyMessage));
    return lines.join('\n');
  }

  const narrow = width < 72;

  if (narrow) {
    const cardWidth = Math.max(30, width - 2);
    for (const lane of visibleLanes) {
      lines.push('');
      lines.push(' ' + palette.lane(lane.label));
      const laneNodes = visibleNodes.filter(node => node.laneId === lane.id);
      for (const node of laneNodes) {
        const highlight = !options.selectedNodeId
          ? 'normal'
          : node.id === options.selectedNodeId
            ? 'selected'
            : connectedSet.has(node.id)
              ? 'connected'
              : 'dim';
        const footerHeight = node.footer ? wrapText(node.footer.text, cardWidth - 4, 2).length : 0;
        const card = renderCard(
          node,
          cardWidth,
          Math.max(1, node.body.length),
          footerHeight,
          undefined,
          highlight,
          palette,
        );
        for (const row of card) lines.push(' ' + row);
      }
    }
  } else {
    const contentStart = 1 + GUTTER_WIDTH;
    const areaWidth = width - contentStart;
    const maxCols = Math.min(4, Math.max(2, Math.floor((areaWidth + CARD_GAP) / (24 + CARD_GAP))));
    const widestLane = Math.max(...visibleLanes.map(lane => visibleNodes.filter(n => n.laneId === lane.id).length));
    const cols = Math.min(maxCols, Math.max(2, widestLane));
    const cardWidth = Math.min(34, Math.max(22, Math.floor((areaWidth - CARD_GAP * (cols - 1)) / cols)));
    const portOffset = Math.floor(cardWidth / 2);

    const chunkedByLane = visibleLanes.map(lane => {
      const laneNodes = visibleNodes.filter(node => node.laneId === lane.id);
      const rows: DiagramNode[][] = [];
      for (let i = 0; i < laneNodes.length; i += cols) {
        rows.push(laneNodes.slice(i, i + cols));
      }
      return { lane, rows };
    });

    lines.push('');
    for (let lIdx = 0; lIdx < chunkedByLane.length; lIdx++) {
      const current = chunkedByLane[lIdx]!;
      const next = chunkedByLane[lIdx + 1];
      const lastRow = current.rows[current.rows.length - 1]!;
      const nextFirstRow = next?.rows[0];

      // Determine edges between current.lastRow and nextFirstRow (either direction)
      const nextRowIds = new Set(nextFirstRow?.map(n => n.id) ?? []);
      const lastRowIds = new Set(lastRow.map(n => n.id));
      const downEdges = visibleEdges.filter(e => lastRowIds.has(e.from) && nextRowIds.has(e.to));
      const upEdges = downEdges.length
        ? []
        : visibleEdges.filter(e => nextRowIds.has(e.from) && lastRowIds.has(e.to));
      const directEdges = downEdges.length ? downEdges : upEdges;
      const edgeDirection: 'down' | 'up' = downEdges.length ? 'down' : 'up';
      const connectedUpperIds = new Set(directEdges.map(e => (edgeDirection === 'down' ? e.from : e.to)));
      const connectedLowerIds = new Set(directEdges.map(e => (edgeDirection === 'down' ? e.to : e.from)));

      for (let rIdx = 0; rIdx < current.rows.length; rIdx++) {
        const rowNodes = current.rows[rIdx]!;
        const isLastRow = rIdx === current.rows.length - 1;
        const bodyHeight = Math.max(1, ...rowNodes.map(n => n.body.length));
        const singleWideIngress = current.lane.id === 'ingress' && rowNodes.length === 1;
        const ingressNeeded = singleWideIngress
          ? Math.max(
            [...rowNodes[0]!.title].length + [...rowNodes[0]!.badge].length + 8,
            ...rowNodes[0]!.body.map(line => [...line.text].length + 4),
          )
          : cardWidth;
        const effectiveCardWidth = singleWideIngress
          ? Math.min(areaWidth, Math.max(cardWidth, ingressNeeded))
          : cardWidth;
        const footerHeight = Math.max(0, ...rowNodes.map(n => (n.footer ? wrapText(n.footer.text, effectiveCardWidth - 4, 2).length : 0)));

        const renderedCards = rowNodes.map(node => {
          const highlight = !options.selectedNodeId
            ? 'normal'
            : node.id === options.selectedNodeId
              ? 'selected'
              : connectedSet.has(node.id)
                ? 'connected'
                : 'dim';
          return renderCard(
            node,
            effectiveCardWidth,
            bodyHeight,
            footerHeight,
            isLastRow && connectedUpperIds.has(node.id) ? portOffset : undefined,
            highlight,
            palette,
          );
        });

        const cardHeight = renderedCards[0]!.length;
        for (let lineIdx = 0; lineIdx < cardHeight; lineIdx++) {
          const gutter = rIdx === 0 && lineIdx === 0
            ? ' ' + palette.lane(padRight(current.lane.label, GUTTER_WIDTH))
            : ' '.repeat(contentStart);
          const rowText = renderedCards.map(card => card[lineIdx]!).join(' '.repeat(CARD_GAP));
          lines.push(gutter + rowText);
        }
        if (!isLastRow) lines.push('');
      }

      if (next && nextFirstRow) {
        if (directEdges.length) {
          const upperCols: number[] = [];
          const lowerCols: number[] = [];
          const hotUpper = new Set<number>();
          const hotLower = new Set<number>();
          lastRow.forEach((node, idx) => {
            if (!connectedUpperIds.has(node.id)) return;
            const col = contentStart + idx * (cardWidth + CARD_GAP) + portOffset;
            upperCols.push(col);
            if (options.selectedNodeId && directEdges.some(e => (e.from === node.id || e.to === node.id) && (e.from === options.selectedNodeId || e.to === options.selectedNodeId))) {
              hotUpper.add(col);
            }
          });
          nextFirstRow.forEach((node, idx) => {
            if (!connectedLowerIds.has(node.id)) return;
            const col = contentStart + idx * (cardWidth + CARD_GAP) + portOffset;
            lowerCols.push(col);
            if (options.selectedNodeId && directEdges.some(e => (e.from === node.id || e.to === node.id) && (e.from === options.selectedNodeId || e.to === options.selectedNodeId))) {
              hotLower.add(col);
            }
          });
          lines.push(...renderConnector(upperCols, lowerCols, hotUpper, hotLower, width, palette, edgeDirection));
        } else {
          lines.push('');
        }
      }
    }
  }

  if (model.notices.length) {
    lines.push('');
    for (const notice of model.notices) {
      const marker = notice.tone === 'err' ? '✗' : notice.tone === 'warn' ? '▲' : '·';
      lines.push(' ' + palette.tone(notice.tone, `${marker} ${notice.text}`));
    }
  }

  return lines.join('\n').trimEnd();
}

export function environmentDiagram(
  spec: ProjectSpec,
  key: string,
  env: EnvironmentSpec,
  options: DiagramRenderOptions = {},
): string {
  const model = buildEnvironmentDiagramModel(spec, key, env, options.live);
  return renderDiagram(model, options);
}

export function planDiagram(report: PlanReport, options: DiagramRenderOptions = {}): string {
  const model = buildPlanDiagramModel(report);
  return renderDiagram(model, options);
}
