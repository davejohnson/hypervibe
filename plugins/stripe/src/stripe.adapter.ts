import type {
  HypervibePluginSdk,
  StripeMode,
  StripePrice,
  StripeProduct,
  StripeRuntimeCredentials,
  StripeTransport,
  StripeWebhookCredentialEvidence,
  StripeWebhookEndpoint,
} from '@hypervibe/hypervibe/plugin';

const STRIPE_API_URL = 'https://api.stripe.com/v1';
const STRIPE_REQUEST_TIMEOUT_MS = 20_000;

export type {
  StripeMode,
  StripePrice,
  StripeProduct,
  StripeRuntimeCredentials,
  StripeWebhookCredentialEvidence,
  StripeWebhookEndpoint,
};

export function stripeApiKeyMode(key: string): StripeMode | null {
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return 'sandbox';
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return 'live';
  return null;
}

export type StripeApiErrorKind = 'http' | 'timeout' | 'network' | 'malformed_response';

export class StripeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind: StripeApiErrorKind = 'http'
  ) {
    super(message);
    this.name = 'StripeApiError';
  }
}

export interface StripeCredentials {
  secretKey?: string;
  publishableKey?: string;
  sandboxSecretKey?: string;
  sandboxPublishableKey?: string;
  liveSecretKey?: string;
  livePublishableKey?: string;
}

export function createStripeCredentialsSchema(z: HypervibePluginSdk['z']) {
  return z.object({
    secretKey: z.string().optional().refine(
      (key) => !key || stripeApiKeyMode(key) !== null,
      'Stripe server API key must start with sk_test_, sk_live_, rk_test_, or rk_live_'
    ).describe('Server-side key for exactly one Stripe sandbox or live account. Restricted rk_test_/rk_live_ keys are preferred; sk_test_/sk_live_ keys also work.'),
    publishableKey: z.string().optional().refine(
      (key) => !key || key.startsWith('pk_test_') || key.startsWith('pk_live_'),
      'Publishable key must start with pk_test_ or pk_live_'
    ).describe('Optional publishable key from the same Stripe sandbox or live account as secretKey.'),
    sandboxSecretKey: z.string().optional().refine(
      (key) => !key || stripeApiKeyMode(key) === 'sandbox',
      'Sandbox server API key must start with sk_test_ or rk_test_'
    ),
    sandboxPublishableKey: z.string().optional().refine(
      (key) => !key || key.startsWith('pk_test_'),
      'Sandbox publishable key must start with pk_test_'
    ),
    liveSecretKey: z.string().optional().refine(
      (key) => !key || stripeApiKeyMode(key) === 'live',
      'Live server API key must start with sk_live_ or rk_live_'
    ),
    livePublishableKey: z.string().optional().refine(
      (key) => !key || key.startsWith('pk_live_'),
      'Live publishable key must start with pk_live_'
    ),
  }).superRefine((data, ctx) => {
    if (!data.secretKey && !data.sandboxSecretKey && !data.liveSecretKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'secretKey, sandboxSecretKey, or liveSecretKey is required',
      });
    }
    if (data.publishableKey && data.secretKey) {
      const secretIsLive = stripeApiKeyMode(data.secretKey) === 'live';
      const publishableIsLive = data.publishableKey.startsWith('pk_live_');
      if (secretIsLive !== publishableIsLive) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'secretKey and publishableKey must belong to the same Stripe mode',
          path: ['publishableKey'],
        });
      }
    }
    const hasScopedShape = Boolean(data.secretKey || data.publishableKey);
    const hasLegacyShape = Boolean(
      data.sandboxSecretKey
      || data.sandboxPublishableKey
      || data.liveSecretKey
      || data.livePublishableKey
    );
    if (hasScopedShape && hasLegacyShape) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Do not mix environment-scoped secretKey/publishableKey with legacy global sandbox/live fields',
      });
    }
    if (data.publishableKey && !data.secretKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'publishableKey requires the matching environment-scoped secretKey',
        path: ['publishableKey'],
      });
    }
  });
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const obj = asObject(value);
  return obj !== null && Object.values(obj).every((entry) => typeof entry === 'string');
}

function isStripeProduct(value: unknown): value is StripeProduct {
  const obj = asObject(value);
  if (!obj) return false;
  return typeof obj.id === 'string' && obj.id.length > 0
    && typeof obj.name === 'string'
    && (typeof obj.description === 'string' || obj.description === null)
    && (obj.tax_code === undefined || obj.tax_code === null || typeof obj.tax_code === 'string')
    && typeof obj.active === 'boolean'
    && isStringRecord(obj.metadata)
    && (obj.default_price === undefined || obj.default_price === null || typeof obj.default_price === 'string')
    && typeof obj.created === 'number'
    && typeof obj.updated === 'number';
}

