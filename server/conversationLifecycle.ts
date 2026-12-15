// Lifecycle-lite: conversation archive/unread, feedback, rooms-lite, feature
// flags, and user-data erasure (audit Slice G, docs/mark-full-implementation-audit.md
// rows 32-34, 40-41, 43).
//
// Single-user local app — deliberately deferred, with reasons:
// - Full org RBAC, members/groups, org memory/vault sharing (row 35): Mark has
//   one local profile, so this slice ships shared-conversation room tokens only,
//   not a multi-user permission model. Shared-memory proposals stay a later lite.
// - Devices registry / secure device connection (row 36): desktop launcher and
//   host control exist; a device registry needs a second real device to be
//   honest, so no fake registry is modelled here.
// - Sites custom domain (row 37) is deployment config, not app data — no fake DNS.
// - 2FA enrolment, set-password, account switching, bank-link, age/card
//   verification (row 38) are custodial/multi-account flows that do not apply to
//   one local profile. Recorded here, never faked.
// - server/db.ts exports the raw db handle (line 44) but the conversations table
//   has no archived/unread columns yet, so persistence is an injected port with
//   in-memory defaults. Central wiring can back LifecycleStore with kv_store
//   (via the exported db) or migrate columns onto conversations later.

import { randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';

export class LifecycleError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'LifecycleError';
    this.status = status;
  }
}

export interface ConversationLifecycleState {
  conversationId: string;
  archived: boolean;
  unread: boolean;
}

export interface LifecycleStore {
  archive(id: string, archived: boolean): void;
  isArchived(id: string): boolean;
  setUnread(id: string, unread: boolean): void;
  isUnread(id: string): boolean;
  listState(): ConversationLifecycleState[];
  /** Drop all lifecycle state for a deleted conversation (no orphans). */
  forget?(id: string): void;
}

export class InMemoryLifecycleStore implements LifecycleStore {
  private readonly archivedIds = new Set<string>();
  private readonly unreadIds = new Set<string>();

  archive(id: string, archived: boolean): void {
    if (archived) this.archivedIds.add(id);
    else this.archivedIds.delete(id);
  }

  isArchived(id: string): boolean {
    return this.archivedIds.has(id);
  }

  setUnread(id: string, unread: boolean): void {
    if (unread) this.unreadIds.add(id);
    else this.unreadIds.delete(id);
  }

  forget(id: string): void {
    this.archivedIds.delete(id);
    this.unreadIds.delete(id);
  }

  isUnread(id: string): boolean {
    return this.unreadIds.has(id);
  }

  listState(): ConversationLifecycleState[] {
    const ids = new Set([...this.archivedIds, ...this.unreadIds]);
    return [...ids]
      .sort()
      .map((conversationId) => ({
        conversationId,
        archived: this.archivedIds.has(conversationId),
        unread: this.unreadIds.has(conversationId),
      }));
  }
}

export interface FeedbackRecord {
  id: string;
  message: string;
  screenshotRef?: string;
  route?: string;
  createdAt: string;
}

export interface FeedbackStore {
  add(record: FeedbackRecord): FeedbackRecord;
  list(): FeedbackRecord[];
}

export class InMemoryFeedbackStore implements FeedbackStore {
  private readonly records: FeedbackRecord[] = [];

  add(record: FeedbackRecord): FeedbackRecord {
    const copy = { ...record };
    this.records.push(copy);
    return { ...copy };
  }

  list(): FeedbackRecord[] {
    return this.records.map((r) => ({ ...r }));
  }
}

export interface RoomRecord {
  roomId: string;
  conversationId: string;
  name?: string;
  joinToken: string;
  revoked: boolean;
  createdAt: string;
}

export interface RoomStore {
  create(record: RoomRecord): RoomRecord;
  getByToken(token: string): RoomRecord | null;
  revoke(roomId: string): boolean;
  /** Active+revoked rooms for one conversation (used when forgetting it). */
  listByConversation?(conversationId: string): RoomRecord[];
}

