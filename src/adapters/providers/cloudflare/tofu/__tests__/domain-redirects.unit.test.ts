import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildManagedRedirectRule,
  domainRedirectsConfiguration,
  domainRedirectsState,
  REDIRECT_ORIGIN_AAAA,
  redirectDnsAddress,
  redirectRuleRef,
  reviewDomainRedirectsPlan,
  rulesetAddress,
  type DomainRedirectsIntent,
} from '../domain-redirects.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../../../dns/tofu/provider-pins.js';

const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const envId = 'env-prod-123';
const providerName = 'registry.opentofu.org/cloudflare/cloudflare';

function baseIntent(overrides: Partial<DomainRedirectsIntent> = {}): DomainRedirectsIntent {
  return {
    accountId,
    zoneId,
    zoneName: 'usebillforge.com',
    environmentId: envId,
    redirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301 }],
    preservedRules: [],
    ruleset: { stage: 'create', name: 'default', description: 'Managed by Hypervibe hostname redirects' },
    ...overrides,
  };
}

describe('Cloudflare domain redirects OpenTofu configuration', () => {
  it('builds a proxied AAAA 100:: DNS record and zone http_request_dynamic_redirect ruleset', () => {
    const config = domainRedirectsConfiguration(baseIntent());
    const tf = config.files['domain-redirects.tf.json'] as {
      resource: Record<string, Record<string, Record<string, unknown>>>;
      import?: Array<{ to: string; id: string }>;
    };
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    const dnsKey = dnsAddr.split('.')[1]!;

    expect(tf.resource.cloudflare_dns_record[dnsKey]).toEqual({
      zone_id: zoneId,
      name: 'www.usebillforge.com',
      type: 'AAAA',
      content: REDIRECT_ORIGIN_AAAA,
      ttl: 1,
      proxied: true,
      comment: 'Managed by Hypervibe: redirect www.usebillforge.com to https://usebillforge.com',
    });
    expect(tf.resource.cloudflare_ruleset.redirects).toEqual({
      zone_id: zoneId,
      name: 'default',
      description: 'Managed by Hypervibe hostname redirects',
      kind: 'zone',
      phase: 'http_request_dynamic_redirect',
      rules: [
        {
          ref: redirectRuleRef(envId, 'www.usebillforge.com'),
          description: 'Hypervibe redirect www.usebillforge.com to https://usebillforge.com',
          enabled: true,
          expression: '(http.host eq "www.usebillforge.com")',
          action: 'redirect',
          action_parameters: {
            from_value: {
              status_code: 301,
              preserve_query_string: true,
              target_url: {
                expression: 'concat("https://usebillforge.com", http.request.uri.path)',
              },
            },
          },
        },
      ],
    });
    expect(tf.import).toBeUndefined();
    expect(Object.keys(config.resources).sort()).toEqual([dnsAddr, rulesetAddress].sort());
  });

  it('adopts an existing ruleset, preserves non-Hypervibe rules first, escapes interpolations, and sets prevent_destroy', () => {
    const intent = baseIntent({
      preservedRules: [{
        ref: 'custom_legacy',
        description: 'Legacy ${var} %{expr}',
        enabled: true,
        expression: '(http.host eq "old.usebillforge.com")',
        action: 'redirect',
        action_parameters: {
          from_value: {
            status_code: 302,
            preserve_query_string: true,
            target_url: { value: 'https://usebillforge.com/legacy' },
          },
        },
      }],
      ruleset: { stage: 'adopt', id: 'c'.repeat(32), name: 'default' },
    });
    const config = domainRedirectsConfiguration(intent);
    const tf = config.files['domain-redirects.tf.json'] as {
      resource: Record<string, Record<string, Record<string, unknown>>>;
      import?: Array<{ to: string; id: string }>;
    };
    const ruleset = tf.resource.cloudflare_ruleset.redirects!;
    expect(ruleset.lifecycle).toEqual({ prevent_destroy: true });
    expect((ruleset.rules as Array<Record<string, unknown>>)[0]!.description).toBe('Legacy $${var} %%{expr}');
    expect((ruleset.rules as Array<Record<string, unknown>>)).toHaveLength(2);
    expect(tf.import).toEqual([{ to: rulesetAddress, id: `zones/${zoneId}/${'c'.repeat(32)}` }]);
    expect(config.imports).toEqual({ [rulesetAddress]: `zones/${zoneId}/${'c'.repeat(32)}` });
  });

  it('registers retired DNS and ruleset addresses in resources for reviewed deletion', () => {
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    const config = domainRedirectsConfiguration(baseIntent({
      redirects: [],
      retiredDns: [{ address: dnsAddr, name: 'www.usebillforge.com', id: 'rec-1' }],
      retireRuleset: true,
      ruleset: { stage: 'absent', name: 'default' },
    }));
    const tf = config.files['domain-redirects.tf.json'] as { resource?: unknown };
    expect(tf.resource).toBeUndefined();
    expect(Object.keys(config.resources).sort()).toEqual([dnsAddr, rulesetAddress].sort());
  });

  it('rejects state belonging to another zone or containing unexpected resource types', () => {
    expect(() => domainRedirectsState({
      values: {
        root_module: {
          resources: [{
            address: redirectDnsAddress('www.usebillforge.com'),
            mode: 'managed',
            type: 'cloudflare_dns_record',
            provider_name: providerName,
            values: { id: 'rec-1', zone_id: 'f'.repeat(32), name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA },
          }],
        },
      },
    }, zoneId)).toThrow(/different zone/i);

    expect(() => domainRedirectsState({
      values: {
        root_module: {
          resources: [{
            address: 'cloudflare_zone.other',
            mode: 'managed',
            type: 'cloudflare_zone',
            provider_name: providerName,
            values: { id: 'z-1', zone_id: zoneId },
          }],
        },
      },
    }, zoneId)).toThrow(/unexpected resource type/i);
  });

  it.each([['delete', 'create'], ['update']])('protects a repurposed DNS ID on a retained route during %s', (...ops) => {
    const retired = 'old.usebillforge.com';
    const from = 'www.usebillforge.com';
    const record = { id: 'rec-1', name: 'sales.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true };
    const intent = baseIntent({
      retiredDns: [{ address: redirectDnsAddress(retired), name: retired, id: 'rec-2' }],
      observed: { dnsRecords: [record] },
    });
    const before = { ...record, zone_id: zoneId };
    const plan = { resource_changes: [{
      address: redirectDnsAddress(from), mode: 'managed', type: 'cloudflare_dns_record', provider_name: providerName,
      change: { actions: ops, before, after: { ...before, name: from } },
    }] };
    expect(reviewDomainRedirectsPlan(plan, intent).ok).toBe(false);
  });

  it('reviews planned changes and rejects tampered DNS targets, mutated preserved rules, and ruleset replacement', () => {
    const preserved = {
      ref: 'custom_rule',
      description: 'Keep me',
      enabled: true,
      expression: '(http.host eq "old.usebillforge.com")',
      action: 'redirect',
      action_parameters: {
        from_value: {
          status_code: 302,
          preserve_query_string: true,
          target_url: { value: 'https://usebillforge.com/old' },
        },
      },
    };
    const intent = baseIntent({
      preservedRules: [preserved],
      ruleset: { stage: 'adopt', id: 'd'.repeat(32), name: 'default' },
    });
    const managedRule = buildManagedRedirectRule(envId, intent.redirects[0]!);
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    const validPlan = {
      errored: false,
      resource_changes: [
        {
          address: dnsAddr,
          mode: 'managed',
          type: 'cloudflare_dns_record',
          provider_name: providerName,
          change: {
            actions: ['create'],
            before: null,
            after: {
              zone_id: zoneId,
              name: 'www.usebillforge.com',
              type: 'AAAA',
              content: REDIRECT_ORIGIN_AAAA,
              proxied: true,
            },
          },
        },
        {
          address: rulesetAddress,
          mode: 'managed',
          type: 'cloudflare_ruleset',
          provider_name: providerName,
          change: {
            actions: ['update'],
            before: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [preserved] },
            after: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [preserved, managedRule] },
            importing: { id: `zones/${zoneId}/${'d'.repeat(32)}` },
          },
        },
      ],
    };

    const ok = reviewDomainRedirectsPlan(validPlan, intent);
    expect(ok.ok).toBe(true);
    expect(ok.hasChanges).toBe(true);
    expect(ok.addresses).toEqual([dnsAddr, rulesetAddress]);

    // Tampered DNS proxied=false is rejected.
    const unproxied = structuredClone(validPlan);
    unproxied.resource_changes[0]!.change.after.proxied = false;
    expect(reviewDomainRedirectsPlan(unproxied, intent).ok).toBe(false);

    // Tampered preserved rule is rejected.
    const alteredPreserved = structuredClone(validPlan);
    (alteredPreserved.resource_changes[1]!.change.after.rules![0] as Record<string, unknown>).expression = '(http.host eq "evil.com")';
    expect(reviewDomainRedirectsPlan(alteredPreserved, intent).ok).toBe(false);

    // Tampered managed rule target is rejected.
    const alteredManaged = structuredClone(validPlan);
    (alteredManaged.resource_changes[1]!.change.after.rules![1] as { action_parameters: { from_value: { status_code: number } } })
      .action_parameters.from_value.status_code = 302;
    expect(reviewDomainRedirectsPlan(alteredManaged, intent).ok).toBe(false);

    // Ruleset delete+create replacement is rejected.
    const replaceRuleset = structuredClone(validPlan);
    replaceRuleset.resource_changes[1]!.change.actions = ['delete', 'create'];
    expect(reviewDomainRedirectsPlan(replaceRuleset, intent).ok).toBe(false);

    // Wrong import ID is rejected.
    const wrongImport = structuredClone(validPlan);
    wrongImport.resource_changes[1]!.change.importing = { id: `zones/${zoneId}/${'e'.repeat(32)}` };
    expect(reviewDomainRedirectsPlan(wrongImport, intent).ok).toBe(false);

    // OpenTofu show -json populates unset optional nested attributes as null (e.g. target_url.value: null).
    const withNullSiblings = structuredClone(validPlan);
    (withNullSiblings.resource_changes[1]!.change.after.rules![0] as Record<string, unknown>).action_parameters = {
      cache: null,
      from_list: null,
      from_value: {
        status_code: 302,
        preserve_query_string: true,
        target_url: { value: 'https://usebillforge.com/old', expression: null },
      },
    };
    (withNullSiblings.resource_changes[1]!.change.after.rules![1] as Record<string, unknown>).action_parameters = {
      cache: null,
      from_list: null,
      from_value: {
        status_code: 301,
        preserve_query_string: true,
        target_url: {
          expression: 'concat("https://usebillforge.com", http.request.uri.path)',
          value: null,
        },
      },
    };
    expect(reviewDomainRedirectsPlan(withNullSiblings, intent).ok).toBe(true);

    // Adding an unexpected non-null sibling attribute (e.g. target_url.value) is still rejected.
    const tamperedSibling = structuredClone(withNullSiblings);
    (tamperedSibling.resource_changes[1]!.change.after.rules![1] as { action_parameters: { from_value: { target_url: Record<string, unknown> } } })
      .action_parameters.from_value.target_url.value = 'https://evil.example';
    expect(reviewDomainRedirectsPlan(tamperedSibling, intent).ok).toBe(false);
  });

  const cachedTofuBin = path.join(homedir(), '.hypervibe', 'engine', 'bin', '1.13.9', 'tofu');
  const cachedPlugins = path.join(homedir(), '.hypervibe', 'engine', 'plugins');
  const hasLocalPlugin = existsSync(cachedTofuBin) && existsSync(path.join(cachedPlugins, 'registry.opentofu.org', 'cloudflare', 'cloudflare'));

  it.skipIf(!hasLocalPlugin)('passes real OpenTofu validate against the pinned cloudflare 5.19.1 provider schema', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hv-domain-redirects-validate-'));
    try {
      const config = domainRedirectsConfiguration(baseIntent({
        preservedRules: [{
          ref: 'existing_rule',
          description: 'User rule',
          enabled: true,
          expression: '(http.host eq "legacy.usebillforge.com")',
          action: 'redirect',
          action_parameters: {
            from_value: {
              status_code: 302,
              preserve_query_string: true,
              target_url: { value: 'https://usebillforge.com/legacy' },
            },
          },
        }],
        ruleset: { stage: 'adopt', id: 'c'.repeat(32), name: 'default' },
      }));
      const cloudflareReq = DNS_PROVIDER_REQUIREMENTS.cloudflare!;
      writeFileSync(path.join(dir, 'versions.tf.json'), JSON.stringify({
        terraform: {
          required_providers: {
            cloudflare: { source: cloudflareReq.source, version: cloudflareReq.version },
          },
        },
      }));
      writeFileSync(path.join(dir, 'domain-redirects.tf.json'), JSON.stringify(config.files['domain-redirects.tf.json']));
      execFileSync(cachedTofuBin, ['init', `-plugin-dir=${cachedPlugins}`, '-input=false', '-backend=false'], { cwd: dir, stdio: 'pipe' });
      const validated = JSON.parse(execFileSync(cachedTofuBin, ['validate', '-json'], { cwd: dir, encoding: 'utf8' })) as { valid: boolean };
      expect(validated.valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
