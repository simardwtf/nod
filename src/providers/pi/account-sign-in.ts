import { createHash, randomBytes } from 'node:crypto';
import { decodeJwt, type JWTPayload } from 'jose';
import { z } from 'zod';
import { ModelAuthError, type ModelCredential } from '../../ports/models.ts';
import { appPages } from '../../shared/app-links.ts';
import { accountSignInNames, type AccountSignInProvider } from '../../shared/models.ts';
import { modelErrorText } from '../model-error.ts';
import { discoveryCause } from './model-catalog.ts';

export const claudeOAuth = {
  authorize: 'https://claude.ai/oauth/authorize',
  token: 'https://platform.claude.com/v1/oauth/token',
  scope: 'user:profile user:inference',
  beta: 'oauth-2025-04-20',
} as const;

export const grokOAuth = {
  device: 'https://auth.x.ai/oauth2/device/code',
  token: 'https://auth.x.ai/oauth2/token',
  scope: 'openid profile email offline_access api:access',
} as const;

export const accountClientEnv = {
  anthropic: 'NOD_CLAUDE_OAUTH_CLIENT_ID',
  xai: 'NOD_GROK_OAUTH_CLIENT_ID',
} as const satisfies Record<AccountSignInProvider, string>;

const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const random = () => randomBytes(32).toString('base64url');
const token = z.string().min(1).max(32000);

