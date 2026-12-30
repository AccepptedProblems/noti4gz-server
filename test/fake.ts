import { createHash } from 'node:crypto';
import { buildApp } from '../src/app.js';
import type {
  DiscordGateway,
  IncomingMessage,
  Member,
  PhotoPost,
  Source,
} from '../src/discord/gateway.js';
import type { PushSender } from '../src/push.js';
import { Store } from '../src/store.js';

export const ALICE = '100000000000000001';
export const BOB = '100000000000000002';
export const OUTSIDER = '100000000000000009';
export const ROLE = '300000000000000001';

export const CATEGORY = '20';
export const CHANNEL = '21';
export const THREAD = '211';
export const PRIVATE = '22';

export class FakeGateway implements DiscordGateway {
  members = new Map<string, Member>(
    [ALICE, BOB].map((id) => [id, { id, displayName: id, avatarUrl: '', roleIds: [ROLE] }]),
  );
  sources: Source[] = [
    { id: CATEGORY, type: 'category', name: 'cat', parentId: null },
    { id: CHANNEL, type: 'channel', name: 'chan', parentId: CATEGORY },
    { id: THREAD, type: 'thread', name: 'thr', parentId: CHANNEL },
    { id: PRIVATE, type: 'channel', name: 'secret', parentId: CATEGORY },
  ];
  /** `${userId}:${sourceId}` pairs that are off limits. */
  hidden = new Set<string>([`${ALICE}:${PRIVATE}`]);

  /** Everything posted, by channel. */
  posted: [string, PhotoPost][] = [];

  async start() {}
  async stop() {}
  guild() {
    return { name: 'Server', iconUrl: null };
  }
  async getMember(userId: string) {
    if (userId === 'boom') throw new Error('Discord is down');
    return this.members.get(userId) ?? null;
  }
  async canView(userId: string, sourceId: string) {
    return (
      this.members.has(userId) &&
      this.sources.some((s) => s.id === sourceId) &&
      !this.hidden.has(`${userId}:${sourceId}`)
    );
  }
  async listSources(userId: string) {
    return this.sources.filter((s) => !this.hidden.has(`${userId}:${s.id}`));
  }
  async postTarget(userId: string, channelId: string) {
    const channel = this.sources.find((s) => s.id === channelId);
    return channel && (await this.canView(userId, channelId)) ? channel.name : null;
  }
  /** What `renewImages` was asked for; it signs until the year 2106. */
  renewed: string[] = [];
  async renewImages(images: readonly string[]) {
    this.renewed.push(...images);
    if (images.some((i) => i.includes('boom'))) throw new Error('Discord is down');
    return new Map(images.map((i) => [i, i.replace(/ex=\w+/, 'ex=ffffffff')]));
  }
  async post(channelId: string, post: PhotoPost) {
    this.posted.push([channelId, post]);
    const { id: authorId, displayName: authorName } = post.author;
    return message({ path: [channelId, CATEGORY], authorId, authorName, content: post.caption });
  }
}

export async function setup(
  pushSender: PushSender = async () => {},
  notifyOwnMessages = false,
  challengeChannel: string | undefined = CHANNEL,
) {
  const store = new Store(':memory:');
  const gateway = new FakeGateway();
  const { app, notifier } = await buildApp({
    store,
    gateway,
    oauth: {
      authorizeUrl: (state) => `https://discord.test/authorize?state=${state}`,
      // In tests the Discord code simply is the user id.
      identify: async (code) => code,
    },
    webUrl: 'http://app.test',
    pushSender,
    notifyOwnMessages,
    challengeChannel,
  });

  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  /** Goes through login up to the one-time code the app receives. */
  async function loginCode(userId: string, client = 'web') {
    const login = await app.inject(`/auth/login?client=${client}&challenge=${challenge}`);
    const state = new URL(login.headers.location as string).searchParams.get('state')!;
    const callback = await app.inject(`/auth/callback?state=${state}&code=${userId}`);
    const target = new URL(callback.headers.location as string);
    return { target, state, code: target.searchParams.get('login_code')! };
  }

  const exchange = (code: string, v = verifier) =>
    app.inject({ method: 'POST', url: '/auth/exchange', payload: { code, verifier: v } });

  async function signIn(userId: string) {
    const { code } = await loginCode(userId);
    const token = (await exchange(code)).json().token as string;
    const headers = { authorization: `Bearer ${token}` };
    return {
      token,
      get: (url: string) => app.inject({ url, headers }),
      send: (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
        app.inject({ method, url, headers, payload }),
    };
  }

  return { app, store, gateway, notifier, challenge, loginCode, exchange, signIn };
}

let nextId = 1;
export function message(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    id: `m${nextId++}`,
    path: [CHANNEL, CATEGORY],
    sourceName: 'chan',
    parentName: null,
    authorId: '100000000000000099',
    authorName: 'Author',
    authorAvatarUrl: '',
    content: 'hello',
    images: [],
    url: 'https://discord.com/channels/1/2/3',
    createdAt: Date.now(),
    mentionsEveryone: false,
    mentionedUserIds: [],
    mentionedRoleIds: [],
    ...over,
  };
}
