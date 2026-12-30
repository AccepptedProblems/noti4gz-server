import type { MentionInfo } from '../rules.js';

export interface Member {
  id: string;
  displayName: string;
  avatarUrl: string;
  roleIds: string[];
}

export type SourceType = 'category' | 'channel' | 'forum' | 'thread';

export interface Source {
  id: string;
  type: SourceType;
  name: string;
  /** Category for a channel or forum, channel or forum for a thread. */
  parentId: string | null;
}

export interface IncomingMessage extends MentionInfo {
  id: string;
  /** Source ids from most to least specific: thread?, channel, category? */
  path: string[];
  sourceName: string;
  /** Parent channel name when the message is in a thread. */
  parentName: string | null;
  authorId: string;
  authorName: string;
  authorAvatarUrl: string;
  content: string;
  /** Addresses of the pictures in it, small enough to show in a notification. */
  images: string[];
  url: string;
  createdAt: number;
}

/** Photos that a member shares through the app, in one message. */
export interface PhotoPost {
  author: Member;
  /** Stands before the caption. */
  badge: string;
  caption: string;
  photos: { data: Buffer; name: string }[];
}

export interface GatewayHandlers {
  onMessage(message: IncomingMessage): void | Promise<void>;
  onMessagesDeleted(messageIds: string[]): void;
  onMemberRemoved(userId: string): void;
  onSourceDeleted(sourceId: string): void;
}

/** Everything the app needs from Discord. The demo and the tests supply their own. */
export interface DiscordGateway {
  start(handlers: GatewayHandlers): Promise<void>;
  stop(): Promise<void>;
  guild(): { name: string; iconUrl: string | null };
  /** null when the user is not in the server. */
  getMember(userId: string): Promise<Member | null>;
  canView(userId: string, sourceId: string): Promise<boolean>;
  /**
   * Only the sources this member can read. `alsoInclude` names sources to look up
   * even if they are inactive, such as archived threads.
   */
  listSources(userId: string, alsoInclude: readonly string[]): Promise<Source[]>;
  /**
   * The name of the channel, or null when it cannot be posted to. Members can post
   * through the app only where Discord itself would let them send a photo.
   */
  postTarget(userId: string, channelId: string): Promise<string | null>;
  /**
   * Sends photos to the channel for a member. Returns the message as written by
   * that member; it does not come through `onMessage`.
   */
  post(channelId: string, post: PhotoPost): Promise<IncomingMessage>;
  /** New addresses for `images` that expired, by the old one. */
  renewImages(images: readonly string[]): Promise<Map<string, string>>;
}
