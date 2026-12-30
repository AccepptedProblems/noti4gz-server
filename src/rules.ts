/** What a member wants to hear from a category, channel or thread. */
export const MODES = ['all', 'mentions', 'mute'] as const;
export type Mode = (typeof MODES)[number];

/**
 * The most specific setting wins: thread, then channel, then category.
 * `path` lists source ids in that order. With no setting anywhere, nothing is sent.
 */
export function resolveMode(path: readonly string[], modes: ReadonlyMap<string, Mode>): Mode {
  for (const id of path) {
    const mode = modes.get(id);
    if (mode) return mode;
  }
  return 'mute';
}

export interface MentionInfo {
  mentionsEveryone: boolean;
  mentionedUserIds: readonly string[];
  mentionedRoleIds: readonly string[];
}

export function isMentioned(m: MentionInfo, userId: string, roleIds: readonly string[]): boolean {
  return (
    m.mentionsEveryone ||
    m.mentionedUserIds.includes(userId) ||
    m.mentionedRoleIds.some((id) => roleIds.includes(id))
  );
}