const VALID_INTERVALS = new Set(['day', 'week', 'month', 'year']);

function isStripePrice(value: unknown): value is StripePrice {
  const obj = asObject(value);
  if (!obj) return false;
  let recurringOk = obj.recurring === null;
  if (!recurringOk) {
    const rec = asObject(obj.recurring);
    recurringOk = rec !== null
      && typeof rec.interval === 'string' && VALID_INTERVALS.has(rec.interval)
      && typeof rec.interval_count === 'number' && Number.isInteger(rec.interval_count) && rec.interval_count > 0;
  }
  return typeof obj.id === 'string' && obj.id.length > 0
    && typeof obj.product === 'string' && obj.product.length > 0
    && typeof obj.active === 'boolean'
    && typeof obj.currency === 'string' && obj.currency.length > 0
    && (typeof obj.unit_amount === 'number' || obj.unit_amount === null)
    && recurringOk
    && (obj.type === 'one_time' || obj.type === 'recurring')
    && isStringRecord(obj.metadata)
    && (typeof obj.nickname === 'string' || obj.nickname === null)
    && (obj.lookup_key === undefined || obj.lookup_key === null || typeof obj.lookup_key === 'string')
    && typeof obj.created === 'number';
}

function fallbackRedactExact(text: string, secrets: Iterable<string>): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join('[redacted]');
  }
  return result;
}

export class StripeAdapter implements StripeTransport {
  readonly name = 'stripe';
  private credentials: StripeCredentials | null = null;
  private onCredentialRejected?: () => boolean;
  private readonly redactExact: (value: string, secrets: Iterable<string>) => string;

  constructor(options?: { redactExactValues?: <T>(value: T, secrets: Iterable<string>) => T }) {
    this.redactExact = options?.redactExactValues
      ? (value, secrets) => options.redactExactValues!(value, secrets)
      : fallbackRedactExact;
  }

  connect(credentials: unknown, onCredentialRejected?: () => boolean): void {
    this.credentials = credentials as StripeCredentials;
    this.onCredentialRejected = onCredentialRejected;
  }

  private getApiKey(mode: StripeMode): string {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const key = this.credentials.secretKey
      ?? (mode === 'sandbox' ? this.credentials.sandboxSecretKey : this.credentials.liveSecretKey);
    if (!key) {
      throw new Error(`No ${mode} Stripe secret key configured. Use an environment-scoped secretKey, or a legacy global sandboxSecretKey/liveSecretKey.`);
    }
    return key;
  }

