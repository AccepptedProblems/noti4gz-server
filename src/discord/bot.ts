import {
  ChannelType,
  Client,
  DefaultRestOptions,
  DiscordAPIError,
  EmbedType,
  Events,
  GatewayIntentBits,
  Options,
  Partials,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type RESTOptions,
  type TextChannel,
  type Webhook,
  type WebhookType,
} from 'discord.js';
import { MAX_IMAGES, previewUrl, uploadUrl, withSignature } from '../images.js';
import { posterName } from '../posts.js';
import type {
  DiscordGateway,
  GatewayHandlers,
  IncomingMessage,
  Member,
  PhotoPost,
  Source,
  SourceType,
} from './gateway.js';

const WEBHOOK_NAME = 'w4gz-noti';

/** What Discord renews in one request, and how long a list may wait for it. */
const RENEW_BATCH = 50;
const RENEW_TIMEOUT_MS = 3000;

/** How long to believe that someone is not in the server, unless they join. */
const OUTSIDER_MS = 60_000;

/** How long Discord may take for a post, as photos go up slowly from a home server. */
const POST_TIMEOUT_MS = 60_000;

/**
 * discord.js repeats a request that got no good answer. Discord may have taken a post by
 * then, and would show it up to four times, so these are sent only once.
 */
const makeRequest: RESTOptions['makeRequest'] = async (url, init) => {
  const isPost = init.method === 'POST' && /\/webhooks\/\d+\//.test(url);
  if (!isPost) return DefaultRestOptions.makeRequest(url, init);
  const signal = AbortSignal.timeout(POST_TIMEOUT_MS);
  const res = await DefaultRestOptions.makeRequest(url, { ...init, signal }).catch((cause) => {
    // A new error, as discord.js tells by the old one whether to repeat.
    throw new Error('Discord did not answer a post', { cause });
  });
  if (res.status >= 500) throw new Error(`Discord answered a post with ${res.status}`);
  return res;
};

const NOT_FOUND = new Set<number | string>([
  RESTJSONErrorCodes.UnknownMember,
  RESTJSONErrorCodes.UnknownUser,
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
]);

/** null for "does not exist or no access"; real failures still throw. */
async function orNull<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof DiscordAPIError && (err.status === 404 || NOT_FOUND.has(err.code))) {
      return null;
    }
    throw err;
  }
}

