import type { DiscordGateway, GatewayHandlers, IncomingMessage } from './discord/gateway.js';
import { CLOSE, type Hub } from './hub.js';
import type { Push } from './push.js';
import { isMentioned, resolveMode, type Mode } from './rules.js';
import type { Store } from './store.js';

const MAX_CONTENT = 500;

/** Turns server activity into per-member notifications. */
export class Notifier implements GatewayHandlers {
  constructor(
    private readonly store: Store,
    private readonly hub: Hub,
    private readonly gateway: DiscordGateway,
    private readonly push: Push,
    private readonly onError: (err: unknown) => void,
    private readonly notifyOwn = false,
  ) {}

  async onMessage(message: IncomingMessage) {
    const candidates = this.store.modesFor(message.path);
    await Promise.all(
      [...candidates].map(([userId, modes]) =>
        // One member's failure must not cost the others their notification.
        this.notify(message, userId, modes).catch(this.onError),
      ),
    );
  }

  private async notify(message: IncomingMessage, userId: string, modes: Map<string, Mode>) {
    const mode = resolveMode(message.path, modes);
    if (mode === 'mute' || (userId === message.authorId && !this.notifyOwn)) return;

    const member = await this.gateway.getMember(userId);
    if (!member) return;
    const mentioned = isMentioned(message, userId, member.roleIds);
    if (mode === 'mentions' && !mentioned) return;

    // Checked per message: roles and channel permissions change after subscribing.
    const sourceId = message.path[0]!;
    if (!(await this.gateway.canView(userId, sourceId))) return;

    const notification = this.store.addNotification({
      userId,
      messageId: message.id,
      sourceId,
      sourceName: message.sourceName,
      parentName: message.parentName,
      authorName: message.authorName,
      authorAvatar: message.authorAvatarUrl,
      content: truncate(message.content),
      images: message.images,
      url: message.url,
      mentioned,
      createdAt: message.createdAt,
    });
    if (notification) {
      const unread = this.store.unreadCount(userId);
      this.hub.send(userId, { type: 'notification', notification, unread });
      await this.push.send(userId, notification);
    }
  }

  onMessagesDeleted(messageIds: string[]) {
    const byUser = new Map<string, number[]>();
    for (const { userId, id } of this.store.deleteByMessages(messageIds)) {
      byUser.set(userId, [...(byUser.get(userId) ?? []), id]);
    }
    for (const [userId, ids] of byUser) {
      this.hub.send(userId, { type: 'removed', ids, unread: this.store.unreadCount(userId) });
    }
  }

  onMemberRemoved(userId: string) {
    this.hub.closeUser(userId, CLOSE.notMember);
  }

  onSourceDeleted(sourceId: string) {
    this.store.deleteSource(sourceId);
  }
}

function truncate(text: string): string {
  const chars = [...text];
  return chars.length > MAX_CONTENT ? `${chars.slice(0, MAX_CONTENT - 1).join('')}…` : text;
}
