import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Collection, DiscordAPIError, RESTJSONErrorCodes, type Client } from 'discord.js';
import { beforeEach, expect, test, vi } from 'vitest';
import { DiscordBot } from '../src/discord/bot.js';
import type { IncomingMessage } from '../src/discord/gateway.js';

const GUILD = '900000000000000001';
const BOT = '900000000000000002';
const CHANNEL = '900000000000000003';

const author = { id: '1', displayName: 'Nam', avatarUrl: 'https://cdn.test/nam.png', roleIds: [] };
const post = {
  author,
  badge: '🍳',
  caption: 'Phở',
  photos: [{ data: Buffer.from('x'), name: 'cooking-1.jpg' }],
};

/** What Discord has: webhooks in one channel, and what was sent through them. */
let hooks: Collection<string, any>;
let sent: { hook: string; options: any }[];
let channel: any;
let bot: DiscordBot;
let client: Client;
let heard: IncomingMessage[];

function fakeMessage(webhookId: string | null) {
  const user = { id: webhookId ?? '7', displayName: 'x', displayAvatarURL: () => '' };
  return {
    id: 'm1',
    guildId: GUILD,
    webhookId,
    inGuild: () => true,
    system: false,
    channel,
    author: user,
    member: null,
    cleanContent: 'text',
    attachments: new Collection<string, any>(),
    embeds: [] as any[],
    messageSnapshots: new Collection<string, any>(),
    url: 'https://discord.test/m1',
    createdTimestamp: 1,
    mentions: { everyone: false, users: new Collection(), roles: new Collection() },
  };
}

function addHook(id: string, owner: string) {
  const hook = {
    id,
    owner: { id: owner },
    isIncoming: () => true,
    send: vi.fn(async (options: any) => {
      if (!hooks.has(id)) {
        const raw = { code: RESTJSONErrorCodes.UnknownWebhook, message: 'Unknown Webhook' };
        throw new DiscordAPIError(raw, raw.code, 404, 'POST', '', {});
      }
      sent.push({ hook: id, options });
      return fakeMessage(id);
    }),
  };
  hooks.set(id, hook);
  return hook;
}

beforeEach(async () => {
  hooks = new Collection();
  sent = [];
  heard = [];
  let made = 0;
  channel = {
    id: CHANNEL,
    name: 'chan',
    parentId: null,
    guildId: GUILD,
    isDMBased: () => false,
    isSendable: () => true,
    isThread: () => false,
    fetchWebhooks: vi.fn(async () => hooks.clone()),
    createWebhook: vi.fn(async () => addHook(`own${++made}`, BOT)),
  };
  bot = new DiscordBot('token', GUILD, (err) => {
    throw err;
  });
  client = (bot as unknown as { client: Client }).client;
  client.user = { id: BOT } as Client['user'];
  client.guilds.cache.set(GUILD, {} as never);
  client.channels.fetch = async () => channel;
  client.login = async () => {
    client.emit('clientReady', client as Client<true>);
    return '';
  };
  await bot.start({
    onMessage: (message) => void heard.push(message),
    onMessagesDeleted: () => {},
    onMemberRemoved: () => {},
    onSourceDeleted: () => {},
  });
});

test('posts under the name and picture of the member, pinging nobody', async () => {
  const message = await bot.post(CHANNEL, post);
  expect(sent[0]!.options).toMatchObject({
    username: 'Nam',
    avatarURL: author.avatarUrl,
    content: '🍳 Phở',
    files: [{ name: 'cooking-1.jpg' }],
    allowedMentions: { parse: [] },
  });
  expect(message).toMatchObject({ id: 'm1', authorId: '1', authorName: 'Nam', content: 'Phở' });
});

test('names the member in the text when Discord refuses the name', async () => {
  await bot.post(CHANNEL, { ...post, author: { ...author, displayName: 'Discord fan' } });
  expect(sent[0]!.options).toMatchObject({ username: undefined, content: '🍳 <@1> Phở' });
});

test('makes one webhook and keeps to it, leaving those of others alone', async () => {
  addHook('foreign', '555');
  await Promise.all([bot.post(CHANNEL, post), bot.post(CHANNEL, post)]);
  await bot.post(CHANNEL, post);
  expect(sent.map((s) => s.hook)).toEqual(['own1', 'own1', 'own1']);
  expect(channel.createWebhook).toHaveBeenCalledTimes(1);
});

test('finds its webhook again after a restart', async () => {
  addHook('earlier', BOT);
  await bot.post(CHANNEL, post);
  expect(sent[0]!.hook).toBe('earlier');
  expect(channel.createWebhook).not.toHaveBeenCalled();
});

test('makes a new webhook when someone deleted the old one', async () => {
  await bot.post(CHANNEL, post);
  hooks.clear();
  await bot.post(CHANNEL, post);
  expect(sent.map((s) => s.hook)).toEqual(['own1', 'own2']);
});

test('does not report its own posts again, but does those of other webhooks', async () => {
  await bot.post(CHANNEL, post);
  client.emit('messageCreate', fakeMessage('own1') as never);
  expect(heard).toEqual([]);
  client.emit('messageCreate', fakeMessage('foreign') as never);
  expect(heard).toHaveLength(1);
});

test('posts to a thread through the webhook of its parent', async () => {
  const thread = { ...channel, id: '9', parent: channel, isThread: () => true };
  client.channels.fetch = (async () => thread) as never;
  await bot.post('9', post);
  expect(sent[0]).toMatchObject({ hook: 'own1', options: { threadId: '9' } });
});