export class DiscordBot implements DiscordGateway {
  private readonly client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    rest: { makeRequest },
    // Needed to hear about deletions of messages that are not cached.
    partials: [Partials.Message],
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
  });

  /** By channel. They let photos go out under the name and picture of the member. */
  private readonly webhooks = new Map<string, Promise<Webhook<WebhookType.Incoming>>>();
  private readonly webhookIds = new Set<string>();

  /** Who is not in the server, and until when to believe it. Oldest first. */
  private readonly outsiders = new Map<string, number>();

  constructor(
    private readonly token: string,
    private readonly guildId: string,
    private readonly onError: (err: unknown) => void,
  ) {}

  async start(handlers: GatewayHandlers) {
    const { client, guildId } = this;
    client.on(Events.Error, this.onError);

    client.on(Events.MessageCreate, (message) => {
      if (!message.inGuild() || message.guildId !== guildId) return;
      if (message.system || message.author.id === client.user?.id) return;
      // `post` already returned these, with the member as their author.
      if (message.webhookId && this.webhookIds.has(message.webhookId)) return;
      Promise.resolve(handlers.onMessage(toIncoming(message))).catch(this.onError);
    });
    client.on(Events.MessageDelete, (message) => {
      if (message.guildId === guildId) handlers.onMessagesDeleted([message.id]);
    });
    client.on(Events.MessageBulkDelete, (messages, channel) => {
      if (channel.guildId === guildId) handlers.onMessagesDeleted([...messages.keys()]);
    });
    client.on(Events.GuildMemberAdd, (member) => {
      if (member.guild.id === guildId) this.outsiders.delete(member.id);
    });
    client.on(Events.GuildMemberRemove, (member) => {
      if (member.guild.id === guildId) handlers.onMemberRemoved(member.id);
    });
    client.on(Events.ChannelDelete, (channel) => {
      if (!channel.isDMBased() && channel.guildId === guildId) handlers.onSourceDeleted(channel.id);
    });
    client.on(Events.ThreadDelete, (thread) => {
      if (thread.guildId === guildId) handlers.onSourceDeleted(thread.id);
    });

    const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
    await client.login(this.token);
    await ready;
    if (!client.guilds.cache.has(guildId)) {
      await client.destroy();
      throw new Error(`The bot is not in server ${guildId}. Invite it first, see README.`);
    }
  }

  async stop() {
    await this.client.destroy();
  }

  guild() {
    const guild = this.requireGuild();
    return { name: guild.name, iconUrl: guild.iconURL({ size: 128, extension: 'png' }) };
  }

  async getMember(userId: string): Promise<Member | null> {
    const member = await this.fetchMember(userId);
    return (
      member && {
        id: member.id,
        displayName: member.displayName,
        avatarUrl: member.displayAvatarURL({ size: 128, extension: 'png' }),
        roleIds: [...member.roles.cache.keys()],
      }
    );
  }

  async canView(userId: string, sourceId: string) {
    const member = await this.fetchMember(userId);
    const channel = await this.fetchChannel(sourceId);
    return !!member && !!channel && canRead(member, channel);
  }

  async listSources(userId: string, alsoInclude: readonly string[]): Promise<Source[]> {
    const guild = this.requireGuild();
    const [member, me] = await Promise.all([this.fetchMember(userId), guild.members.fetchMe()]);
    if (!member) return [];

    // Archived threads are not cached, so look up the ones the member has a setting on.
    const missing = alsoInclude.filter((id) => !guild.channels.cache.has(id));
    const archived = await Promise.all(missing.map((id) => this.fetchChannel(id)));

    const channels = [...guild.channels.cache.values(), ...archived.filter((c) => c !== null)];
    const visible = await Promise.all(
      channels.map(async (c) => {
        if (!sourceType(c)) return false;
        // A channel the bot cannot read would never produce a notification.
        return (await canRead(me, c)) && (await canRead(member, c));
      }),
    );
    return channels
      .filter((_, i) => visible[i])
      .sort((a, b) => position(a) - position(b))
      .map((c) => ({ id: c.id, type: sourceType(c)!, name: c.name, parentId: c.parentId }));
  }

  async postTarget(userId: string, channelId: string) {
    const [member, me, channel] = await Promise.all([
      this.fetchMember(userId),
      this.requireGuild().members.fetchMe(),
      this.fetchChannel(channelId),
    ]);
    if (!member || !channel?.isSendable()) return null;
    const ready =
      channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageWebhooks) &&
      (await canRead(me, channel));
    return ready && (await canPost(member, channel)) ? channel.name : null;
  }

  async post(channelId: string, { author, badge, caption, photos }: PhotoPost) {
    const channel = await this.fetchChannel(channelId);
    if (!channel?.isSendable()) throw new Error(`Cannot send to channel ${channelId}`);
    // A thread has no webhooks of its own, but takes messages through its parent's.
    const home = channel.isThread() ? channel.parent : channel;
    if (!home) throw new Error(`Thread ${channelId} has no parent channel`);

    const username = posterName(author.displayName);
    const send = async () =>
      (await this.webhookOf(home)).send({
        username,
        avatarURL: author.avatarUrl || undefined,
        content: `${badge} ${username ? '' : `<@${author.id}> `}${caption}`.trim(),
        files: photos.map(({ data, name }) => ({ attachment: data, name })),
        threadId: channel.isThread() ? channel.id : undefined,
        // Nobody gets pinged through the caption.
        allowedMentions: { parse: [] },
      });
    const message = await send().catch((err) => {
      // Someone deleted the webhook on Discord, so make a new one.
      if (!(err instanceof DiscordAPIError)) throw err;
      if (err.code !== RESTJSONErrorCodes.UnknownWebhook) throw err;
      this.webhooks.delete(home.id);
      return send();
    });
    if (!message.inGuild()) throw new Error('Discord returned a message from outside the server');
    return {
      ...toIncoming(message),
      authorId: author.id,
      authorName: author.displayName,
      authorAvatarUrl: author.avatarUrl,
      content: caption || photos.map((p) => p.name).join(', '),
      mentionsEveryone: false,
      mentionedUserIds: [],
      mentionedRoleIds: [],
    };
  }

  async renewImages(images: readonly string[]) {
    const uploads = [...new Set(images.map(uploadUrl))];
    const batches: string[][] = [];
    while (uploads.length) batches.push(uploads.splice(0, RENEW_BATCH));
    const signal = AbortSignal.timeout(RENEW_TIMEOUT_MS);
    const answers = await Promise.all(
      batches.map(
        (attachment_urls) =>
          this.client.rest.post('/attachments/refresh-urls', {
            body: { attachment_urls },
            signal,
          }) as Promise<{ refreshed_urls: { original: string; refreshed: string }[] }>,
      ),
    );
    const renewed = new Map(
      answers.flatMap((a) => a.refreshed_urls).map((u) => [u.original, u.refreshed]),
    );
    return new Map(
      images.flatMap((image): [string, string][] => {
        const url = renewed.get(uploadUrl(image));
        return url ? [[image, withSignature(image, url)]] : [];
      }),
    );
  }

  /** The bot's own webhook in a channel, made on first use. */
  private webhookOf(channel: WebhookHome) {
    let webhook = this.webhooks.get(channel.id);
    if (!webhook) {
      webhook = this.openWebhook(channel);
      this.webhooks.set(channel.id, webhook);
      webhook.catch(() => this.webhooks.delete(channel.id));
    }
    return webhook;
  }

  private async openWebhook(channel: WebhookHome) {
    const existing = await channel.fetchWebhooks();
    const own = existing.find((w) => w.isIncoming() && w.owner?.id === this.client.user?.id);
    const webhook = own?.isIncoming() ? own : await channel.createWebhook({ name: WEBHOOK_NAME });
    this.webhookIds.add(webhook.id);
    return webhook;
  }

  private requireGuild(): Guild {
    const guild = this.client.guilds.cache.get(this.guildId);
    if (!guild) throw new Error('Discord server is not available');
    return guild;
  }

  /**
   * Members are cached, and the GuildMembers intent keeps that fresh. Outsiders are
   * remembered here, or they could keep the bot busy asking Discord about them.
   */
  private async fetchMember(userId: string) {
    const guild = this.requireGuild();
    if ((this.outsiders.get(userId) ?? 0) > Date.now()) return null;
    const member = await orNull(guild.members.fetch(userId));
    if (!member) {
      const now = Date.now();
      for (const [id, until] of this.outsiders) {
        if (until > now) break;
        this.outsiders.delete(id);
      }
      this.outsiders.delete(userId);
      this.outsiders.set(userId, now + OUTSIDER_MS);
    }
    return member;
  }

  private async fetchChannel(id: string): Promise<GuildBasedChannel | null> {
    const channel = await orNull(this.client.channels.fetch(id));
    return channel && !channel.isDMBased() && channel.guildId === this.guildId ? channel : null;
  }
}