export class InMemoryRoomStore implements RoomStore {
  private readonly rooms = new Map<string, RoomRecord>();

  create(record: RoomRecord): RoomRecord {
    const copy = { ...record };
    this.rooms.set(copy.roomId, copy);
    return { ...copy };
  }

  getByToken(token: string): RoomRecord | null {
    for (const room of this.rooms.values()) {
      if (room.joinToken === token) return { ...room };
    }
    return null;
  }

  listByConversation(conversationId: string): RoomRecord[] {
    return [...this.rooms.values()]
      .filter((room) => room.conversationId === conversationId)
      .map((room) => ({ ...room }));
  }

  revoke(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.revoked) return false;
    room.revoked = true;
    return true;
  }
}

// Mirrors the flag string values in MARK_CONTRACT.featureFlags (server/mark.ts):
// BROWSER_RECORDING_MODE, TRAINING_CONSENT, AI_DISCLAIMER_EVERYWHERE, ROOMS.
export const LIFECYCLE_FLAG_NAMES = [
  'browser_recording_mode',
  'training_consent',
  'ai_disclaimer_everywhere',
  'rooms',
] as const;

export type LifecycleFlagName = (typeof LIFECYCLE_FLAG_NAMES)[number];

const DEFAULT_FLAGS: Record<LifecycleFlagName, boolean> = {
  browser_recording_mode: false,
  training_consent: false,
  ai_disclaimer_everywhere: false,
  rooms: true,
};

export interface LifecycleDeps {
  lifecycleStore?: LifecycleStore;
  feedbackStore?: FeedbackStore;
  roomStore?: RoomStore;
  persistFlag?: (name: LifecycleFlagName, on: boolean) => void;
  initialFlags?: Partial<Record<LifecycleFlagName, boolean>>;
  /**
   * When injected (central wiring over the real conversations table), every
   * mutating operation refuses ids that do not name a real conversation —
   * archiving/unreading/rooming a ghost id only manufactures orphan state.
   * When absent the service cannot know, and keeps its store-only behaviour.
   */
  conversationExists?: (id: string) => boolean;
}

export interface FeedbackInput {
  message: string;
  screenshotRef?: string;
  route?: string;
}

export const MAX_FEEDBACK_MESSAGE_CHARS = 4000;
export const MAX_SCREENSHOT_REF_CHARS = 200_000;

function requireConversationId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim()) {
    throw new LifecycleError(400, 'conversation id is required');
  }
  return id.trim();
}

function requireFlag(name: string): LifecycleFlagName {
  if (!(LIFECYCLE_FLAG_NAMES as readonly string[]).includes(name)) {
    throw new LifecycleError(
      400,
      `unknown lifecycle flag: ${name} (allowed: ${LIFECYCLE_FLAG_NAMES.join(', ')})`,
    );
  }
  return name as LifecycleFlagName;
}