  /**
   * Runtime key material for the selected Stripe mode. Callers must keep these
   * values inside provider mutation boundaries and never include them in
   * plans, logs, warnings, bindings, or receipts.
   */
  getRuntimeCredentials(mode: StripeMode): StripeRuntimeCredentials {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }
    const secretKey = this.getApiKey(mode);
    const publishableKey = this.credentials.publishableKey
      ?? (mode === 'sandbox'
        ? this.credentials.sandboxPublishableKey
        : this.credentials.livePublishableKey);
    return {
      secretKey,
      ...(publishableKey ? { publishableKey } : {}),
      mode: stripeApiKeyMode(secretKey) ?? mode,
    };
  }

  private async request<T>(
    mode: StripeMode,
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    body?: Record<string, unknown>,
    requestOptions: { idempotencyKey?: string } = {}
  ): Promise<T> {
    const apiKey = this.getApiKey(mode);
    const onCredentialRejected = this.onCredentialRejected;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (requestOptions.idempotencyKey) {
      headers['Idempotency-Key'] = requestOptions.idempotencyKey;
    }

    const fetchOptions: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
    };

    if (body && method === 'POST') {
      fetchOptions.body = this.encodeFormData(body);
    }

    let response: Response;
    try {
      response = await fetch(`${STRIPE_API_URL}${endpoint}`, fetchOptions);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const timedOut = name === 'AbortError' || name === 'TimeoutError';
      throw new StripeApiError(
        timedOut
          ? `Stripe API request timed out after ${STRIPE_REQUEST_TIMEOUT_MS}ms`
          : 'Stripe API request failed before a response was received',
        0,
        timedOut ? 'timeout' : 'network'
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(await response.text()) as unknown;
    } catch {
      throw new StripeApiError(
        `Stripe API returned a malformed response (${response.status})`,
        response.status,
        'malformed_response'
      );
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new StripeApiError(
        `Stripe API returned an invalid response shape (${response.status})`,
        response.status,
        'malformed_response'
      );
    }
    const payload = data as T & { error?: { code?: string; message?: string } };

    if (response.status === 401 && !response.redirected && payload.error?.code === 'api_key_expired') {
      const keyMode = stripeApiKeyMode(apiKey) ?? mode;
      const message = onCredentialRejected?.()
        ? `Replace the expired ${keyMode} Stripe key in Connections and retry.`
        : `The ${keyMode} Stripe key used for this request expired. Check the current key in Connections.`;
      throw new StripeApiError(message, response.status);
    }
    if (!response.ok) {
      throw new StripeApiError(
        this.redactExact(payload.error?.message || `Stripe API error: ${response.status}`, [apiKey]),
        response.status
      );
    }

    return payload;
  }

  private encodeFormData(obj: Record<string, unknown>, prefix = ''): string {
    const pairs: string[] = [];

    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}[${key}]` : key;

      if (value === null || value === undefined) {
        continue;
      }

      if (typeof value === 'object' && !Array.isArray(value)) {
        pairs.push(this.encodeFormData(value as Record<string, unknown>, fullKey));
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (typeof item === 'object') {
            pairs.push(this.encodeFormData(item as Record<string, unknown>, `${fullKey}[${index}]`));
          } else {
            pairs.push(`${encodeURIComponent(`${fullKey}[${index}]`)}=${encodeURIComponent(String(item))}`);
          }
        });
      } else {
        pairs.push(`${encodeURIComponent(fullKey)}=${encodeURIComponent(String(value))}`);
      }
    }

    return pairs.filter(Boolean).join('&');
  }

  async verify(_scope?: string): Promise<{ success: boolean; error?: string; accountId?: string }> {
    const modes: StripeMode[] = [];
    if (this.credentials?.secretKey) {
      const mode = stripeApiKeyMode(this.credentials.secretKey);
      if (mode) modes.push(mode);
    } else {
      if (this.credentials?.sandboxSecretKey) modes.push('sandbox');
      if (this.credentials?.liveSecretKey) modes.push('live');
    }
    if (!modes.length) return { success: false, error: 'No Stripe server API key is configured.' };
    try {
      let accountId: string | undefined;
      for (const mode of modes) accountId = (await this.request<{ id: string }>(mode, 'GET', '/account')).id;
      return { success: true, accountId };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listProducts(mode: StripeMode, limit = 100, includeInactive = false): Promise<StripeProduct[]> {
    const products: StripeProduct[] = [];
    let hasMore = true;
    let startingAfter: string | undefined;
    const seenCursors = new Set<string>();

    while (hasMore && products.length < limit) {
      const active = includeInactive ? '' : '&active=true';
      const pageLimit = Math.min(100, limit - products.length);
      const endpoint = startingAfter
        ? `/products?limit=${pageLimit}${active}&starting_after=${startingAfter}`
        : `/products?limit=${pageLimit}${active}`;

      const raw = asObject(await this.request<unknown>(mode, 'GET', endpoint));
      if (!raw || !Array.isArray(raw.data) || typeof raw.has_more !== 'boolean' || !raw.data.every(isStripeProduct)) {
        throw new StripeApiError(
          'Stripe returned an invalid product-list response; catalog absence is unknown.',
          200,
          'malformed_response'
        );
      }
      products.push(...raw.data);
      hasMore = raw.has_more;

      if (hasMore) {
        const nextCursor = raw.data.at(-1)?.id;
        if (!nextCursor) {
          throw new Error('Stripe product pagination reported more results without a continuation cursor.');
        }
        if (seenCursors.has(nextCursor)) {
          throw new Error(`Stripe product pagination repeated continuation cursor ${nextCursor}.`);
        }
        seenCursors.add(nextCursor);
        startingAfter = nextCursor;
      }
    }

    return products.slice(0, limit);
  }

  async listPrices(mode: StripeMode, limit = 100, includeInactive = false): Promise<StripePrice[]> {
    const prices: StripePrice[] = [];
    let hasMore = true;
    let startingAfter: string | undefined;
    const seenCursors = new Set<string>();

    while (hasMore && prices.length < limit) {
      const active = includeInactive ? '' : '&active=true';
      const pageLimit = Math.min(100, limit - prices.length);
      const endpoint = startingAfter
        ? `/prices?limit=${pageLimit}${active}&starting_after=${startingAfter}`
        : `/prices?limit=${pageLimit}${active}`;

      const raw = asObject(await this.request<unknown>(mode, 'GET', endpoint));
      if (!raw || !Array.isArray(raw.data) || typeof raw.has_more !== 'boolean' || !raw.data.every(isStripePrice)) {
        throw new StripeApiError(
          'Stripe returned an invalid price-list response; catalog absence is unknown.',
          200,
          'malformed_response'
        );
      }
      prices.push(...raw.data);
      hasMore = raw.has_more;

      if (hasMore) {
        const nextCursor = raw.data.at(-1)?.id;
        if (!nextCursor) {
          throw new Error('Stripe price pagination reported more results without a continuation cursor.');
        }
        if (seenCursors.has(nextCursor)) {
          throw new Error(`Stripe price pagination repeated continuation cursor ${nextCursor}.`);
        }
        seenCursors.add(nextCursor);
        startingAfter = nextCursor;
      }
    }

    return prices.slice(0, limit);
  }

  async getProduct(mode: StripeMode, productId: string): Promise<StripeProduct | null> {
    try {
      return await this.request<StripeProduct>(mode, 'GET', `/products/${productId}`);
    } catch (error) {
      if (error instanceof StripeApiError && error.status === 404) return null;
      throw error;
    }
  }

  async getPrice(mode: StripeMode, priceId: string): Promise<StripePrice | null> {
    try {
      return await this.request<StripePrice>(mode, 'GET', `/prices/${priceId}`);
    } catch (error) {
      if (error instanceof StripeApiError && error.status === 404) return null;
      throw error;
    }
  }

  async createProduct(
    mode: StripeMode,
    product: Partial<StripeProduct> & { id?: string },
    options: { idempotencyKey?: string } = {}
  ): Promise<StripeProduct> {
    const body: Record<string, unknown> = {
      name: product.name,
      active: product.active ?? true,
    };

    if (product.id) body.id = product.id;
    if (product.description) body.description = product.description;
    if (product.tax_code !== undefined && product.tax_code !== null) body.tax_code = product.tax_code;
    if (product.metadata && Object.keys(product.metadata).length > 0) body.metadata = product.metadata;

    return this.request<StripeProduct>(mode, 'POST', '/products', body, options);
  }

  async updateProduct(
    mode: StripeMode,
    productId: string,
    product: Pick<Partial<StripeProduct>, 'name' | 'description' | 'tax_code' | 'active' | 'metadata'>
  ): Promise<StripeProduct> {
    return this.request<StripeProduct>(mode, 'POST', `/products/${productId}`, {
      ...(product.name !== undefined ? { name: product.name } : {}),
      ...(product.description !== undefined ? { description: product.description ?? '' } : {}),
      ...(product.tax_code !== undefined ? { tax_code: product.tax_code ?? '' } : {}),
      ...(product.active !== undefined ? { active: product.active } : {}),
      ...(product.metadata !== undefined ? { metadata: product.metadata } : {}),
    });
  }

  async createPrice(
    mode: StripeMode,
    price: Partial<StripePrice> & { product: string },
    options: { idempotencyKey?: string } = {}
  ): Promise<StripePrice> {
    const body: Record<string, unknown> = {
      product: price.product,
      currency: price.currency || 'usd',
      active: price.active ?? true,
    };

    if (price.unit_amount !== null && price.unit_amount !== undefined) body.unit_amount = price.unit_amount;
    if (price.recurring) {
      body.recurring = {
        interval: price.recurring.interval,
        interval_count: price.recurring.interval_count,
      };
    }
    if (price.nickname) body.nickname = price.nickname;
    if (price.lookup_key) body.lookup_key = price.lookup_key;
    if (price.metadata && Object.keys(price.metadata).length > 0) body.metadata = price.metadata;

    return this.request<StripePrice>(mode, 'POST', '/prices', body, options);
  }

  async updatePrice(
    mode: StripeMode,
    priceId: string,
    price: Pick<Partial<StripePrice>, 'active' | 'nickname' | 'metadata'>
  ): Promise<StripePrice> {
    return this.request<StripePrice>(mode, 'POST', `/prices/${priceId}`, {
      ...(price.active !== undefined ? { active: price.active } : {}),
      ...(price.nickname !== undefined ? { nickname: price.nickname ?? '' } : {}),
      ...(price.metadata !== undefined ? { metadata: price.metadata } : {}),
    });
  }

  async listWebhookEndpoints(mode: StripeMode): Promise<StripeWebhookEndpoint[]> {
    const endpoints: StripeWebhookEndpoint[] = [];
    const seen = new Set<string>();
    let startingAfter: string | undefined;
    for (let page = 0; page < 50; page++) {
      const response = await this.request<{ data?: StripeWebhookEndpoint[]; has_more?: boolean }>(mode, 'GET',
        `/webhook_endpoints?limit=100${startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : ''}`);
      if (!Array.isArray(response.data)) throw new Error('Stripe returned an invalid webhook-endpoint list; the list is incomplete.');
      endpoints.push(...response.data);
      if (!response.has_more) return endpoints;
      const next = response.data.at(-1)?.id;
      if (!next || seen.has(next)) throw new Error('Stripe webhook-endpoint paging repeated itself; the list is incomplete.');
      seen.add(next);
      startingAfter = next;
    }
    throw new Error('Stripe webhook-endpoint list is incomplete: it exceeded the read limit.');
  }

  async getWebhookEndpoint(mode: StripeMode, endpointId: string): Promise<StripeWebhookEndpoint | null> {
    try {
      return await this.request<StripeWebhookEndpoint>(mode, 'GET', `/webhook_endpoints/${endpointId}`);
    } catch (error) {
      if (error instanceof StripeApiError && error.status === 404) return null;
      throw error;
    }
  }

  async inspectWebhookCredential(mode: StripeMode, endpointId: string): Promise<StripeWebhookCredentialEvidence> {
    if (!/^we_[A-Za-z0-9]+$/.test(endpointId)) throw new Error('A valid exact Stripe webhook endpoint ID is required.');
    const [accountRaw, endpointRaw] = await Promise.all([
      this.request<unknown>(mode, 'GET', '/account'),
      this.request<unknown>(mode, 'GET', `/webhook_endpoints/${encodeURIComponent(endpointId)}`),
    ]);
    const account = asObject(accountRaw);
    const endpoint = asObject(endpointRaw);
    let urlValid = false;
    if (typeof endpoint?.url === 'string') {
      try {
        new URL(endpoint.url);
        urlValid = true;
      } catch {
        urlValid = false;
      }
    }
    const accountValid = account !== null
      && typeof account.id === 'string' && /^acct_[A-Za-z0-9]+$/.test(account.id)
      && account.object === 'account';
    const endpointValid = endpoint !== null
      && typeof endpoint.id === 'string' && /^we_[A-Za-z0-9]+$/.test(endpoint.id)
      && endpoint.id === endpointId
      && endpoint.object === 'webhook_endpoint'
      && typeof endpoint.livemode === 'boolean'
      && urlValid
      && Array.isArray(endpoint.enabled_events) && endpoint.enabled_events.every((entry) => typeof entry === 'string')
      && (endpoint.status === 'enabled' || endpoint.status === 'disabled');
    if (!accountValid || !endpointValid) {
      throw new StripeApiError('Stripe webhook account or endpoint identity could not be verified.', 200, 'malformed_response');
    }
    return {
      accountId: account.id as string,
      endpointId: endpoint.id as string,
      livemode: endpoint.livemode as boolean,
      url: endpoint.url as string,
      events: endpoint.enabled_events as string[],
      status: endpoint.status as 'enabled' | 'disabled',
    };
  }

  async createWebhookEndpoint(
    mode: StripeMode,
    url: string,
    events: string[],
    options?: { description?: string; metadata?: Record<string, string>; idempotencyKey?: string }
  ): Promise<StripeWebhookEndpoint> {
    const body: Record<string, unknown> = {
      url,
      enabled_events: events,
    };

    if (options?.description) body.description = options.description;
    if (options?.metadata) body.metadata = options.metadata;

    return this.request<StripeWebhookEndpoint>(mode, 'POST', '/webhook_endpoints', body, options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {});
  }

  async updateWebhookEndpoint(
    mode: StripeMode,
    endpointId: string,
    updates: { url?: string; enabled_events?: string[]; description?: string; disabled?: boolean }
  ): Promise<StripeWebhookEndpoint> {
    return this.request<StripeWebhookEndpoint>(mode, 'POST', `/webhook_endpoints/${endpointId}`, updates as Record<string, unknown>);
  }

  async deleteWebhookEndpoint(mode: StripeMode, endpointId: string): Promise<{ id: string; deleted: boolean }> {
    return this.request<{ id: string; deleted: boolean }>(mode, 'DELETE', `/webhook_endpoints/${endpointId}`);
  }
}