/** A channel that can have webhooks. */
type WebhookHome = Pick<TextChannel, 'id' | 'fetchWebhooks' | 'createWebhook'>;

function position(channel: GuildBasedChannel): number {
  // Threads have no position: newest first.
  return channel.isThread() ? -(channel.createdTimestamp ?? 0) : channel.rawPosition;
}

function sourceType(channel: GuildBasedChannel): SourceType | null {
  if (channel.type === ChannelType.GuildCategory) return 'category';
  if (channel.isThread()) return 'thread';
  if (channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia) {
    return 'forum';
  }
  return channel.isTextBased() ? 'channel' : null;
}

/** Mirrors what the member can read in Discord itself. */
async function canRead(member: GuildMember, channel: GuildBasedChannel): Promise<boolean> {
  if (channel.type === ChannelType.GuildCategory) {
    const children = [...channel.children.cache.values()];
    return (await Promise.all(children.map((c) => canRead(member, c)))).some(Boolean);
  }
  const permissions = channel.permissionsFor(member);
  if (!permissions?.has(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory)) {
    return false;
  }
  if (channel.isVoiceBased()) return permissions.has(PermissionFlagsBits.Connect);
  if (channel.type === ChannelType.PrivateThread) {
    return (
      permissions.has(PermissionFlagsBits.ManageThreads) ||
      (await orNull(channel.members.fetch({ member: member.id }))) !== null
    );
  }
  return true;
}

