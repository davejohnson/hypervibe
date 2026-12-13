import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { gcpReviewPlans } from '../local-review-gcp.js';
import { saveSetupReport, setupPlansDirectory, setupReportChecksum } from '../gcp-setup-report.js';
import { setupDataDigest, recordSetupReviewExecution, reviewDigest } from '../review-authorization.js';
import { OPENTOFU_VERSION } from '../../engine/opentofu/versions.js';
import { configurationDigest } from '../../engine/opentofu/workspace.js';
import { transferSlot } from '../../providers/gcp/tofu/transfer-slot.js';
import { probeActions, probeDigest } from '../transfer-access-probe.js';
import { probeWorkloadDigest } from '../../providers/gcp/gcp-transfer-probe-workload.js';
import { runCli } from '../../../interfaces/cli/run.js';
import { LocalReviewCatalog } from '../local-review-catalog.js';

describe('local review catalog', () => {
  let dir: string, db: Database.Database, id: string;
  const document = { kind: 'hv_plan', scope: 'full', specRevision: 2, environmentName: 'prod', observedFingerprint: null,
    actions: [{ id: 'deploy', type: 'update', verified: true, reason: 'Deploy the reviewed release',
      resource: { kind: 'service', provider: 'gcp', name: 'web' }, metadata: { credential: 'hidden-private-material' } }] };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-review-catalog-'));
    fs.mkdirSync(path.join(dir, 'reports'));
    id = randomUUID();
    db = new Database(path.join(dir, 'hypervibe.db'));
    db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE environments(id TEXT PRIMARY KEY,project_id TEXT,name TEXT);
      CREATE TABLE project_specs(project_id TEXT,revision INTEGER,document TEXT DEFAULT '{}');
      CREATE TABLE runs(id TEXT PRIMARY KEY, project_id TEXT, environment_id TEXT, type TEXT, status TEXT, plan TEXT, created_at TEXT, receipts TEXT DEFAULT '[]');
      INSERT INTO projects VALUES ('p','Example'); INSERT INTO environments VALUES ('e','p','prod');
      INSERT INTO project_specs(project_id,revision) VALUES ('p',2);`);
    db.prepare("INSERT INTO runs VALUES (?,'p','e','plan','succeeded',?,?,'[]')").run(id, JSON.stringify(document), new Date().toISOString());
  });
  afterEach(() => { db.close(); fs.rmSync(dir, {recursive:true,force:true}); });

  it('draws only recorded dependencies and labels proposed changes in a saved plan', async () => {
    const first = { id: 'data', type: 'noop', resource: { kind: 'database', name: 'postgres', provider: 'azure' } };
    const second = { id: 'web', type: 'update', resource: { kind: 'service', name: 'web', provider: 'azure' }, dependsOn: ['data', 'absent'] };
    db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify({ ...document, actions: [first, second] }), id);
    db.prepare('UPDATE project_specs SET document=?').run(JSON.stringify({ environments: { prod: { hosting: { provider: 'azure' } } } }));
    let diagram = '';
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    try {
      expect(await runCli(['diagram', '--plan', id], { io: {
        writeOut: text => { diagram += text; }, writeErr: () => {}, stdinIsTTY: false,
        readStdin: async () => '', confirm: async () => { throw new Error('Unexpected approval prompt'); },
      } })).toBe(0);
    } finally { vi.unstubAllEnvs(); }
    expect(diagram).toContain('Example / prod / Azure');
    expect(diagram).toContain('database postgres');
    expect(diagram).toContain('UNCHANGED');
    expect(diagram).toContain('service web');
    expect(diagram).toContain('UPDATE');
    expect(diagram).toContain('← needs database postgres');
    expect(diagram).not.toContain('absent');
  });

  it('identifies a non-DNS plan using the hosting and site configured in its own environment and revision', () => {
    const environment = { hosting: { provider: 'azure' }, domain: 'PREVIEW.Example.com.',
      domains: [{ domain: 'api.example.com' }] };
    const spec = { environments: { prod: environment, staging: { domain: 'other.example.com' } } };
    db.prepare('UPDATE project_specs SET document=?').run(JSON.stringify(spec));
    db.prepare('INSERT INTO project_specs VALUES (?,?,?)').run('p', 3, JSON.stringify({
      environments: { prod: { hosting: { provider: 'aws' }, domain: 'new.example.com' } },
    }));
    const catalog = new LocalReviewCatalog(dir);
    expect(catalog.get(id)).toMatchObject({ status: 'Historical plan', report: {
      project: 'Example', environment: 'prod', hostingProvider: 'azure', siteHostname: 'preview.example.com',
    } });
    db.prepare('DELETE FROM project_specs WHERE revision=2').run();
    expect(catalog.get(id)?.report).not.toHaveProperty('siteHostname');
    expect(catalog.get(id)?.report).not.toHaveProperty('hostingProvider');
  });

  it('links only a unique configured hostname when there is no primary domain', () => {
    const catalog = new LocalReviewCatalog(dir);
    const environment = (routes: object) => db.prepare('UPDATE project_specs SET document=?').run(JSON.stringify({
      environments: { prod: { hosting: { provider: 'cloudrun' }, ...routes } },
    }));
    environment({ domains: [{ domain: 'one.example.com' }] });
    expect(catalog.get(id)?.report).toHaveProperty('siteHostname', 'one.example.com');
    environment({ edgeDomain: { hostname: 'edge.example.com' } });
    expect(catalog.get(id)?.report).toHaveProperty('siteHostname', 'edge.example.com');
    environment({ domains: [{ domain: 'one.example.com' }], edgeDomain: { hostname: 'two.example.com' } });
    expect(catalog.get(id)?.report).not.toHaveProperty('siteHostname');
    environment({ domain: 'private-user:private-value@invalid.com', domains: [{ domain: 'one.example.com' }] });
    expect(catalog.get(id)?.report).not.toHaveProperty('siteHostname');
    expect(JSON.stringify(catalog.get(id))).not.toContain('private-value');
  });

  it('still opens a saved plan in an old catalog without a spec document', () => {
    const catalog = new LocalReviewCatalog(dir);
    db.exec('ALTER TABLE project_specs DROP COLUMN document');
    const plan = catalog.get(id);
    expect(plan).toMatchObject({ status: 'Awaiting approval', report: { project: 'Example', environment: 'prod' } });
    expect(plan?.report).not.toHaveProperty('siteHostname');
  });

  it('records exact native consent once without creating an apply run and rejects a changed private payload', () => {
    const catalog = new LocalReviewCatalog(dir);
    const item = catalog.get(id)!;
    expect(item.status).toBe('Awaiting approval');
    expect(JSON.stringify(item)).not.toContain('hidden-private-material');
    const digest = item.approval!.digest;
    const approved = catalog.approve(id, digest);
    expect(approved.status).toBe('Approved');
    expect(catalog.approve(id, digest).approval).toEqual(approved.approval);
    expect(db.prepare("SELECT count(*) AS n FROM runs WHERE type='apply'").get()).toEqual({n:0});
    const changed = structuredClone(document);
    changed.actions[0].metadata.credential = 'other-private-value';
    db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify(changed), id);
    expect(() => catalog.approve(id, digest)).toThrow();
    expect(catalog.get(id)?.approval?.approvedAt).toBeUndefined();
  });

  it('reads history from the exact apply run and blocks stale and terminal plans', () => {
    const catalog = new LocalReviewCatalog(dir);
    const digest = catalog.get(id)!.approval!.digest;
    const approvedAt = catalog.approve(id,digest).approval!.approvedAt!;
    db.exec("INSERT INTO project_specs(project_id,revision) VALUES ('p',3)");
    expect(catalog.get(id)?.approval).toBeUndefined();
    expect(catalog.get(id)?.details.join(' ')).toContain(approvedAt);
    expect(() => catalog.approve(id, digest)).toThrow();
    const applyId = randomUUID();
    db.prepare("INSERT INTO runs VALUES (?,'p','e','apply','failed',?,?,'[]')").run(applyId, JSON.stringify({planRunId:id}), new Date().toISOString());
    expect(catalog.get(id)).toMatchObject({status:'Failed'});
    expect(catalog.get(id)?.details.join(' ')).toContain(approvedAt);
    expect(catalog.get(applyId)).toMatchObject({kind:'result',planId:id,status:'Failed'});
    expect(catalog.get(id)?.approval).toBeUndefined();
  });

  it.each(['aws','azure','gcp'])('revalidates the saved %s engine files at submission', provider => {
    const engineId=randomUUID(), configuration={files:{}, resources:{}}, binary=Buffer.from('encrypted plan');
    const state = {provider,projectId:'p',environmentId:'e',partition:'environment'};
    const folder = path.join(dir,'engine',provider,'p','e','environment','plans');
    fs.mkdirSync(folder,{recursive:true});
    const configFile = path.join(folder,engineId+'.config.json');
    fs.writeFileSync(configFile,JSON.stringify(configuration));
    fs.writeFileSync(path.join(folder,engineId+'.tfplan'),binary);
    const segment = {id:'opentofu:'+engineId,engine:'opentofu',addresses:['test.resource'],
      engineVersion:OPENTOFU_VERSION,planDigest:createHash('sha256').update(binary).digest('hex'),configurationDigest:configurationDigest(configuration)};
    const saved = {...document,scope:'infrastructure-engine',engine:{planId:engineId,state},
      actions:[{...document.actions[0],metadata:{engineSegment:segment}}]};
    db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify(saved),id);
    const catalog = new LocalReviewCatalog(dir);
    const digest = catalog.get(id)!.approval!.digest;
    fs.writeFileSync(configFile, JSON.stringify({files:{'changed.tf.json':{}},resources:{}}));
    expect(catalog.get(id)?.approval).toBeUndefined();
    expect(() => catalog.approve(id,digest)).toThrow();
  });

  it('marks a persisted shared-state dns-engine plan awaiting approval instead of review only', () => {
    const engineId = randomUUID(), configuration = { files: {}, resources: {} }, binary = Buffer.from('encrypted dns plan');
    const state = { provider: 'dns-cloudflare', projectId: 'p', environmentId: 'e', partition: 'environment' as const };
    const folder = path.join(dir, 'engine', 'dns-cloudflare', 'p', 'e', 'environment', 'plans');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, engineId + '.config.json'), JSON.stringify(configuration));
    fs.writeFileSync(path.join(folder, engineId + '.tfplan'), binary);
    const baseSegment = { id: 'opentofu:' + engineId, engine: 'opentofu' as const, engineVersion: OPENTOFU_VERSION,
      planDigest: createHash('sha256').update(binary).digest('hex'), configurationDigest: configurationDigest(configuration),
      providerVersions: { 'cloudflare/cloudflare': '5.19.1' }, projectStateDigest: 'c'.repeat(64) };
    const saved = {
      kind: 'hv_plan', scope: 'dns-engine', environmentName: 'prod', specRevision: 2, observedFingerprint: null,
      actions: [{ id: 'dns:cloudflare_dns_record.traffic', type: 'destroy', verified: true, requiresConfirm: true,
        resource: { kind: 'domain', name: 'staging.example.com', provider: 'dns-cloudflare' },
        reason: 'Stop forwarding staging.example.com, step 1 of 2.',
        metadata: { operation: 'dnsEngine', engineSegment: { ...baseSegment, addresses: ['cloudflare_dns_record.traffic'] } } }],
      dns: { descriptor: { version: 1, planId: engineId, segment: baseSegment, state,
        zone: { provider: 'cloudflare', zoneId: 'a'.repeat(32), zoneName: 'example.com', scope: { accountId: 'b'.repeat(32) } },
        owner: 'edge-domain', domain: 'staging.example.com', connectionId: 'conn-1', zoneFingerprint: 'fp-1', payloadEncrypted: 'cipher' } },
    };
    db.prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify(saved), id);
    const catalog = new LocalReviewCatalog(dir);
    expect(catalog.get(id)).toMatchObject({ status: 'Awaiting approval', approval: { digest: expect.any(String) } });
  });

  function savedGoogleSetup(provider?: 'gcp' | 'google-recaptcha') {
    const scope = {projectId:'p',gcpProjectId:'review-project',dataDir:dir,provider};
    const folder = setupPlansDirectory(scope);
    fs.mkdirSync(folder,{recursive:true});
    const planId = 'setup-'+randomUUID(), intent = 'a'.repeat(64), createdAt = new Date().toISOString();
    const binary = Buffer.from('encrypted private fixture');
    const configuration = {files:{},resources:{}}, manifest = {contributions:{}};
    const actions = [{id:'staging-build-access',type:'create',verified:true,
      resource:{kind:'permission', name:'Build access', provider:'gcp'},
      diff:[{field:'google_project_iam_member.build.access',from:'resource absent',to:'access rule added, details not reviewed'}]}];
    const saved = {planId,intent,projectName:'Example',createdAt,configuration,manifest,baseline:setupDataDigest(manifest),
      planned:{ok:true,actions,blockers:[],segment:{id:'opentofu:'+planId,engine:'opentofu',engineVersion:OPENTOFU_VERSION,
        configurationDigest:configurationDigest(configuration),planDigest:createHash('sha256').update(binary).digest('hex')}}};
    fs.writeFileSync(path.join(folder,planId+'.tfplan'),binary);
    fs.writeFileSync(path.join(folder,planId+'.config.json'),JSON.stringify(configuration));
    const intentFile = path.join(folder,'setup-'+intent+'.json');
    fs.writeFileSync(intentFile,JSON.stringify(saved));
    const catalog = new LocalReviewCatalog(dir);
    saveSetupReport(scope,saved);
    const reportFile = path.join(folder,planId+'.report.json');
    const snapshot = fs.readFileSync(reportFile,'utf8');
    return {scope,folder,planId,intentFile,saved,catalog,reportFile,snapshot};
  }

  it.each(['gcp', 'google-recaptcha'] as const)('rechecks the saved %s setup manifest and native plan', provider => {
    const {folder,planId,saved,catalog,reportFile,snapshot} = savedGoogleSetup(provider);
    fs.unlinkSync(reportFile); // Older previews have only the native plan.
    expect(catalog.get(planId)?.status).toBe('Awaiting approval');
    fs.writeFileSync(reportFile,snapshot);
    expect(catalog.get(planId)).toMatchObject({status:'Awaiting approval',report:{actions:[{
      fieldChanges:['Change access from resource absent to access rule added, details not reviewed.'],
    }]}});
    const digest = catalog.get(planId)!.approval!.digest;
    expect(digest).toBe(reviewDigest('setup','p','review-project',planId,saved));
    const baseline = path.join(folder,'../setup-manifest.json');
    fs.writeFileSync(baseline,JSON.stringify({contributions:{later:{}}}));
    expect(catalog.get(planId)?.status).toBe('Historical plan');
    fs.unlinkSync(baseline);
    fs.writeFileSync(path.join(folder,planId+'.tfplan'),'changed');
    expect(catalog.get(planId)?.approval).toBeUndefined();
  });

  it('withholds damaged or changed reports before and after browser approval', () => {
    const {scope,planId,catalog,reportFile,snapshot} = savedGoogleSetup();
    fs.writeFileSync(reportFile,'incomplete');
    expect(catalog.get(planId)?.approval).toBeUndefined();
    const mismatched = JSON.parse(snapshot);
    mismatched.report.actions[0].fieldChanges = ['unverified-private-text'];
    mismatched.checksum = setupReportChecksum(scope.projectId,mismatched.report);
    fs.writeFileSync(reportFile,JSON.stringify(mismatched));
    expect(catalog.get(planId)?.approval).toBeUndefined();
    expect(JSON.stringify(catalog.get(planId))).not.toContain('unverified-private-text');
    fs.writeFileSync(reportFile,snapshot);
    catalog.approve(planId,catalog.get(planId)!.approval!.digest);
    mismatched.report.actions[0].name = 'modified destination';
    mismatched.checksum = setupReportChecksum(scope.projectId,mismatched.report);
    fs.writeFileSync(reportFile,JSON.stringify(mismatched));
    expect(catalog.get(planId)?.previouslyApproved).toBeUndefined();
    expect(catalog.get(planId)?.report).toBeUndefined();
  });

  it('keeps the approved display in its original project when the native setup plan is replaced', () => {
    const oldJournal = new Database(path.join(dir,'local-reviews.sqlite'));
    oldJournal.exec(`CREATE TABLE approvals(planId TEXT,digest TEXT,displayDigest TEXT,approvedAt TEXT,PRIMARY KEY(planId,digest));
      CREATE TABLE setup_history(projectId TEXT,targetId TEXT,planId TEXT,digest TEXT,status TEXT,updatedAt TEXT,PRIMARY KEY(projectId,targetId,planId,digest))`);
    oldJournal.close();
    const {scope,planId,intentFile,catalog,reportFile,snapshot} = savedGoogleSetup();
    const digest = catalog.get(planId)!.approval!.digest;
    const approvedAt = catalog.approve(planId,digest).approval!.approvedAt!;
    fs.unlinkSync(intentFile);
    expect(catalog.get(planId)?.details.join(' ')).toContain(approvedAt);
    expect(catalog.get(planId)?.report?.actions[0]?.fieldChanges).toEqual(JSON.parse(snapshot).report.actions[0].fieldChanges);
    const otherScope = { ...scope, projectId:'another-owner' };
    const otherFolder = setupPlansDirectory(otherScope);
    fs.mkdirSync(otherFolder,{recursive:true});
    const movedReport = path.join(otherFolder,planId+'.report.json');
    const copy = JSON.parse(snapshot);
    copy.projectId = otherScope.projectId;
    copy.checksum = setupReportChecksum(otherScope.projectId,copy.report);
    fs.writeFileSync(movedReport,JSON.stringify(copy));
    fs.unlinkSync(reportFile);
    expect(catalog.get(planId)?.previouslyApproved).toBeUndefined();
    fs.unlinkSync(movedReport);
    fs.writeFileSync(reportFile,snapshot);
    const archive = JSON.parse(fs.readFileSync(reportFile,'utf8'));
    archive.report.credential = 'hidden-private-material';
    archive.checksum = setupReportChecksum('p',archive.report);
    fs.writeFileSync(reportFile,JSON.stringify(archive));
    expect(JSON.stringify(catalog.get(planId))).not.toContain('hidden-private-material');
    recordSetupReviewExecution(dir,'p','review-project',planId,digest,'failed');
    archive.report.actions[0].name = 'different display';
    archive.checksum = setupReportChecksum('p',archive.report);
    fs.writeFileSync(reportFile,JSON.stringify(archive));
    expect(catalog.get(planId)?.report).toBeUndefined();
    fs.writeFileSync(reportFile,snapshot);
    expect(catalog.get(planId)).toMatchObject({status:'Failed'});
    expect(catalog.get(planId)?.approval).toBeUndefined();
  });

  it.each(['failed', 'running'] as const)('keeps the %s setup attempt visible when a later check verifies it was applied', status => {
    const scope = {projectId:'p',gcpProjectId:'review-project',dataDir:dir};
    const planId = 'setup-'+randomUUID();
    saveSetupReport(scope, {planId, projectName:'Example', setupPurpose:'railway-bucket-copy', configuration:{}, planned:{actions:document.actions}});
    const attempt = {projectId:scope.projectId,targetId:scope.gcpProjectId,planId,digest:'1'.repeat(64),status,
      updatedAt:'2026-11-01T02:00:00Z',verification:{verifiedAt:'2026-11-01T03:00:00Z',jobUid:randomUUID()}};
    const reportFile = path.join(setupPlansDirectory(scope),planId+'.report.json');
    const snapshot = JSON.parse(fs.readFileSync(reportFile,'utf8'));
    const approvals = [{planId,digest:attempt.digest,displayDigest:setupDataDigest(snapshot.report),approvedAt:'2026-11-01T01:00:00Z'}];
    const history = {setups:[attempt],approvals};
    const [item] = gcpReviewPlans(dir, history, planId);
    expect(item).toMatchObject({ status:'Applied',previouslyApproved:true });
    expect(item?.approval).toBeUndefined();
    const details = item!.details.join(' ');
    expect(details).toContain(status);
    expect(details).toContain(attempt.updatedAt);
    expect(details).toContain(attempt.verification.verifiedAt);
    expect(details).toContain('idle');
    snapshot.report.actions[0].name = 'different destination';
    snapshot.checksum = setupReportChecksum(scope.projectId,snapshot.report);
    fs.writeFileSync(reportFile,JSON.stringify(snapshot));
    const [changed] = gcpReviewPlans(dir, history, planId);
    expect(changed?.status).toBe('Review unavailable');
    expect(changed?.previouslyApproved).toBeUndefined();
    expect(changed?.report).toBeUndefined();
  });

  it('uses the saved confirmation receipt only for the matching historical setup and never to authorize execution', () => {
    const scope = {projectId:'p',gcpProjectId:'review-project',dataDir:dir}, planId='setup-'+randomUUID();
    const folder = setupPlansDirectory(scope);
    fs.mkdirSync(folder,{recursive:true});
    const source = {planId,planned:{actions:document.actions},configuration:{},projectName:'Example'};
    saveSetupReport(scope,source);
    const catalog = new LocalReviewCatalog(dir), receipt=path.join(dir,'reports','setup-result.json');
    const data = {planId,success:true,mode:'confirm',project:{id:'unrelated'},actions:document.actions};
    fs.writeFileSync(receipt,JSON.stringify({ok:true,data}));
    expect(catalog.get(planId)?.status).toBe('Historical plan');
    data.project.id = 'p';
    fs.writeFileSync(receipt,JSON.stringify({ok:true,data}));
    expect(catalog.get(planId)?.status).toBe('Applied (saved receipt)');
    expect(catalog.get(planId)?.approval).toBeUndefined();
    expect(fs.existsSync(path.join(dir,'local-reviews.sqlite'))).toBe(false);
  });

  it('links verified probe journal outcomes, preserves approval through failure, and keeps private probe material out of both views', () => {
    const target = {projectId:'review-project',targetRegion:'us-central1',sourceEnvironmentId:'s',sourceRailwayProjectId:'source',
      sourceRailwayEnvironmentId:'e',targetEnvironmentId:'t'};
    const scope = {target,targetEnvironmentName:'prod',projectNumber:'1234',runtimeEmail:'app@example.com',
      runtimeUniqueId:'123',bucket:'test-files',bucketTimeCreated:'2026-01-01T00:00:00Z',copyUniqueId:'456',secretCreateTime:'2026-01-01T00:00:00Z'};
    const folder = setupPlansDirectory({projectId:'p',gcpProjectId:target.projectId,dataDir:dir});
    fs.mkdirSync(folder,{recursive:true});
    const planId = 'probe-'+randomUUID(), probe = {planId,fileOnly:true,createdAt:new Date().toISOString(),projectId:'p',
      projectName:'Example',sourceName:'source',deployEmail:'deploy@example.com',scope,evidenceDigest:'metadata',
      inventoryDigest:'inventory',softDeleteSeconds:604800,workloadDigest:probeWorkloadDigest,objectName:'test.txt'};
    const plan = JSON.stringify({...probe,actions:probeActions(probe)});
    const probes = new Database(path.join(folder,'access-probes.sqlite'));
    try {
      probes.exec('CREATE TABLE probes (id TEXT PRIMARY KEY,slot TEXT,plan TEXT,run TEXT,digest TEXT)');
      const ready = JSON.stringify({status:'ready'});
      probes.prepare('INSERT INTO probes VALUES (?,?,?,?,?)').run(planId,transferSlot(target).secretId,plan,ready,probeDigest([plan,ready]));
      const catalog = new LocalReviewCatalog(dir);
      const digest = catalog.get(planId)!.approval!.digest;
      const approvedAt = catalog.approve(planId,digest).approval!.approvedAt!;
      const corruptedId = 'probe-'+randomUUID();
      probes.prepare('INSERT INTO probes VALUES (?,?,?,?,?)').run(corruptedId,transferSlot(target).secretId,plan,'{}','bad-checksum');
      expect(catalog.list().find(item => item.id === id)?.status).toBe('Awaiting approval');
      expect(catalog.get(planId)?.approval).toBeUndefined();
      probes.prepare('DELETE FROM probes WHERE id=?').run(corruptedId);
      const failed = JSON.stringify({status:'failed',finishedAt:new Date().toISOString(),marker:'hidden-private-material',operatorReadVerified:true});
      probes.prepare('UPDATE probes SET run=?,digest=?').run(failed,probeDigest([plan,failed]));
      const reviewed = catalog.get(planId)!;
      expect(reviewed.details.join(' ')).toContain(approvedAt);
      expect(reviewed.details).toContain('Approved for this access check.');
      expect(reviewed.status).toBe('Failed');
      expect(reviewed.approval).toBeUndefined();
      expect(catalog.get(planId+'-result')).toMatchObject({kind:'result',status:'Failed',planId});
      expect(JSON.stringify(catalog.list())).not.toContain('hidden-private-material');
    } finally { probes.close(); }
  });

  it('projects failed command envelopes and migration results without treating either as consent', () => {
    const reports = path.join(dir,'reports'), migration = randomUUID(), catalog = new LocalReviewCatalog(dir);
    fs.writeFileSync(path.join(reports,'failed-result.json'),JSON.stringify({ok:false,error:{message:'hidden-private-material',
      details:{planId:id,operatorReadVerified:true,fileEvidence:{outcome:'readable',media:{status:200,classification:'readable'}}}}}));
    expect(catalog.get('failed-result')).toMatchObject({status:'Reported failure',planId:id});
    expect(catalog.get('failed-result')?.details.join(' ')).toContain('HTTP 200');
    expect(catalog.get(id)?.status).toBe('Awaiting approval');
    const comparison = {kind:'migration-verification',sourceEnvironment:'production',targetEnvironment:'target',
      outcome:'verified',tables:5,rows:'761',checkedBuckets:2,matchedBuckets:2,token:'hidden-private-material'};
    db.prepare("INSERT INTO runs VALUES (?, 'p','e','migration-verification','succeeded',?,?,'[]')").run(migration,JSON.stringify(comparison),new Date().toISOString());
    expect(catalog.get(migration)).toMatchObject({kind:'result',status:'Verified'});
    expect(catalog.get(migration)?.details.join(' ')).toContain('761');
    expect(JSON.stringify(catalog.list())).not.toContain('hidden-private-material');
  });

  it('opens named reports only through a verified native identity and projects receipt fields', () => {
    const reports = path.join(dir,'reports');
    fs.writeFileSync(path.join(reports,'web-deploy.html'), '<div><dt>Plan ID</dt><dd>'+id+'</dd></div><script>hidden-private-material</script>');
    fs.writeFileSync(path.join(reports,'web-result.json'), JSON.stringify({ok:true,data:{success:true,mode:'confirm',planId:id,
      operatorReadVerified:true, fileEvidence:{outcome:'denied',media:{status:403,classification:'permission-denied'}},
      message:'hidden-private-material',token:'hidden-private-material'}}));
    fs.symlinkSync(path.join(reports,'web-result.json'),path.join(reports,'outsider-result.json'));
    fs.writeFileSync(path.join(reports,'settings.json'), '{"token":"hidden-private-material"}');
    const catalog = new LocalReviewCatalog(dir);
    expect(catalog.get('web-deploy.html')?.id).toBe(id);
    const result = catalog.get('web-result.json');
    expect(result).toMatchObject({kind:'result',planId:id});
    expect(result?.details.join(' ')).toMatch(/403/);
    expect(result?.approval).toBeUndefined();
    expect(JSON.stringify(catalog.list())).not.toContain('hidden-private-material');
    expect(catalog.get('outsider-result.json')).toBeUndefined();
    expect(catalog.get('settings.json')).toBeUndefined();
    expect(catalog.get('../hypervibe.db')).toBeUndefined();
    expect(catalog.get(id)?.status).toBe('Awaiting approval');
  });
});