function sleep(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

const emailSchema = z.string().trim().max(320).email().optional().catch(undefined);

export const accountCredentialSchema = z.object({
  type: z.literal('oauth'),
  access: token,
  refresh: token,
  expires: z.number().positive().finite(),
  accountId: z.string().min(1).max(1000),
  clientId: z.string().min(1).max(1000),
  idToken: token.optional(),
  email: emailSchema,
});

export function accountReconnect(provider: AccountSignInProvider) {
  return `Reconnect your ${accountSignInNames[provider]} account in ${appPages['/settings/models']}.`;
}

export function accountCredential(provider: AccountSignInProvider, value: unknown) {
  const parsed = accountCredentialSchema.safeParse(value);
  if (!parsed.success) throw new ModelAuthError(accountReconnect(provider), true);
  return parsed.data;
}

class AccountTokenRejected extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

const claudeTokenSchema = z.object({
  access_token: token,
  refresh_token: token.optional(),
  expires_in: z.number().positive().max(31536000),
  scope: z.string().max(2000).optional(),
  account: z
    .object({ uuid: z.string().min(1).max(1000), email_address: z.string().optional() })
    .optional(),
});

const grokTokenSchema = z.object({
  access_token: token,
  refresh_token: token.optional(),
  expires_in: z.number().positive().max(31536000).optional(),
  id_token: token.optional(),
});

const deviceSchema = z.object({
  device_code: z.string().min(1).max(4000),
  user_code: z.string().min(1).max(100),
  verification_uri: z.url({ protocol: /^https$/ }).max(2000),
  verification_uri_complete: z
    .url({ protocol: /^https$/ })
    .max(2000)
    .optional(),
  expires_in: z.number().positive().max(3600),
  interval: z.number().nonnegative().max(60).optional(),
});

function prefilledDevicePage(device: z.infer<typeof deviceSchema>) {
  if (!device.verification_uri_complete) return undefined;
  const page = new URL(device.verification_uri);
  const complete = new URL(device.verification_uri_complete);
  if (
    complete.origin !== page.origin ||
    complete.pathname !== page.pathname ||
    complete.username ||
    complete.password ||
    complete.hash ||
    ![...complete.searchParams.values()].includes(device.user_code)
  )
    return undefined;
  return complete.href;
}

export function createAccountSignIn(options: {
  request: typeof fetch;
  clients: Partial<Record<AccountSignInProvider, string | undefined>>;
}) {
  const configuredClient = (provider: AccountSignInProvider) =>
    options.clients[provider]?.trim() || undefined;
  const clientId = (provider: AccountSignInProvider) => {
    const id = configuredClient(provider);
    if (!id)
      throw new ModelAuthError(
        `${accountSignInNames[provider]} sign-in isn’t set up on this Nod server. Set ${accountClientEnv[provider]}.`,
      );
    return id;
  };
  async function post(
    provider: AccountSignInProvider,
    action: string,
    url: string,
    body: Record<string, string>,
    signal: AbortSignal,
    secrets: string[],
  ) {
    const json = provider === 'anthropic';
    const response = await options
      .request(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded',
        },
        body: json ? JSON.stringify(body) : new URLSearchParams(body),
        redirect: 'error',
        signal,
      })
      .catch((error: unknown) => {
        if (signal.aborted) throw error;
        throw new Error(
          `${accountSignInNames[provider]} ${action} failed: ${discoveryCause(error, secrets)}.`,
          { cause: error },
        );
      });
    const data: unknown = await response.json().catch(() => undefined);
    if (response.ok) return data;
    const failure = z
      .object({
        error: z
          .string()
          .regex(/^[\w.-]{1,64}$/)
          .optional()
          .catch(undefined),
        error_description: z.string().optional().catch(undefined),
      })
      .catch({})
      .parse(data);
    const description =
      failure.error_description &&
      modelErrorText(failure.error_description, secrets).replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new AccountTokenRejected(
      `${accountSignInNames[provider]} ${action} failed (HTTP ${response.status})${failure.error ? `: ${failure.error}` : ''}${description ? ` (${description})` : ''}.`,
      response.status,
      failure.error,
    );
  }
  function parsed<T>(provider: AccountSignInProvider, schema: z.ZodType<T>, value: unknown) {
    const result = schema.safeParse(value);
    if (!result.success)
      throw new ModelAuthError(
        `${accountSignInNames[provider]} returned an invalid token response. Try again.`,
      );
    return result.data;
  }
  function grokAccount(idToken: string | undefined) {
    let claims: JWTPayload | undefined;
    try {
      claims = idToken ? decodeJwt(idToken) : undefined;
    } catch {}
    if (typeof claims?.sub !== 'string' || !claims.sub || claims.sub.length > 1000)
      throw new ModelAuthError('Grok didn’t identify the signed-in account. Try again.');
    return { accountId: claims.sub, email: emailSchema.parse(claims.email) };
  }
  function failed(provider: AccountSignInProvider, error: unknown, signal: AbortSignal) {
    if (error instanceof ModelAuthError) return error;
    const name = accountSignInNames[provider];
    if (signal.aborted)
      return new ModelAuthError(
        Object(signal.reason).name === 'TimeoutError'
          ? `${name} sign-in timed out. Start a new connection.`
          : `${name} sign-in was canceled.`,
      );
    return new ModelAuthError(
      error instanceof Error
        ? `${error.message} Start a new connection.`
        : `${name} sign-in didn’t finish. Start a new connection.`,
      false,
      { cause: error },
    );
  }
  return {
    configured(provider: AccountSignInProvider) {
      return Boolean(configuredClient(provider));
    },
    authorize(redirectUri: string) {
      const client = clientId('anthropic');
      const state = random();
      const verifier = random();
      const url = new URL(claudeOAuth.authorize);
      url.search = new URLSearchParams({
        client_id: client,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: claudeOAuth.scope,
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }).toString();
      return {
        url: url.toString(),
        state,
        secret: { state, verifier, redirectUri, clientId: client },
      };
    },
    async exchange(secret: Record<string, unknown>, callback: URL): Promise<ModelCredential> {
      const saved = z
        .object({
          state: z.string(),
          verifier: z.string(),
          redirectUri: z.string(),
          clientId: z.string().min(1),
        })
        .parse(secret);
      const expected = new URL(saved.redirectUri);
      if (
        callback.origin !== expected.origin ||
        callback.pathname !== expected.pathname ||
        callback.searchParams.getAll('state').length !== 1 ||
        callback.searchParams.get('state') !== saved.state
      )
        throw new ModelAuthError(
          'This Claude sign-in callback is invalid. Start a new connection.',
        );
      const declined = callback.searchParams.get('error');
      if (declined !== null) {
        const code = /^[\w.-]{1,64}$/.test(declined) ? declined : 'declined';
        throw new ModelAuthError(`Claude didn’t approve this connection (${code}).`);
      }
      const codes = callback.searchParams.getAll('code');
      if (codes.length !== 1 || !codes[0])
        throw new ModelAuthError(
          'This Claude sign-in callback is invalid. Start a new connection.',
        );
      const signal = AbortSignal.timeout(30000);
      try {
        const value = parsed(
          'anthropic',
          claudeTokenSchema,
          await post(
            'anthropic',
            'sign-in',
            claudeOAuth.token,
            {
              grant_type: 'authorization_code',
              client_id: saved.clientId,
              code: codes[0],
              state: saved.state,
              redirect_uri: saved.redirectUri,
              code_verifier: saved.verifier,
            },
            signal,
            [codes[0], saved.verifier],
          ),
        );
        if (value.scope !== undefined && !value.scope.split(/\s+/).includes('user:inference'))
          throw new ModelAuthError(
            'Allow Nod to use your Claude account for chats, then try again.',
          );
        if (!value.refresh_token)
          throw new ModelAuthError('Claude didn’t return a refresh token. Try again.');
        if (!value.account)
          throw new ModelAuthError('Claude didn’t identify the signed-in account. Try again.');
        return {
          type: 'oauth',
          access: value.access_token,
          refresh: value.refresh_token,
          expires: Date.now() + value.expires_in * 1000,
          accountId: value.account.uuid,
          clientId: saved.clientId,
          email: emailSchema.parse(value.account.email_address),
        };
      } catch (error) {
        throw failed('anthropic', error, signal);
      }
    },
    async deviceSignIn(signal: AbortSignal) {
      const client = clientId('xai');
      let device;
      try {
        device = parsed(
          'xai',
          deviceSchema,
          await post(
            'xai',
            'sign-in',
            grokOAuth.device,
            { client_id: client, scope: grokOAuth.scope },
            signal,
            [],
          ),
        );
      } catch (error) {
        throw failed('xai', error, signal);
      }
      const deadline = Date.now() + device.expires_in * 1000;
      const result = (async (): Promise<ModelCredential> => {
        let interval = Math.max(device.interval ?? 5, 1) * 1000;
        try {
          while (true) {
            await sleep(interval, signal);
            if (Date.now() >= deadline)
              throw new ModelAuthError('The Grok sign-in code expired. Start a new connection.');
            let data: unknown;
            try {
              data = await post(
                'xai',
                'sign-in',
                grokOAuth.token,
                { grant_type: deviceGrant, client_id: client, device_code: device.device_code },
                signal,
                [device.device_code],
              );
            } catch (error) {
              if (!(error instanceof AccountTokenRejected)) throw error;
              if (error.code === 'authorization_pending') continue;
              if (error.code === 'slow_down') {
                interval += 5000;
                continue;
              }
              if (error.code === 'access_denied' || error.code === 'authorization_denied')
                throw new ModelAuthError('Grok sign-in was declined.');
              if (error.code === 'expired_token')
                throw new ModelAuthError('The Grok sign-in code expired. Start a new connection.');
              throw error;
            }
            const value = parsed('xai', grokTokenSchema, data);
            if (!value.refresh_token)
              throw new ModelAuthError('Grok didn’t return a refresh token. Try again.');
            return {
              type: 'oauth',
              access: value.access_token,
              refresh: value.refresh_token,
              expires: Date.now() + (value.expires_in ?? 3600) * 1000,
              ...grokAccount(value.id_token),
              clientId: client,
              ...(value.id_token ? { idToken: value.id_token } : {}),
            };
          }
        } catch (error) {
          throw failed('xai', error, signal);
        }
      })();
      result.catch(() => {});
      const prefilled = prefilledDevicePage(device);
      return {
        url: prefilled ?? device.verification_uri,
        userCode: device.user_code,
        codePrefilled: Boolean(prefilled),
        state: random(),
        result,
      };
    },
    async refresh(provider: AccountSignInProvider, credential: ModelCredential) {
      const current = accountCredential(provider, credential);
      const name = accountSignInNames[provider];
      try {
        const data = await post(
          provider,
          'token refresh',
          provider === 'anthropic' ? claudeOAuth.token : grokOAuth.token,
          {
            grant_type: 'refresh_token',
            client_id: current.clientId,
            refresh_token: current.refresh,
          },
          AbortSignal.timeout(15000),
          [current.refresh, current.access],
        );
        const value =
          provider === 'anthropic'
            ? parsed(provider, claudeTokenSchema, data)
            : parsed(provider, grokTokenSchema, data);
        const idToken = 'id_token' in value ? value.id_token : undefined;
        return {
          ...current,
          access: value.access_token,
          refresh: value.refresh_token ?? current.refresh,
          expires: Date.now() + (value.expires_in ?? 3600) * 1000,
          ...(idToken ? { idToken } : {}),
        };
      } catch (error) {
        if (error instanceof ModelAuthError) throw error;
        const terminal =
          error instanceof AccountTokenRejected && [400, 401, 403].includes(error.statusCode);
        const reason =
          error instanceof Error ? error.message : `${name} token refresh didn’t finish.`;
        throw new ModelAuthError(
          terminal
            ? `${reason} ${accountReconnect(provider)}`
            : `${reason} ${name} is temporarily unavailable. Try again.`,
          terminal,
          { cause: error },
        );
      }
    },
  };
}
