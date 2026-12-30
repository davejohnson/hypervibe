import { z } from 'zod';
import {
  registerDynamicSecretManagerScheme,
  unregisterDynamicSecretManagerScheme,
  type SecretManagerProvider,
  type ISecretManagerAdapter,
} from '../ports/secretmanager.port.js';
import { collectSecretStrings, redactExactValues } from '../../utils/redact-exact-values.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';

export interface SecretManagerMetadata {
  name: SecretManagerProvider;
  displayName: string;
  credentialsSchema: z.ZodTypeAny;
  credentials?: {
    defaultScalarKey?: string;
    supportsNativeCliAuth?: boolean;
  };
}

export interface RegisteredSecretManager {
  metadata: SecretManagerMetadata;
  /** Optional liveness predicate checked on every lookup; returning false evicts stale plugin registrations. */
  isActive?: () => boolean;
  factory: (credentials: unknown) => ISecretManagerAdapter;
}

/**
 * Central registry for secret manager adapters.
 * Providers self-register at module load time; plugins register/unregister dynamically.
 */
class SecretManagerRegistry {
  private providers = new Map<SecretManagerProvider, RegisteredSecretManager>();

  private activeEntry(name: string): RegisteredSecretManager | undefined {
    const key = name as SecretManagerProvider;
    const entry = this.providers.get(key);
    if (!entry) return undefined;
    if (entry.isActive && !entry.isActive()) {
      this.providers.delete(key);
      unregisterDynamicSecretManagerScheme(key);
      return undefined;
    }
    return entry;
  }

  /**
   * Register a secret manager adapter
   */
  register(provider: RegisteredSecretManager): void {
    this.providers.set(provider.metadata.name, provider);
    registerDynamicSecretManagerScheme(provider.metadata.name, provider.isActive);
  }

  /**
   * Unregister a secret manager adapter (used for plugin unload/rollback)
   */
  unregister(name: string): boolean {
    const deleted = this.providers.delete(name as SecretManagerProvider);
    unregisterDynamicSecretManagerScheme(name);
    return deleted;
  }

  /**
   * Get a secret manager by name
   */
  get(name: SecretManagerProvider | string): RegisteredSecretManager | undefined {
    return this.activeEntry(name);
  }

  /**
   * Get all registered provider names
   */
  names(): SecretManagerProvider[] {
    return this.all().map((entry) => entry.metadata.name);
  }

  /**
   * Get all registered providers
   */
  all(): RegisteredSecretManager[] {
    const active: RegisteredSecretManager[] = [];
    for (const key of [...this.providers.keys()]) {
      const entry = this.activeEntry(key);
      if (entry) active.push(entry);
    }
    return active;
  }

  /**
   * Check if a provider is registered
   */
  has(name: string): boolean {
    return this.activeEntry(name) !== undefined;
  }

  /**
   * Validate credentials against a provider's schema
   */
  validateCredentials(
    name: string,
    creds: unknown
  ): { success: boolean; error?: string; data?: unknown } {
    const provider = this.activeEntry(name);
    if (!provider) {
      return { success: false, error: `Unknown secret manager: ${name}` };
    }
    const result = provider.metadata.credentialsSchema.safeParse(creds);
    if (!result.success) {
      const secrets = collectSecretStrings(creds);
      return {
        success: false,
        error: redactSensitiveString(redactExactValues(result.error.message, secrets)),
      };
    }
    return { success: true, data: result.data };
  }

  /**
   * Create an adapter instance for a provider
   */
  createAdapter(name: string, creds: unknown): ISecretManagerAdapter {
    const provider = this.activeEntry(name);
    if (!provider) {
      throw new Error(`Unknown secret manager: ${name}`);
    }
    return provider.factory(creds);
  }

  /**
   * Get provider metadata
   */
  getMetadata(name: string): SecretManagerMetadata | undefined {
    return this.activeEntry(name)?.metadata;
  }
}

// Export singleton instance
export const secretManagerRegistry = new SecretManagerRegistry();
