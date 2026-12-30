import type { WebSocket } from 'ws';
import type { Notification } from './store.js';

export type ServerEvent =
  | { type: 'ready' }
  | { type: 'notification'; notification: Notification; unread: number }
  | { type: 'read'; upToId: number; unread: number }
  | { type: 'read'; id: number; unread: number }
  | { type: 'removed'; ids: number[]; unread: number };

export const CLOSE = { unauthorized: 4001, notMember: 4003 } as const;

interface Connection {
  token: string;
  alive: boolean;
}

/** Live app connections, by user. */
export class Hub {
  private readonly users = new Map<string, Map<WebSocket, Connection>>();

  add(userId: string, socket: WebSocket, token: string) {
    const connection: Connection = { token, alive: true };
    let sockets = this.users.get(userId);
    if (!sockets) this.users.set(userId, (sockets = new Map()));
    sockets.set(socket, connection);
    socket.on('pong', () => (connection.alive = true));
    socket.on('close', () => {
      sockets.delete(socket);
      if (sockets.size === 0 && this.users.get(userId) === sockets) this.users.delete(userId);
    });
    this.write(socket, { type: 'ready' });
  }

  send(userId: string, event: ServerEvent) {
    for (const socket of this.users.get(userId)?.keys() ?? []) this.write(socket, event);
  }

  closeUser(userId: string, code: number) {
    for (const socket of [...(this.users.get(userId)?.keys() ?? [])]) socket.close(code);
  }

  /** Drops dead connections and ones whose session has ended. Call on a timer. */
  sweep(isValid: (token: string) => boolean) {
    for (const sockets of [...this.users.values()]) {
      for (const [socket, connection] of [...sockets]) {
        if (!isValid(connection.token)) socket.close(CLOSE.unauthorized);
        else if (!connection.alive) socket.terminate();
        else {
          connection.alive = false;
          socket.ping();
        }
      }
    }
  }

  private write(socket: WebSocket, event: ServerEvent) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
  }
}
