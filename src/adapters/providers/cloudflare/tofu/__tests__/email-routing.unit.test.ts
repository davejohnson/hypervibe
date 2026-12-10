import { describe, expect, it } from 'vitest';
import {
  emailRoutingCatchAllAddress,
  emailRoutingConfiguration,
  emailRoutingDestinationAddress,
  emailRoutingDnsAddress,
  emailRoutingRuleAddress,
  emailRoutingState,
  reviewEmailRoutingPlan,
  type EmailRoutingIntent,
} from '../email-routing.js';

const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const providerName = 'registry.opentofu.org/cloudflare/cloudflare';

function baseIntent(overrides: Partial<EmailRoutingIntent> = {}): EmailRoutingIntent {
  return {
    accountId,
    zoneId,
    domain: 'example.com',
    dns: { stage: 'create' },
    destinations: [{ email: 'owner@example.net', stage: 'create' }],
    rules: [],
    retiredRules: [],
    ...overrides,
  };
}

describe('Cloudflare Email Routing OpenTofu configuration', () => {
  it('omits no_refresh name on cloudflare_email_routing_dns and protects DNS and destinations with prevent_destroy', () => {
    const config = emailRoutingConfiguration(baseIntent());
    const file = config.files['email-routing.tf.json'] as {
      resource: Record<string, Record<string, Record<string, unknown>>>;
    };
    expect(file.resource.cloudflare_email_routing_dns.zone).toEqual({
      zone_id: zoneId,
      lifecycle: { prevent_destroy: true },
    });
    const destKey = emailRoutingDestinationAddress('owner@example.net').split('.')[1]!;
    expect(file.resource.cloudflare_email_routing_address[destKey]).toEqual({
      account_id: accountId,
      email: 'owner@example.net',
      lifecycle: { prevent_destroy: true },
    });
  });

  it('rejects non-32-hex Cloudflare zone or account identities', () => {
    expect(() => emailRoutingConfiguration(baseIntent({ zoneId: 'not-a-zone-id' }))).toThrow();
    expect(() => emailRoutingConfiguration(baseIntent({ accountId: 'not-an-account' }))).toThrow();
  });

  it('escapes template interpolation sequences in rule names and addresses', () => {
    const intent = baseIntent({
      dns: { stage: 'manage' },
      destinations: [{ email: 'owner@example.net', stage: 'manage', addressId: 'addr-1' }],
      rules: [{
        alias: 'support@example.com',
        destination: 'owner@example.net',
        stage: 'create',
        name: 'Forward ${bad} %{expr}',
        priority: 0,
      }],
    });
    const config = emailRoutingConfiguration(intent);
    const file = config.files['email-routing.tf.json'] as {
      resource: Record<string, Record<string, Record<string, unknown>>>;
    };
    const key = emailRoutingRuleAddress('support@example.com').split('.')[1]!;
    expect(file.resource.cloudflare_email_routing_rule[key]!.name).toBe('Forward $${bad} %%{expr}');
  });

  it('rejects state belonging to a different zone or account', () => {
    const wrongZone = {
      values: {
        root_module: {
          resources: [{
            address: emailRoutingDnsAddress,
            mode: 'managed',
            type: 'cloudflare_email_routing_dns',
            provider_name: providerName,
            values: { zone_id: 'c'.repeat(32) },
          }],
        },
      },
    };
    expect(() => emailRoutingState(wrongZone, zoneId, accountId)).toThrow(/different zone/i);

    const wrongAccount = {
      values: {
        root_module: {
          resources: [{
            address: emailRoutingDestinationAddress('owner@example.net'),
            mode: 'managed',
            type: 'cloudflare_email_routing_address',
            provider_name: providerName,
            values: { id: 'addr-1', account_id: 'd'.repeat(32), email: 'owner@example.net' },
          }],
        },
      },
    };
    expect(() => emailRoutingState(wrongAccount, zoneId, accountId)).toThrow(/different account/i);
  });

  it('rejects replace plans, unexpected deletes, and mismatched import identities in reviewEmailRoutingPlan', () => {
    const intent = baseIntent({
      dns: { stage: 'adopt' },
      destinations: [{ email: 'owner@example.net', stage: 'adopt', addressId: 'addr-1' }],
      catchAll: { action: 'drop', stage: 'adopt', name: 'Catch-all drop', needsUpdate: false },
    });
    const destAddr = emailRoutingDestinationAddress('owner@example.net');
    const validShown = {
      errored: false,
      resource_changes: [
        {
          address: emailRoutingDnsAddress,
          mode: 'managed',
          type: 'cloudflare_email_routing_dns',
          provider_name: providerName,
          change: { actions: ['no-op'], before: { zone_id: zoneId }, after: { zone_id: zoneId }, importing: { id: zoneId } },
        },
        {
          address: destAddr,
          mode: 'managed',
          type: 'cloudflare_email_routing_address',
          provider_name: providerName,
          change: {
            actions: ['no-op'],
            before: { account_id: accountId, email: 'owner@example.net' },
            after: { account_id: accountId, email: 'owner@example.net' },
            importing: { id: `${accountId}/addr-1` },
          },
        },
        {
          address: emailRoutingCatchAllAddress,
          mode: 'managed',
          type: 'cloudflare_email_routing_catch_all',
          provider_name: providerName,
          change: {
            actions: ['no-op'],
            before: { zone_id: zoneId, enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'drop', value: null }] },
            after: { zone_id: zoneId, enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'drop', value: null }] },
            importing: { id: zoneId },
          },
        },
      ],
    };

    expect(reviewEmailRoutingPlan(validShown, intent)).toBe(true);

    // Reject a replace (['delete', 'create'])
    const replaceShown = structuredClone(validShown);
    replaceShown.resource_changes[1]!.change.actions = ['delete', 'create'];
    expect(reviewEmailRoutingPlan(replaceShown, intent)).toBe(false);

    // Reject wrong import ID
    const wrongImport = structuredClone(validShown);
    wrongImport.resource_changes[1]!.change.importing = { id: `${accountId}/addr-other` };
    expect(reviewEmailRoutingPlan(wrongImport, intent)).toBe(false);

    // Reject unrequested mutation during pure adopt
    const unexpectedUpdate = structuredClone(validShown);
    unexpectedUpdate.resource_changes[2]!.change.actions = ['update'];
    expect(reviewEmailRoutingPlan(unexpectedUpdate, intent)).toBe(false);

    // Reject unrequested mutation on stage === 'manage' when needsUpdate is false
    const manageIntent = baseIntent({
      dns: { stage: 'manage' },
      destinations: [{ email: 'Owner@Example.net', stage: 'manage', addressId: 'addr-1' }],
      rules: [{
        alias: 'support@example.com',
        destination: 'owner@example.net',
        stage: 'manage',
        ruleId: 'rule-1',
        name: '',
        priority: 0,
        needsUpdate: false,
      }],
      catchAll: { action: 'drop', stage: 'manage', name: '', needsUpdate: false },
    });
    const manageShown = {
      errored: false,
      resource_changes: [
        {
          address: emailRoutingDnsAddress,
          mode: 'managed',
          type: 'cloudflare_email_routing_dns',
          provider_name: providerName,
          change: { actions: ['no-op'], before: { zone_id: zoneId }, after: { zone_id: zoneId } },
        },
        {
          address: emailRoutingDestinationAddress('Owner@Example.net'),
          mode: 'managed',
          type: 'cloudflare_email_routing_address',
          provider_name: providerName,
          change: {
            actions: ['no-op'],
            before: { account_id: accountId, email: 'Owner@Example.net' },
            after: { account_id: accountId, email: 'Owner@Example.net' },
          },
        },
        {
          address: emailRoutingRuleAddress('support@example.com'),
          mode: 'managed',
          type: 'cloudflare_email_routing_rule',
          provider_name: providerName,
          change: {
            actions: ['update'],
            before: { id: 'rule-1', zone_id: zoneId },
            after: {
              zone_id: zoneId,
              enabled: true,
              matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
              actions: [{ type: 'forward', value: ['owner@example.net'] }],
            },
          },
        },
        {
          address: emailRoutingCatchAllAddress,
          mode: 'managed',
          type: 'cloudflare_email_routing_catch_all',
          provider_name: providerName,
          change: {
            actions: ['no-op'],
            before: { zone_id: zoneId, enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'drop', value: null }] },
            after: { zone_id: zoneId, enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'drop', value: null }] },
          },
        },
      ],
    };
    expect(reviewEmailRoutingPlan(manageShown, manageIntent)).toBe(false);
    manageShown.resource_changes[2]!.change.actions = ['no-op'];
    expect(reviewEmailRoutingPlan(manageShown, manageIntent)).toBe(true);
  });
});