const PROXY = 'https://media.discordapp.net/attachments/1/2';
const upload = (name: string, over = {}) => ({
  contentType: 'image/png',
  spoiler: false,
  width: 1600,
  height: 1200,
  proxyURL: `${PROXY}/${name}?ex=1&is=2&hm=3&`,
  ...over,
});
const preview = (name: string) =>
  `${PROXY}/${name}?ex=1&is=2&hm=3&format=webp&width=800&height=600`;

test('takes along the pictures of a message, but no spoilers or other files', async () => {
  const message = fakeMessage(null);
  const files = [
    upload('a.png'),
    upload('hidden.png', { spoiler: true }),
    upload('clip.mp4', { contentType: 'video/mp4' }),
    upload('notes.txt', { contentType: null, width: null, height: null }),
  ];
  files.forEach((file, i) => message.attachments.set(`${i}`, file));
  const forwarded = new Collection([['0', upload('b.png')]]);
  message.messageSnapshots.set('0', { attachments: forwarded, embeds: [] });
  const thumbnail = upload('c.png');
  message.embeds.push(
    { image: null, thumbnail, data: { type: 'image' } },
    { image: null, thumbnail: upload('site-logo.png'), data: { type: 'link' } },
  );
  client.emit('messageCreate', message as never);
  expect(heard[0]!.images).toEqual(['a.png', 'b.png', 'c.png'].map(preview));
});

test('renews pictures in batches, keeping their size', async () => {
  const post = vi.fn(async (_route: string, { body }: any) => ({
    refreshed_urls: body.attachment_urls.map((original: string) => ({
      original,
      refreshed: `${original}?ex=7&is=8&hm=9&`,
    })),
  }));
  client.rest.post = post as never;
  const images = Array.from({ length: 60 }, (_, i) => preview(`${i}.png`));
  const renewed = await bot.renewImages(images);
  expect(post.mock.calls.map(([, { body }]) => body.attachment_urls.length)).toEqual([50, 10]);
  expect(post.mock.calls[0]![1].body.attachment_urls[0]).toBe(
    'https://cdn.discordapp.com/attachments/1/2/0.png',
  );
  expect(renewed.size).toBe(60);
  expect(renewed.get(images[59]!)).toBe(
    `${PROXY}/59.png?ex=7&is=8&hm=9&format=webp&width=800&height=600`,
  );
});

test('asks Discord about an outsider once, until they join', async () => {
  const raw = { code: RESTJSONErrorCodes.UnknownMember, message: 'Unknown Member' };
  const fetch = vi.fn(async (_id: string): Promise<unknown> => {
    throw new DiscordAPIError(raw, raw.code, 404, 'GET', '', {});
  });
  client.guilds.cache.set(GUILD, { members: { fetch } } as never);
  for (let i = 0; i < 5; i++) expect(await bot.getMember('5')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);

  const joined = {
    id: '5',
    guild: { id: GUILD },
    displayName: 'New',
    displayAvatarURL: () => '',
    roles: { cache: new Collection() },
  };
  fetch.mockImplementation(async () => joined);
  client.emit('guildMemberAdd', joined as never);
  expect(await bot.getMember('5')).toMatchObject({ displayName: 'New' });
});

test('takes photos only from members who have accepted the rules', async () => {
  const member = { id: '5', pending: true, isCommunicationDisabled: () => false };
  const members = { fetch: async () => member, fetchMe: async () => ({ id: BOT }) };
  client.guilds.cache.set(GUILD, { members } as never);
  channel.permissionsFor = () => ({ has: () => true });
  channel.isVoiceBased = () => false;
  expect(await bot.postTarget('5', CHANNEL)).toBeNull();
  member.pending = false;
  expect(await bot.postTarget('5', CHANNEL)).toBe('chan');
});

/** Counts what reaches a Discord that answers in its own way. */
async function discordThat(answer: (res: ServerResponse) => void) {
  let received = 0;
  const server = createServer((req, res) => {
    req.resume().on('end', () => (received++, answer(res)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  client.rest.options.api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = () => (server.closeAllConnections(), server.close());
  return { received: () => received, stop };
}

const WEBHOOK = '/webhooks/900000000000000004/token';

test.each([
  ['fails after taking it', (res: ServerResponse) => res.writeHead(502).end()],
  ['drops the connection', (res: ServerResponse) => res.destroy()],
])('sends a post once when Discord %s', async (_, answer) => {
  const discord = await discordThat(answer);
  await expect(client.rest.post(WEBHOOK, { body: {}, auth: false })).rejects.toThrow();
  expect(discord.received()).toBe(1);
  discord.stop();
});

test('sends a post once when Discord is slow, and waits for it', async () => {
  client.rest.options.timeout = 50;
  const slow = (res: ServerResponse) =>
    setTimeout(() => res.setHeader('content-type', 'application/json').end('{"id":"1"}'), 300);
  const discord = await discordThat(slow);
  const sending = client.rest.post(WEBHOOK, { body: {}, auth: false });
  await expect(sending).resolves.toEqual({ id: '1' });
  expect(discord.received()).toBe(1);
  discord.stop();
});

test('still asks again when a question to Discord fails', async () => {
  const discord = await discordThat((res) => res.writeHead(502).end());
  await expect(client.rest.get('/users/1', { auth: false })).rejects.toThrow();
  expect(discord.received()).toBe(4);
  discord.stop();
});
