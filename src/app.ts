import { existsSync } from 'node:fs';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { Auth, CLIENTS } from './auth.js';
import type { DiscordGateway } from './discord/gateway.js';
import type { OAuthProvider } from './discord/oauth.js';
import { heicToJpeg } from './heic.js';
import { CLOSE, Hub } from './hub.js';
import { renewImages } from './images.js';
import { Notifier } from './notifier.js';
import {
  ACTIVITIES,
  BADGES,
  MAX_CAPTION,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS,
  MAX_POST_BYTES,
  photoExtension,
} from './posts.js';
import { isPushEndpoint, Push, type PushSender } from './push.js';
import { MODES, resolveMode } from './rules.js';
import type { Store } from './store.js';

const MOBILE_REDIRECT = 'w4gznoti://auth';
const WS_AUTH_TIMEOUT_MS = 10_000;
const SWEEP_MS = 30_000;
/** HEIC photos one member can have waiting. The app sends them one by one. */
const MAX_IN_LINE = 3;
/** How often one member can post to Discord. */
const POSTS = { max: 5, timeWindow: '10 minutes' };

/**
 * Where a reverse proxy of ours can connect from: this machine or its private network.
 * The visitor is the last address in X-Forwarded-For that is not one of these. What comes
 * before it was sent by the visitor, who could name a new address each time and so never
 * reach a rate limit.
 */
const OUR_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

declare module 'fastify' {
  interface FastifyRequest {
    userId: string;
  }
}

export interface AppOptions {
  store: Store;
  gateway: DiscordGateway;
  oauth: OAuthProvider;
  webUrl: string;
  /** Folder with the built Flutter web app; served when it exists. */
  webDist?: string;
  /** Whether visitors come in through a reverse proxy, which names them in X-Forwarded-For. */
  trustProxy?: boolean;
  logger?: boolean;
  /** Also notify members about what they write themselves, to try things out alone. */
  notifyOwnMessages?: boolean;
  /** The channel that photos from the yard go to. Without one, nobody can share any. */
  challengeChannel?: string;
  /** Replaces the real push services in tests. */
  pushSender?: PushSender;
}

