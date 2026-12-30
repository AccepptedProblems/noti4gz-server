import { generateVAPIDKeys, sendNotification, WebPushError } from 'web-push';
import type { Notification, PushSubscription, Store } from './store.js';

const TTL_SECONDS = 3600;
const MAX_BODY = 200;

/** Browsers' own push services. Anything else would let a member aim our requests anywhere. */
const PUSH_HOSTS =
  /^(fcm\.googleapis\.com|jmt17\.google\.com|([\w-]+\.)*(push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com))$/;

export function isPushEndpoint(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.port === '' && PUSH_HOSTS.test(url.hostname);
}

/** Delivers one encrypted payload. The tests supply their own. */
export type PushSender = (subscription: PushSubscription, payload: string) => Promise<void>;

/** Reaches browsers whose app window is closed. */
export class Push {
  readonly publicKey: string;
  private readonly sender: PushSender;

  constructor(
    private readonly store: Store,
    contactUrl: string,
    sender?: PushSender,
  ) {
    const keys = store.vapidKeys(generateVAPIDKeys);
    this.publicKey = keys.publicKey;
    // Push services want a contact, and Apple refuses localhost.
    const subject = contactUrl.startsWith('https://') ? contactUrl : 'mailto:noti@example.com';
    this.sender =
      sender ??
      (async ({ endpoint, p256dh, auth }, payload) => {
        await sendNotification({ endpoint, keys: { p256dh, auth } }, payload, {
          vapidDetails: { subject, ...keys },
          TTL: TTL_SECONDS,
          urgency: 'high',
          timeout: 10_000,
        });
      });
  }

  async send(userId: string, n: Notification) {
    const place = n.parentName === null ? `#${n.sourceName}` : `#${n.parentName} › ${n.sourceName}`;
    const payload = JSON.stringify({
      id: n.id,
      title: `${n.authorName} · ${place}`,
      body: [...n.content].slice(0, MAX_BODY).join(''),
      icon: n.authorAvatar,
      image: n.images[0],
      url: n.url,
    });
    const results = await Promise.allSettled(
      this.store.pushSubscriptions(userId).map(async (subscription) => {
        try {
          await this.sender(subscription, payload);
        } catch (err) {
          // The browser dropped this subscription for good.
          const gone = err instanceof WebPushError && [404, 410].includes(err.statusCode);
          if (!gone) throw err;
          this.store.deletePushSubscription(subscription.endpoint);
        }
      }),
    );
    for (const r of results) if (r.status === 'rejected') throw describe(r.reason);
  }
}

/** WebPushError carries the endpoint, which must stay out of the logs. */
function describe(err: unknown): Error {
  if (err instanceof WebPushError) return new Error(`Push service answered ${err.statusCode}`);
  return err instanceof Error ? err : new Error(String(err));
}