export function createLifecycleService(deps: LifecycleDeps = {}) {
  const store = deps.lifecycleStore ?? new InMemoryLifecycleStore();
  const feedbackStore = deps.feedbackStore ?? new InMemoryFeedbackStore();
  const roomStore = deps.roomStore ?? new InMemoryRoomStore();
  const flags: Record<LifecycleFlagName, boolean> = { ...DEFAULT_FLAGS };
  for (const name of LIFECYCLE_FLAG_NAMES) {
    const initial = deps.initialFlags?.[name];
    if (typeof initial === 'boolean') flags[name] = initial;
  }

  const stateOf = (conversationId: string): ConversationLifecycleState => ({
    conversationId,
    archived: store.isArchived(conversationId),
    unread: store.isUnread(conversationId),
  });

  const requireKnownConversation = (conversationId: string): void => {
    if (deps.conversationExists && !deps.conversationExists(conversationId)) {
      throw new LifecycleError(404, 'conversation not found');
    }
  };

  const requireRoomsEnabled = (): void => {
    if (!flags.rooms) {
      throw new LifecycleError(403, 'rooms are disabled by the rooms feature flag');
    }
  };

  return {
    archiveConversation(id: string): ConversationLifecycleState {
      const conversationId = requireConversationId(id);
      requireKnownConversation(conversationId);
      store.archive(conversationId, true);
      return stateOf(conversationId);
    },

    unarchiveConversation(id: string): ConversationLifecycleState {
      const conversationId = requireConversationId(id);
      requireKnownConversation(conversationId);
      store.archive(conversationId, false);
      return stateOf(conversationId);
    },

    isArchived(id: string): boolean {
      return store.isArchived(requireConversationId(id));
    },

    listArchived(): string[] {
      return store
        .listState()
        .filter((state) => state.archived)
        .map((state) => state.conversationId)
        .sort();
    },

    /**
     * Forget a deleted conversation: drops archived/unread state and revokes
     * every room token minted for it, so neither orphans nor joinable stale
     * rooms survive the conversation. Central delete wiring calls this.
     */
    forgetConversation(id: string): { conversationId: string; roomsRevoked: number } {
      const conversationId = requireConversationId(id);
      store.forget?.(conversationId);
      let roomsRevoked = 0;
      for (const room of roomStore.listByConversation?.(conversationId) ?? []) {
        if (roomStore.revoke(room.roomId)) roomsRevoked += 1;
      }
      return { conversationId, roomsRevoked };
    },

    // Mirrors the conversations.markUnread tRPC procedure in the Mark contract.
    markConversationUnread(id: string): ConversationLifecycleState {
      const conversationId = requireConversationId(id);
      requireKnownConversation(conversationId);
      store.setUnread(conversationId, true);
      return stateOf(conversationId);
    },

    // Mirrors conversations.markViewed: viewing a conversation clears unread.
    markConversationViewed(id: string): ConversationLifecycleState {
      const conversationId = requireConversationId(id);
      requireKnownConversation(conversationId);
      store.setUnread(conversationId, false);
      return stateOf(conversationId);
    },

    isUnread(id: string): boolean {
      return store.isUnread(requireConversationId(id));
    },

    submitFeedback(input: FeedbackInput): FeedbackRecord {
      const message: unknown = input?.message;
      if (typeof message !== 'string' || !message.trim()) {
        throw new LifecycleError(400, 'feedback message is required');
      }
      if (message.trim().length > MAX_FEEDBACK_MESSAGE_CHARS) {
        throw new LifecycleError(
          400,
          `feedback message must be ${MAX_FEEDBACK_MESSAGE_CHARS} characters or fewer`,
        );
      }

      let screenshotRef: string | undefined;
      if (input.screenshotRef !== undefined && input.screenshotRef !== null) {
        if (typeof input.screenshotRef !== 'string') {
          throw new LifecycleError(400, 'screenshot must be a presigned ref, not inline data');
        }
        const ref = input.screenshotRef.trim();
        if (ref) {
          if (ref.length > MAX_SCREENSHOT_REF_CHARS || ref.startsWith('data:')) {
            throw new LifecycleError(400, 'screenshot must be a presigned ref, not inline data');
          }
          screenshotRef = ref;
        }
      }

      let route: string | undefined;
      if (input.route !== undefined && input.route !== null) {
        if (typeof input.route !== 'string') {
          throw new LifecycleError(400, 'feedback route must be a string');
        }
        const value = input.route.trim();
        if (value) {
          if (value.length > 500) {
            throw new LifecycleError(400, 'feedback route must be 500 characters or fewer');
          }
          route = value;
        }
      }

      return feedbackStore.add({
        id: `fb_${randomBytes(6).toString('hex')}`,
        message: message.trim(),
        screenshotRef,
        route,
        createdAt: new Date().toISOString(),
      });
    },

    listFeedback(): FeedbackRecord[] {
      return feedbackStore.list();
    },

    createRoom(input: { conversationId: string; name?: string }): { roomId: string; joinToken: string } {
      requireRoomsEnabled();
      const conversationId = requireConversationId(input?.conversationId);
      requireKnownConversation(conversationId);
      let name: string | undefined;
      if (input.name !== undefined && input.name !== null) {
        if (typeof input.name !== 'string') {
          throw new LifecycleError(400, 'room name must be a string');
        }
        const value = input.name.trim();
        if (value) {
          if (value.length > 120) {
            throw new LifecycleError(400, 'room name must be 120 characters or fewer');
          }
          name = value;
        }
      }
      const record: RoomRecord = {
        roomId: `room_${randomBytes(6).toString('hex')}`,
        conversationId,
        name,
        joinToken: randomBytes(16).toString('hex'),
        revoked: false,
        createdAt: new Date().toISOString(),
      };
      roomStore.create(record);
      return { roomId: record.roomId, joinToken: record.joinToken };
    },

    joinRoom(token: string): string {
      requireRoomsEnabled();
      if (typeof token !== 'string' || !token.trim()) {
        throw new LifecycleError(400, 'room join token is required');
      }
      const room = roomStore.getByToken(token.trim());
      if (!room || room.revoked) {
        throw new LifecycleError(404, 'room not found for token');
      }
      return room.conversationId;
    },

    revokeRoom(roomId: string): boolean {
      if (typeof roomId !== 'string' || !roomId.trim()) {
        throw new LifecycleError(400, 'room id is required');
      }
      return roomStore.revoke(roomId.trim());
    },

    getLifecycleFlag(name: string): boolean {
      return flags[requireFlag(name)];
    },

    setLifecycleFlag(name: string, on: boolean): boolean {
      const flag = requireFlag(name);
      if (typeof on !== 'boolean') {
        throw new LifecycleError(400, 'flag value must be a boolean');
      }
      // Persist first: if persistence throws, the in-memory flag must not
      // claim a value the stored flag does not have.
      deps.persistFlag?.(flag, on);
      flags[flag] = on;
      return on;
    },

    listLifecycleFlags(): Record<LifecycleFlagName, boolean> {
      return { ...flags };
    },
  };
}

