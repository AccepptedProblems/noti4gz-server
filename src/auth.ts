import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthProvider } from './discord/oauth.js';
import type { PushSubscription, Store } from './store.js';

const SESSION_MS = 30 * 86_400_000;
const LOGIN_MS = 10 * 60_000;
const CODE_MS = 60_000;

export const CLIENTS = ['web', 'mobile'] as const;
export type ClientKind = (typeof CLIENTS)[number];

const secret = () => randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

/** One-time values that expire. In memory, since the bot is a single process anyway. */
class OneTime<T> {
  private readonly items = new Map<string, { value: T; expiresAt: number }>();

  constructor(private readonly ttlMs: number) {}

  put(value: T): string {
    const now = Date.now();
    // Oldest first, so this stops at the first one that is still good.
    for (const [key, item] of this.items) {
      if (item.expiresAt > now) break;
      this.items.delete(key);
    }
    const key = secret();
    this.items.set(key, { value, expiresAt: now + this.ttlMs });
    return key;
  }

  take(key: string): T | null {
    const item = this.items.get(key);
    this.items.delete(key);
    return item && item.expiresAt > Date.now() ? item.value : null;
  }
}

/**
 * Login flow:
 *  1. The app makes a random verifier and opens /auth/login with its SHA-256 (the challenge).
 *  2. Discord sends the user back to /auth/callback; we hand the app a one-time code.
 *  3. The app trades code + verifier for a session token.
 * A stolen code is useless without the verifier, on web and on mobile alike.
 */
export class Auth {
  private readonly logins = new OneTime<{ client: ClientKind; challenge: string }>(LOGIN_MS);
  private readonly codes = new OneTime<{ userId: string; challenge: string }>(CODE_MS);

  constructor(
    private readonly store: Store,
    private readonly oauth: OAuthProvider,
    private readonly redirects: Record<ClientKind, string>,
  ) {}

  /** Returns the Discord URL to send the browser to. */
  begin(client: ClientKind, challenge: string): string {
    return this.oauth.authorizeUrl(this.logins.put({ client, challenge }));
  }

  /** Returns the app URL to send the browser to, or null if the login is unknown or expired. */
  async complete(state: string, code: string | undefined): Promise<string | null> {
    const login = this.logins.take(state);
    if (!login) return null;
    const url = new URL(this.redirects[login.client]);
    if (!code) {
      url.searchParams.set('login_error', 'denied');
      return url.toString();
    }
    const userId = await this.oauth.identify(code);
    url.searchParams.set('login_code', this.codes.put({ userId, challenge: login.challenge }));
    return url.toString();
  }

  exchange(code: string, verifier: string): string | null {
    const pending = this.codes.take(code);
    if (!pending) return null;
    const actual = Buffer.from(sha256(verifier));
    const expected = Buffer.from(pending.challenge);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

    const token = secret();
    this.store.addSession(sha256(token), pending.userId, Date.now() + SESSION_MS);
    return token;
  }

  userOf(token: string): string | null {
    return this.store.sessionUser(sha256(token));
  }

  savePush(token: string, subscription: PushSubscription) {
    this.store.savePushSubscription(sha256(token), subscription);
  }

  logout(token: string) {
    this.store.deleteSession(sha256(token));
  }
}