/** Whether the member could send a photo there in Discord itself. */
async function canPost(member: GuildMember, channel: GuildBasedChannel): Promise<boolean> {
  const send = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  return (
    !member.isCommunicationDisabled() &&
    // Has yet to accept the rules of the server.
    !member.pending &&
    (channel.permissionsFor(member)?.has(send | PermissionFlagsBits.AttachFiles) ?? false) &&
    (await canRead(member, channel))
  );
}

function toIncoming(message: Message<true>): IncomingMessage {
  const { channel, author, member } = message;
  const parent = channel.isThread() ? channel.parent : null;
  const categoryId = channel.isThread() ? parent?.parentId : channel.parentId;
  const path = [channel.id, channel.isThread() ? channel.parentId : null, categoryId];
  return {
    id: message.id,
    path: path.filter((id) => typeof id === 'string'),
    sourceName: channel.name,
    parentName: parent?.name ?? null,
    authorId: author.id,
    authorName: member?.displayName ?? author.displayName,
    authorAvatarUrl: (member ?? author).displayAvatarURL({ size: 64, extension: 'png' }),
    content: describe(message),
    images: imagesOf(message),
    url: message.url,
    createdAt: message.createdTimestamp,
    mentionsEveryone: message.mentions.everyone,
    mentionedUserIds: [...message.mentions.users.keys()],
    mentionedRoleIds: [...message.mentions.roles.keys()],
  };
}

/** Pictures uploaded with a message, a forwarded one included, or shown in its embeds. */
function imagesOf(message: Message<true>): string[] {
  const parts = [message, ...message.messageSnapshots.values()];
  const uploads = parts
    .flatMap((part) => [...part.attachments.values()])
    // A spoiler is for the reader to uncover.
    .filter((a) => a.contentType?.startsWith('image/') && !a.spoiler);
  const embedded = parts
    .flatMap((part) => part.embeds)
    // The preview of a link to a picture is that picture.
    .map((e) => e.image ?? (e.data.type === EmbedType.Image ? e.thumbnail : null));
  return [...uploads, ...embedded]
    .flatMap((p) =>
      p?.proxyURL && p.width && p.height ? [previewUrl(p.proxyURL, p.width, p.height)] : [],
    )
    .slice(0, MAX_IMAGES);
}

/** Readable text for a message, including ones that have no text of their own. */
function describe(message: Message<true>): string {
  const text = message.cleanContent.replace(/<a?(:\w+:)\d+>/g, '$1').trim();
  if (text) return text;
  const embed = message.embeds[0];
  return (
    message.attachments.map((a) => a.name).join(', ') ||
    message.stickers.map((s) => s.name).join(', ') ||
    embed?.title ||
    embed?.description ||
    message.poll?.question.text ||
    message.messageSnapshots.first()?.content ||
    ''
  );
}