export type LifecycleService = ReturnType<typeof createLifecycleService>;

// Erasure: central wiring passes the real db deleters (e.g. deleteMemory and
// DELETE statements over the exported db handle). Each injected eraser returns
// the number of rows deleted. With no erasers injected this refuses outright —
// it never pretends user data was deleted.
export interface UserDataErasers {
  clearMemories?: () => number | Promise<number>;
  clearMessages?: () => number | Promise<number>;
  clearConversations?: () => number | Promise<number>;
  clearHomeCards?: () => number | Promise<number>;
  clearKv?: () => number | Promise<number>;
}

export type ErasureCounts = Partial<
  Record<'memories' | 'messages' | 'conversations' | 'homeCards' | 'kv', number>
>;

export type UserDataEraser = () => number | Promise<number>;

/**
 * Thrown when at least one eraser failed. Carries the counts for the stores
 * that WERE erased (already deleted — cannot be rolled back) and the names of
 * the stores that failed, so the caller can report exactly what is gone and
 * what remains instead of losing both facts to a bare exception.
 */
export class PartialErasureError extends Error {
  readonly counts: ErasureCounts;
  readonly failedStores: Array<keyof ErasureCounts>;

  constructor(counts: ErasureCounts, failedStores: Array<keyof ErasureCounts>, detail: string) {
    super(`eraseAllUserData: partial erasure — ${detail}`);
    this.name = 'PartialErasureError';
    this.counts = counts;
    this.failedStores = failedStores;
  }
}