const secretValue = z.string().min(20).max(128);
const loginQuery = z.object({
  client: z.enum(CLIENTS),
  challenge: z.string().regex(/^[\w-]{43}$/),
});
const callbackQuery = z.object({ state: secretValue, code: z.string().max(512).optional() });
const exchangeBody = z.object({ code: secretValue, verifier: secretValue });
const sourceParams = z.object({ id: z.string().regex(/^\d{1,20}$/) });
const modeBody = z.object({ mode: z.enum(MODES) });
const notificationId = z.coerce.number().int().positive();
const listQuery = z.object({
  before: notificationId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const readBody = z.union([
  z.strictObject({ id: notificationId }),
  z.strictObject({ upToId: notificationId }),
]);
const pushEndpoint = z.string().max(2048).refine(isPushEndpoint);
const pushBody = z.object({
  endpoint: pushEndpoint,
  keys: z.object({
    p256dh: z.string().regex(/^[\w-]{87}=?$/),
    auth: z.string().regex(/^[\w-]{22}={0,2}$/),
  }),
});
const pushReadBody = z.object({ endpoint: pushEndpoint, id: notificationId });
const postParams = z.object({ activity: z.enum(ACTIVITIES) });
const caption = z.string().trim().max(MAX_CAPTION);
const wsAuth = z.object({ type: z.literal('auth'), token: secretValue });

function bearer(req: FastifyRequest): string {
  return /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

export async function buildApp(opts: AppOptions) {
  const { store, gateway } = opts;
  const app = Fastify({
    trustProxy: opts.trustProxy ? OUR_PROXIES : false,
    logger: opts.logger
      ? {
          serializers: {
            // Query strings on the login routes carry one-time codes.
            req: (req) => ({ method: req.method, url: req.url?.split('?')[0] }),
          },
        }
      : false,
  });
  const auth = new Auth(store, opts.oauth, {
    web: `${opts.webUrl}/`,
    mobile: MOBILE_REDIRECT,
  });
  const hub = new Hub();
  const push = new Push(store, opts.webUrl, opts.pushSender);
  const notifier = new Notifier(
    store,
    hub,
    gateway,
    push,
    (err) => app.log.error(err),
    opts.notifyOwnMessages,
  );

  await app.register(cors, {
    origin: opts.webUrl,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
  });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  await app.register(multipart, {
    limits: {
      fileSize: MAX_PHOTO_BYTES,
      files: MAX_PHOTOS,
      fields: 1,
      fieldSize: MAX_CAPTION * 4,
    },
  });
  await app.register(websocket, { options: { maxPayload: 4096 } });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'bad_request' });
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'internal' : 'request_failed' });
  });

  /** The channel a member's photos go to, if they may post there. */
  async function postTarget(userId: string) {
    const id = opts.challengeChannel;
    const name = id && (await gateway.postTarget(userId, id));
    return id && name ? { id, name } : null;
  }

  app.get('/healthz', async () => ({ ok: true }));

  // Login

  const strict = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  app.get('/auth/login', strict, async (req, reply) => {
    const { client, challenge } = loginQuery.parse(req.query);
    return reply.redirect(auth.begin(client, challenge));
  });

  app.get('/auth/callback', strict, async (req, reply) => {
    const { state, code } = callbackQuery.parse(req.query);
    const target = await auth.complete(state, code);
    if (!target) return reply.code(400).send({ error: 'login_expired' });
    return reply.redirect(target);
  });

  app.post('/auth/exchange', strict, async (req, reply) => {
    const { code, verifier } = exchangeBody.parse(req.body);
    const token = auth.exchange(code, verifier);
    return token ? { token } : reply.code(400).send({ error: 'login_expired' });
  });

  app.post('/auth/logout', async (req, reply) => {
    auth.logout(bearer(req));
    return reply.code(204).send();
  });

  // The service worker has no session token. Its endpoint is a secret that only that
  // browser and we know, and it allows nothing more than marking as read.
  app.post('/push/read', async (req, reply) => {
    const { endpoint, id } = pushReadBody.parse(req.body);
    const userId = store.pushSubscriptionUser(endpoint);
    if (!userId) return reply.code(404).send({ error: 'unknown_subscription' });
    store.markRead(userId, { id });
    hub.send(userId, { type: 'read', id, unread: store.unreadCount(userId) });
    return reply.code(204).send();
  });

  // API for signed-in users

  await app.register(
    async (api) => {
      api.decorateRequest('userId', '');
      // The rate limit counts in onRequest. These checks come right after it and before the
      // body is read, so that requests they turn away are counted too.
      api.addHook('preParsing', async (req, reply) => {
        const userId = auth.userOf(bearer(req));
        if (!userId) return reply.code(401).send({ error: 'unauthorized' });
        req.userId = userId;
      });

      api.get('/me', async (req) => {
        const member = await gateway.getMember(req.userId);
        const channel = member && (await postTarget(member.id));
        return {
          guild: gateway.guild(),
          member: member && {
            id: member.id,
            name: member.displayName,
            avatarUrl: member.avatarUrl,
          },
          /** Channel names by activity; null where the member cannot post. */
          posts: Object.fromEntries(ACTIVITIES.map((a) => [a, channel?.name ?? null])),
        };
      });

      // Everything below is for members of the server only.
      await api.register(async (members) => {
        members.addHook('preParsing', async (req, reply) => {
          if (!(await gateway.getMember(req.userId))) {
            return reply.code(403).send({ error: 'not_member' });
          }
        });

        members.get('/sources', async (req) => {
          const modes = store.modesOf(req.userId);
          const sources = await gateway.listSources(req.userId, [...modes.keys()]);
          const parents = new Map(sources.map((s) => [s.id, s.parentId]));
          const pathOf = (id: string) => {
            const path: string[] = [];
            for (let at: string | null = id; at; at = parents.get(at) ?? null) path.push(at);
            return path;
          };
          return {
            sources: sources.map((s) => ({
              ...s,
              mode: modes.get(s.id) ?? null,
              effective: resolveMode(pathOf(s.id), modes),
            })),
          };
        });

        members.put('/subscriptions/:id', async (req, reply) => {
          const { id } = sourceParams.parse(req.params);
          const { mode } = modeBody.parse(req.body);
          if (!(await gateway.canView(req.userId, id))) {
            return reply.code(404).send({ error: 'unknown_source' });
          }
          store.setMode(req.userId, id, mode);
          return reply.code(204).send();
        });

        members.delete('/subscriptions/:id', async (req, reply) => {
          store.clearMode(req.userId, sourceParams.parse(req.params).id);
          return reply.code(204).send();
        });

        // Lets the app show a HEIC photo before it is sent, which browsers cannot do.
        members.addContentTypeParser(
          'image/heic',
          { parseAs: 'buffer', bodyLimit: MAX_PHOTO_BYTES },
          (_req, body, done) => done(null, body),
        );
        const conversion = { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } };
        /** Photos in line by member. All members share the line, so nobody may fill it. */
        const converting = new Map<string, number>();

        members.post('/photos/jpeg', conversion, async (req, reply) => {
          if (!(await postTarget(req.userId))) {
            return reply.code(404).send({ error: 'no_channel' });
          }
          if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'not_a_photo' });
          const inLine = converting.get(req.userId) ?? 0;
          if (inLine >= MAX_IN_LINE) return reply.code(429).send({ error: 'busy' });
          converting.set(req.userId, inLine + 1);
          const jpeg = await heicToJpeg(req.body).finally(() => {
            const left = converting.get(req.userId)! - 1;
            if (left) converting.set(req.userId, left);
            else converting.delete(req.userId);
          });
          if (!jpeg) return reply.code(415).send({ error: 'not_a_photo' });
          return reply.type('image/jpeg').send(jpeg);
        });

        const posting = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

        // By member and not by address, which changes with every network they join.
        const countPost = app.createRateLimit({ ...POSTS, keyGenerator: (req) => req.userId });

        members.post('/posts/:activity', posting, async (req, reply) => {
          const { activity } = postParams.parse(req.params);
          const photos: { data: Buffer; name: string }[] = [];
          let total = 0;
          let text = '';
          for await (const part of req.parts()) {
            if (part.type === 'file') {
              const data = await part.toBuffer();
              total += data.length;
              if (total > MAX_POST_BYTES) return reply.code(413).send({ error: 'too_large' });
              const extension = photoExtension(data);
              if (!extension) return reply.code(415).send({ error: 'not_a_photo' });
              photos.push({ data, name: `${activity}-${photos.length + 1}.${extension}` });
            } else if (part.fieldname === 'caption') {
              text = caption.parse(part.value);
            }
          }
          if (!photos.length) return reply.code(415).send({ error: 'not_a_photo' });

          const author = await gateway.getMember(req.userId);
          const channel = await postTarget(req.userId);
          if (!author || !channel) return reply.code(404).send({ error: 'no_channel' });
          const count = await countPost(req);
          if (!count.isAllowed && count.isExceeded) {
            return reply.code(429).send({ error: 'too_many_posts' });
          }

          const message = await gateway.post(channel.id, {
            author,
            badge: BADGES[activity],
            caption: text,
            photos,
          });
          // The webhook hides who posted, should anyone need to know.
          req.log.info({ userId: author.id, messageId: message.id }, 'photos posted');
          // It is on Discord by now: failing here would only make the member send it twice.
          await notifier.onMessage(message).catch((err) => app.log.error(err));
          return reply.code(204).send();
        });

        members.get('/push', async () => ({ publicKey: push.publicKey }));

        members.put('/push', async (req, reply) => {
          const { endpoint, keys } = pushBody.parse(req.body);
          auth.savePush(bearer(req), { endpoint, ...keys });
          return reply.code(204).send();
        });

        members.post('/push/remove', async (req, reply) => {
          const { endpoint } = z.object({ endpoint: pushEndpoint }).parse(req.body);
          if (store.pushSubscriptionUser(endpoint) === req.userId) {
            store.deletePushSubscription(endpoint);
          }
          return reply.code(204).send();
        });

        members.get('/notifications', async (req) => {
          const { before, limit } = listQuery.parse(req.query);
          const notifications = store.listNotifications(req.userId, limit, before);
          return {
            // The list matters more than its pictures.
            notifications: await renewImages(notifications, gateway, store).catch((err) => {
              req.log.error(err);
              return notifications;
            }),
            unread: store.unreadCount(req.userId),
          };
        });

        members.post('/notifications/read', async (req, reply) => {
          const target = readBody.parse(req.body);
          store.markRead(req.userId, target);
          // Keeps the member's other windows and devices in step.
          hub.send(req.userId, {
            type: 'read',
            ...target,
            unread: store.unreadCount(req.userId),
          });
          return reply.code(204).send();
        });

        members.delete('/notifications/:id', async (req, reply) => {
          const { id } = z.object({ id: notificationId }).parse(req.params);
          store.deleteNotification(req.userId, id);
          hub.send(req.userId, {
            type: 'removed',
            ids: [id],
            unread: store.unreadCount(req.userId),
          });
          return reply.code(204).send();
        });
      });
    },
    { prefix: '/api' },
  );

  // Realtime. The first frame carries the token, which keeps it out of URLs and logs.

  app.get('/ws', { websocket: true }, (socket) => {
    const timer = setTimeout(() => socket.close(CLOSE.unauthorized), WS_AUTH_TIMEOUT_MS);
    socket.on('close', () => clearTimeout(timer));
    socket.on('error', () => socket.terminate());
    socket.once('message', async (raw) => {
      clearTimeout(timer);
      try {
        const { token } = wsAuth.parse(JSON.parse(raw.toString()));
        const userId = auth.userOf(token);
        if (!userId) return socket.close(CLOSE.unauthorized);
        if (!(await gateway.getMember(userId))) return socket.close(CLOSE.notMember);
        if (socket.readyState === socket.OPEN) hub.add(userId, socket, token);
      } catch (err) {
        const invalid = err instanceof ZodError || err instanceof SyntaxError;
        if (!invalid) app.log.error(err);
        socket.close(invalid ? CLOSE.unauthorized : 1011);
      }
    });
  });

  const sweeper = setInterval(() => hub.sweep((t) => auth.userOf(t) !== null), SWEEP_MS);
  app.addHook('onClose', async () => clearInterval(sweeper));

  if (opts.webDist && existsSync(opts.webDist)) {
    await app.register(fastifyStatic, { root: opts.webDist });
  }

  return { app, notifier };
}
