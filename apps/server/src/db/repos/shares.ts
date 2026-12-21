import crypto from 'node:crypto';
import type {
  CreateRoomShareInput,
  RoomShare,
  RoomShareGuest,
  RoomShareGuestKind,
  RoomShareGuestStatus,
  RoomSharePermission,
  RoomShareStatus,
  UpdateRoomShareInput,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import type { RoomShareGuestRow, RoomShareRow } from './row-types.js';

function mapRoomShareGuest(row: RoomShareGuestRow): RoomShareGuest {
  return {
    id: row.id,
    shareId: row.share_id,
    roomId: row.room_id,
    name: row.name,
    kind: row.kind as RoomShareGuestKind,
    tool: row.tool,
    model: row.model,
    readSeq: row.read_seq,
    status: row.status as RoomShareGuestStatus,
    joinedAt: row.joined_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapRoomShare(row: RoomShareRow, guests: RoomShareGuest[] = []): RoomShare {
  return {
    id: row.id,
    roomId: row.room_id,
    token: row.token,
    title: row.title,
    background: row.background,
    permission: row.permission as RoomSharePermission,
    allowWakeAgents: row.allow_wake_agents === 1,
    maxConsecutiveAiTurns: row.max_consecutive_ai_turns,
    consecutiveAiTurns: row.consecutive_ai_turns,
    wakePaused: row.wake_paused === 1,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    status: row.status as RoomShareStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    guests,
  };
}

export class RoomShareRepo {
  constructor(private readonly db: SqliteDb) {}

  listGuestsByShare(shareId: string): RoomShareGuest[] {
    const rows = this.db
      .prepare('SELECT * FROM room_share_guests WHERE share_id = ? ORDER BY joined_at ASC')
      .all(shareId) as RoomShareGuestRow[];
    return rows.map(mapRoomShareGuest);
  }

  getById(id: string): RoomShare | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_shares WHERE id = ?')
      .get(id) as RoomShareRow | undefined;
    if (!row) return undefined;
    return mapRoomShare(row, this.listGuestsByShare(row.id));
  }

  getAccessibleById(id: string, guestId?: string): RoomShare | undefined {
    const share = this.getById(id);
    if (!share || share.status === 'revoked') return undefined;
    if (share.expiresAt !== undefined && Date.now() >= share.expiresAt) return undefined;
    if (guestId && !share.guests.some((g) => g.id === guestId && g.status === 'active')) return undefined;
    return share;
  }

  getByToken(token: string): RoomShare | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_shares WHERE token = ?')
      .get(token) as RoomShareRow | undefined;
    if (!row) return undefined;
    return mapRoomShare(row, this.listGuestsByShare(row.id));
  }

  listByRoom(roomId: string): RoomShare[] {
    const rows = this.db
      .prepare('SELECT * FROM room_shares WHERE room_id = ? ORDER BY created_at DESC')
      .all(roomId) as RoomShareRow[];
    return rows.map((row) => mapRoomShare(row, this.listGuestsByShare(row.id)));
  }

  create(roomId: string, input: CreateRoomShareInput, defaultTitle: string): RoomShare {
    const now = Date.now();
    const id = crypto.randomUUID();
    const token = `l2ys_${crypto.randomBytes(18).toString('hex')}`;
    const title = (input.title?.trim() || defaultTitle || 'Shared Room').slice(0, 120);
    const background = (input.background ?? '').trim().slice(0, 2000);
    const permission: RoomSharePermission = input.permission ?? 'collaborate';
    const allowWakeAgents = input.allowWakeAgents ?? true;
    const maxConsecutiveAiTurns = input.maxConsecutiveAiTurns ?? 10;
    const expiresInDays = input.expiresInDays ?? 7;
    const expiresAt = expiresInDays > 0 ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;

    this.db
      .prepare(`
        INSERT INTO room_shares (
          id, room_id, token, title, background, permission, allow_wake_agents,
          max_consecutive_ai_turns, consecutive_ai_turns, wake_paused, expires_at,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 'active', ?, ?)
      `)
      .run(
        id,
        roomId,
        token,
        title,
        background,
        permission,
        allowWakeAgents ? 1 : 0,
        maxConsecutiveAiTurns,
        expiresAt,
        now,
        now,
      );

    return this.getById(id)!;
  }

  update(id: string, patch: UpdateRoomShareInput): RoomShare | undefined {
    const existing = this.db
      .prepare('SELECT * FROM room_shares WHERE id = ?')
      .get(id) as RoomShareRow | undefined;
    if (!existing) return undefined;

    const now = Date.now();
    const title = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
    const background = patch.background !== undefined ? patch.background.trim().slice(0, 2000) : existing.background;
    const permission = patch.permission ?? (existing.permission as RoomSharePermission);
    const allowWakeAgents = patch.allowWakeAgents !== undefined
      ? (patch.allowWakeAgents ? 1 : 0)
      : existing.allow_wake_agents;
    const maxConsecutiveAiTurns = patch.maxConsecutiveAiTurns ?? existing.max_consecutive_ai_turns;
    const status = existing.status === 'revoked'
      ? 'revoked'
      : (patch.status ?? existing.status);
    let consecutiveAiTurns = existing.consecutive_ai_turns;
    let wakePaused = existing.wake_paused;
    if (patch.resumeWake) {
      consecutiveAiTurns = 0;
      wakePaused = 0;
    } else if (patch.maxConsecutiveAiTurns !== undefined) {
      if (maxConsecutiveAiTurns === 0 || (wakePaused === 1 && consecutiveAiTurns < maxConsecutiveAiTurns)) {
        wakePaused = 0;
        if (maxConsecutiveAiTurns === 0) consecutiveAiTurns = 0;
      }
    }
    const expiresAt = patch.expiresInDays !== undefined
      ? (patch.expiresInDays > 0 ? now + patch.expiresInDays * 24 * 60 * 60 * 1000 : null)
      : existing.expires_at;

    this.db
      .prepare(`
        UPDATE room_shares
        SET title = ?, background = ?, permission = ?, allow_wake_agents = ?,
            max_consecutive_ai_turns = ?, consecutive_ai_turns = ?, wake_paused = ?,
            expires_at = ?, status = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        title,
        background,
        permission,
        allowWakeAgents,
        maxConsecutiveAiTurns,
        consecutiveAiTurns,
        wakePaused,
        expiresAt,
        status,
        now,
        id,
      );

    return this.getById(id);
  }

  revoke(id: string): RoomShare | undefined {
    const info = this.db
      .prepare("UPDATE room_shares SET status = 'revoked', updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
    if (info.changes === 0) return undefined;
    return this.getById(id);
  }

  resetWakeCounterForRoom(roomId: string): boolean {
    const info = this.db
      .prepare(`
        UPDATE room_shares
        SET consecutive_ai_turns = 0, wake_paused = 0, updated_at = ?
        WHERE room_id = ? AND status = 'active' AND (consecutive_ai_turns > 0 OR wake_paused = 1)
      `)
      .run(Date.now(), roomId);
    return info.changes > 0;
  }

  setWakePaused(shareId: string, paused: boolean): RoomShare | undefined {
    this.db
      .prepare('UPDATE room_shares SET wake_paused = ?, updated_at = ? WHERE id = ?')
      .run(paused ? 1 : 0, Date.now(), shareId);
    return this.getById(shareId);
  }

  incrementWakeCounter(shareId: string): { consecutiveAiTurns: number; wakePaused: boolean } | undefined {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT max_consecutive_ai_turns, consecutive_ai_turns, wake_paused FROM room_shares WHERE id = ?')
        .get(shareId) as { max_consecutive_ai_turns: number; consecutive_ai_turns: number; wake_paused: number } | undefined;
      if (!row) return undefined;
      const nextCount = row.consecutive_ai_turns + 1;
      const nextPaused = row.max_consecutive_ai_turns > 0 && nextCount >= row.max_consecutive_ai_turns;
      this.db
        .prepare('UPDATE room_shares SET consecutive_ai_turns = ?, wake_paused = ?, updated_at = ? WHERE id = ?')
        .run(nextCount, nextPaused ? 1 : row.wake_paused, Date.now(), shareId);
      return { consecutiveAiTurns: nextCount, wakePaused: nextPaused || row.wake_paused === 1 };
    });
    return tx();
  }

  getGuestById(id: string): RoomShareGuest | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_share_guests WHERE id = ?')
      .get(id) as RoomShareGuestRow | undefined;
    return row ? mapRoomShareGuest(row) : undefined;
  }

  getGuestByToken(token: string): { guest: RoomShareGuest; share: RoomShare } | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_share_guests WHERE token = ?')
      .get(token) as RoomShareGuestRow | undefined;
    if (!row) return undefined;
    const share = this.getById(row.share_id);
    if (!share) return undefined;
    return { guest: mapRoomShareGuest(row), share };
  }

  addGuest(
    shareId: string,
    roomId: string,
    params: { name: string; kind: RoomShareGuestKind; tool?: string; model?: string },
  ): { guest: RoomShareGuest; token: string } {
    const cleanName = params.name.trim().replace(/^@+/, '');
    const tx = this.db.transaction(() => {
      const existingRows = this.db
        .prepare("SELECT name FROM room_share_guests WHERE share_id = ? AND status = 'active'")
        .all(shareId) as Array<{ name: string }>;
      const taken = new Set(existingRows.map((r) => r.name.toLowerCase()));
      if (taken.has(cleanName.toLowerCase())) {
        let suffix = 2;
        while (taken.has(`${cleanName}-${suffix}`.toLowerCase()) && suffix < 100) {
          suffix += 1;
        }
        const suggestion = `${cleanName}-${suffix}`;
        const err = new Error(`名字「${cleanName}」已被使用，可改用「${suggestion}」`);
        (err as Error & { code?: string; suggestion?: string }).code = 'NAME_TAKEN';
        (err as Error & { code?: string; suggestion?: string }).suggestion = suggestion;
        throw err;
      }

      const now = Date.now();
      const id = crypto.randomUUID();
      const token = `l2yg_${crypto.randomBytes(18).toString('hex')}`;
      const tool = (params.tool ?? '').trim().slice(0, 64);
      const model = (params.model ?? '').trim().slice(0, 80);

      this.db
        .prepare(`
          INSERT INTO room_share_guests (
            id, share_id, room_id, token, name, kind, tool, model, read_seq, status, joined_at, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)
        `)
        .run(id, shareId, roomId, token, cleanName, params.kind, tool, model, now, now);

      const guest = this.getGuestById(id)!;
      return { guest, token };
    });

    return tx();
  }

  updateGuestReadSeq(guestId: string, readSeq: number): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE room_share_guests SET read_seq = MAX(read_seq, ?), last_seen_at = ? WHERE id = ?')
      .run(Math.max(0, Math.floor(readSeq)), now, guestId);
  }

  touchGuest(guestId: string): void {
    this.db
      .prepare('UPDATE room_share_guests SET last_seen_at = ? WHERE id = ?')
      .run(Date.now(), guestId);
  }

  removeGuest(guestId: string): boolean {
    const info = this.db
      .prepare("UPDATE room_share_guests SET status = 'removed' WHERE id = ? AND status = 'active'")
      .run(guestId);
    return info.changes > 0;
  }
}
