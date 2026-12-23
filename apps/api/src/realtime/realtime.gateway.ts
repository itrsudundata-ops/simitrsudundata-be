import {
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import { nowSql, s } from '../common/helpers';
import { parseCookieHeader, SESSION_COOKIE_NAME } from '../security/cookies';

@WebSocketGateway({
  cors: {
    origin: true,
    credentials: true,
  },
})
@Injectable()
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(private readonly prisma: PrismaService) {}

  async handleConnection(client: Socket): Promise<void> {
    try {
      const cookies = parseCookieHeader(
        typeof client.handshake.headers.cookie === 'string'
          ? client.handshake.headers.cookie
          : undefined,
      );
      const token = s(
        client.handshake.auth?.token ??
          client.handshake.headers['x-auth-token'] ??
          cookies[SESSION_COOKIE_NAME] ??
          client.handshake.query?.token,
      );
      if (!token) {
        client.disconnect(true);
        return;
      }
      const sess = await this.prisma.dbOne(
        'SELECT s.username, u.status FROM user_sessions s INNER JOIN users u ON LOWER(u.username) = LOWER(s.username) WHERE s.token = ? AND s.expires_at >= ? LIMIT 1',
        [token, nowSql()],
      );
      if (!sess || s(sess.status) !== 'Aktif') {
        client.disconnect(true);
        return;
      }
      client.data.username = s(sess.username);
      await client.join('staff');
    } catch (err) {
      this.logger.warn(`Socket auth error: ${(err as Error).message}`);
      client.disconnect(true);
    }
  }

  handleDisconnect(_client: Socket): void {
    // No-op
  }

  notifyTicketsChanged(payload: { action: string; noTiket?: string } = { action: 'updated' }): void {
    if (!this.server) return;
    const msg = {
      ...payload,
      timestamp: nowSql(),
    };
    this.server.to('staff').emit('tickets:changed', msg);
    this.server.to('staff').emit('workspace:changed', msg);
  }

  notifyWorkspaceChanged(payload: { action: string; groupId?: number } = { action: 'updated' }): void {
    if (!this.server) return;
    this.server.to('staff').emit('workspace:changed', {
      ...payload,
      timestamp: nowSql(),
    });
  }
}