export async function eraseAllUserData(erasers: UserDataErasers): Promise<ErasureCounts> {
  const entries: Array<[keyof ErasureCounts, UserDataEraser | undefined]> = [
    ['memories', erasers?.clearMemories],
    ['messages', erasers?.clearMessages],
    ['homeCards', erasers?.clearHomeCards],
    ['conversations', erasers?.clearConversations],
    ['kv', erasers?.clearKv],
  ];
  if (!entries.some(([, fn]) => typeof fn === 'function')) {
    throw new Error(
      'eraseAllUserData: no erasers injected — refusing to pretend user data was deleted',
    );
  }
  const counts: ErasureCounts = {};
  const failures: Array<{ store: keyof ErasureCounts; message: string }> = [];
  // Attempt every eraser even after a failure: stopping at the first throw
  // would strand later stores untouched AND hide which earlier stores were
  // already deleted. Failures are reported together at the end, with the
  // successful counts attached.
  for (const [key, fn] of entries) {
    if (typeof fn !== 'function') continue;
    try {
      const deleted = await fn();
      if (typeof deleted !== 'number' || !Number.isInteger(deleted) || deleted < 0) {
        throw new Error(`eraser for ${key} did not return a non-negative integer deleted-row count`);
      }
      counts[key] = deleted;
    } catch (err) {
      failures.push({ store: key, message: err instanceof Error ? err.message : String(err) });
    }
  }
  if (failures.length > 0) {
    throw new PartialErasureError(
      counts,
      failures.map((f) => f.store),
      failures.map((f) => `${f.store} (${f.message})`).join('; '),
    );
  }
  return counts;
}

function paramId(req: Request, key = 'id'): string {
  const value = req.params[key];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function guard(res: Response, run: () => void): void {
  try {
    run();
  } catch (err) {
    if (err instanceof LifecycleError) {
      res.status(err.status).json({ error: err.message });
    } else {
      res.status(500).json({ error: 'internal error' });
    }
  }
}

// Registers lifecycle-lite routes on the host app. Assumes the host already
// applied express.json() (server/index.ts does, with a 5mb limit). Deliberately
// no HTTP erasure route in this slice: eraseAllUserData is wired centrally with
// the real db deleters so deletion stays an explicit server-side operation.
export function registerConversationLifecycle(app: Express, service: LifecycleService): void {
  app.get('/api/conversations/archived', (_req, res) =>
    guard(res, () => res.json({ archived: service.listArchived() })),
  );
  app.post('/api/conversations/:id/archive', (req, res) =>
    guard(res, () => res.json(service.archiveConversation(paramId(req)))),
  );
  app.post('/api/conversations/:id/unarchive', (req, res) =>
    guard(res, () => res.json(service.unarchiveConversation(paramId(req)))),
  );
  app.post('/api/conversations/:id/unread', (req, res) =>
    guard(res, () => res.json(service.markConversationUnread(paramId(req)))),
  );
  app.post('/api/conversations/:id/viewed', (req, res) =>
    guard(res, () => res.json(service.markConversationViewed(paramId(req)))),
  );

  app.post('/api/feedback', (req, res) =>
    guard(res, () => {
      const body = (req.body ?? {}) as FeedbackInput;
      res.status(201).json({ feedback: service.submitFeedback(body) });
    }),
  );
  app.get('/api/feedback', (_req, res) =>
    guard(res, () => res.json({ feedback: service.listFeedback() })),
  );

  app.post('/api/rooms', (req, res) =>
    guard(res, () => {
      const body = (req.body ?? {}) as { conversationId: string; name?: string };
      res.status(201).json(service.createRoom(body));
    }),
  );
  app.post('/api/rooms/join', (req, res) =>
    guard(res, () => {
      const body = (req.body ?? {}) as { token?: string; joinToken?: string };
      res.json({ conversationId: service.joinRoom(body.token ?? body.joinToken ?? '') });
    }),
  );
  app.delete('/api/rooms/:id', (req, res) =>
    guard(res, () => {
      const roomId = paramId(req);
      if (!service.revokeRoom(roomId)) {
        res.status(404).json({ error: 'room not found or already revoked' });
        return;
      }
      res.json({ roomId, revoked: true });
    }),
  );

  app.get('/api/lifecycle/flags', (_req, res) =>
    guard(res, () => res.json({ flags: service.listLifecycleFlags() })),
  );
  app.put('/api/lifecycle/flags/:name', (req, res) =>
    guard(res, () => {
      const body = (req.body ?? {}) as { on?: boolean };
      const name = paramId(req, 'name');
      const on = service.setLifecycleFlag(name, body.on as boolean);
      res.json({ name, on });
    }),
  );
}