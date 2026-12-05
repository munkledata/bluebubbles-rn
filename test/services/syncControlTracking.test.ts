/**
 * The sync coalescing slot must also hold OUT-OF-BAND runs.
 *
 * The background WorkManager catch-up pages its own incremental sync instead of calling
 * `startSync` (which owns the first-sync branch and the trailing contacts sync — neither belongs
 * on a 15-minute timer). Before `runTrackedSync` existed that run was invisible: `forget()` drains
 * the slot via `awaitSyncIdle()` before wiping the DB, and an unpublished run means the drain
 * returns instantly, the wipe lands, and the task's next page then re-creates the previous
 * account's chats/handles/messages plus a non-null sync marker over the reset.
 *
 * Everything below the coalescing wrapper is mocked (DB handle, sync engine, HTTP client,
 * contacts sync) — only the slot bookkeeping is under test.
 */
const incrementalSync = jest.fn();
const fullSync = jest.fn();
const syncAllChats = jest.fn();
const syncChatMessages = jest.fn();
const syncProviderMessages = jest.fn();
const getSyncMarker = jest.fn();
const setSyncMarkerWithinTransaction = jest.fn();
const kvSetWithinTransaction = jest.fn();
const captureFullRepairPruneExposure = jest.fn();
const reconcileFullRepairPruneExposure = jest.fn();
const sameFullSyncServerView = jest.fn();
const syncContacts = jest.fn();
const serverVersion = jest.fn();
const fetchServerInfo = jest.fn();
const beginRepairSnapshot = jest.fn();
const finishRepairSnapshot = jest.fn();
const cancelRepairSnapshot = jest.fn();
const bindRepairSnapshot = jest.fn();
const syncDeletedMessages = jest.fn<Promise<number>, [unknown, unknown, unknown]>(async () => 0);
const isDeletionSnapshotInitialized = jest.fn<Promise<boolean>, [unknown, unknown]>(
  async () => false,
);
const pinnedHttp = { bindRepairSnapshot };
const pinTransport = jest.fn(() => pinnedHttp);
const mockSyncDb = {
  testId: 'sync-control-db',
  run: jest.fn<Promise<void>, [unknown]>(async () => undefined),
};
let mockAccountLeaseCurrent = true;
const mockAccountLease = {
  generation: 731,
  isCurrent: jest.fn(() => mockAccountLeaseCurrent),
};
const mockAttachmentCacheScope = { testId: 'sync-attachment-cache-scope' };
const mockEnsureDatabase = jest.fn<Promise<typeof mockSyncDb>, []>(async () => mockSyncDb);
const mockCreateAttachmentCacheAccountScope = jest.fn<
  typeof mockAttachmentCacheScope,
  [unknown, typeof mockAccountLease]
>(() => mockAttachmentCacheScope);
const mockCaptureRealtimeDeliveryLease = jest.fn<typeof mockAccountLease, []>(
  () => mockAccountLease,
);
const mockReleaseInvalidation = jest.fn();
const mockSubscribeRealtimeGenerationInvalidation = jest.fn(
  (_generation: number, _listener: () => void) => mockReleaseInvalidation,
);
const mockRetireInactiveEntries = jest.fn<Promise<void>, [unknown, { scope: unknown }]>(
  async () => undefined,
);
const mockDrainDueRetirements = jest.fn<Promise<void>, [unknown, { scope: unknown }]>(
  async () => undefined,
);
const mockReconcileMessageNotifications = jest.fn<Promise<void>, [unknown, unknown]>(
  async () => undefined,
);

jest.mock('@/services/clients', () => ({ http: { pinTransport } }));
jest.mock('@/services/databaseControl', () => ({ ensureDatabase: mockEnsureDatabase }));
jest.mock('@/services/contacts/contactsService', () => ({ syncContacts }));
jest.mock('@/services/download/attachmentCacheAccountScope', () => ({
  createAttachmentCacheAccountScope: mockCreateAttachmentCacheAccountScope,
}));
jest.mock('@/services/download/attachmentCacheCoordinator', () => ({
  attachmentCacheCoordinator: {
    retireInactiveEntries: mockRetireInactiveEntries,
    drainDueRetirements: mockDrainDueRetirements,
  },
}));
jest.mock('@/services/notifications/notifeeService', () => ({
  reconcileMessageNotificationsWithDatabase: mockReconcileMessageNotifications,
}));
jest.mock('@/services/realtime/deliveryCoordinator', () => ({
  captureRealtimeDeliveryLease: mockCaptureRealtimeDeliveryLease,
  subscribeRealtimeGenerationInvalidation: mockSubscribeRealtimeGenerationInvalidation,
}));
jest.mock('@/services/sync', () => ({
  DELETION_SNAPSHOT_INITIALIZED_KEY: 'sync.deletionSnapshotInitialized',
  DELETION_SNAPSHOT_INITIALIZED_VALUE: '{"v":1}',
  fullSync,
  httpSyncApi: (transport: unknown) => ({
    transport,
    serverInfo: fetchServerInfo,
    serverVersion,
    beginRepairSnapshot,
    finishRepairSnapshot,
    cancelRepairSnapshot,
  }),
  incrementalSync,
  isDeletionSnapshotInitialized,
  sameFullSyncServerView,
  syncAllChats,
  syncChatMessages,
  syncDeletedMessages,
}));
jest.mock('@/services/sync/providerRepair', () => ({
  ...jest.requireActual('@/services/sync/providerRepair'),
  syncProviderMessages,
}));
// The stores syncControl pulls in reach `@db/database`, which loads op-sqlite's native binding.
jest.mock('@db/database', () => ({ getDatabase: () => ({}) }));
jest.mock('@db/repositories', () => ({
  captureFullRepairPruneExposure,
  getSyncMarker,
  kvSetWithinTransaction,
  reconcileFullRepairPruneExposure,
  setSyncMarkerWithinTransaction,
}));

/* eslint-disable import/first -- register native/service mocks before evaluating these imports */
import type { ServerInfo } from '@core/models';
import { currentRcsProviderEpoch } from '@core/rcs/providerIdentity';
import { RepairSnapshotRcsActiveError } from '@core/api/endpoints/repairSnapshot';
import { ApiError } from '@core/api/errors';
import { ERROR_DIAGNOSTIC_SITES, memoryLogSink } from '@core/secure';
import { DbWriteFenceRejectedError } from '@db/transaction';
import { useSessionStore } from '@state/sessionStore';
import { useSyncStore } from '@state/syncStore';
import {
  awaitSyncIdle,
  cancelFullRepair,
  ensureChatSynced,
  maybeResumeSync,
  runTrackedSync,
  startFullRepair,
  startSync,
} from '@/services/syncControl';
/* eslint-enable import/first */

/** Let every pending microtask AND timer callback run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const SERVER_INFO: ServerInfo = { server_version: '1.9.0' };
const SNAPSHOT_SERVER_INFO: ServerInfo = {
  supports_message_deleted: true,
  server_version: '2.0.68',
};

/** Drive the session through the SAME transitions the app does — that is what mints an epoch. */
const connectSession = (origin: string, serverInfo: ServerInfo = SERVER_INFO): void =>
  useSessionStore.getState().connected(origin, 'hunter2', serverInfo);
const disconnectSession = (): void => useSessionStore.getState().reset();

/** A promise plus the trigger that resolves it — a run we can hold open for as long as we like. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

beforeEach(() => {
  memoryLogSink.clear();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockAccountLeaseCurrent = true;
  // Non-null marker → runSync takes the incremental branch (no full sync).
  getSyncMarker.mockResolvedValue({ lastSyncedRowId: 10, lastSyncedTimestamp: 1000 });
  syncAllChats.mockResolvedValue([]);
  incrementalSync.mockResolvedValue({ chats: 0, messages: 0 });
  fullSync.mockResolvedValue({ chats: 0, messages: 0 });
  syncProviderMessages.mockResolvedValue({ chats: 0, messages: 0 });
  captureFullRepairPruneExposure.mockResolvedValue({
    capturedAt: 0,
    attachmentIdHighWater: 0,
    chats: [],
    messages: [],
    attachments: [],
  });
  reconcileFullRepairPruneExposure.mockResolvedValue({
    messagesRemoved: 0,
    attachmentsRemoved: 0,
    chatsRemoved: 0,
    chatShellsRetired: 0,
    chatsPreservedForLocalWork: 0,
  });
  sameFullSyncServerView.mockReturnValue(true);
  syncChatMessages.mockResolvedValue(0);
  syncContacts.mockResolvedValue({ contacts: 0, matched: 0 });
  serverVersion.mockResolvedValue('1.9.0');
  fetchServerInfo.mockResolvedValue(SERVER_INFO);
  beginRepairSnapshot.mockResolvedValue({
    token: '00000000-0000-4000-8000-000000000001',
    expiresAt: 1_900_000_000_000,
  });
  finishRepairSnapshot.mockResolvedValue(undefined);
  cancelRepairSnapshot.mockResolvedValue(undefined);
  bindRepairSnapshot.mockReturnValue({});
  isDeletionSnapshotInitialized.mockResolvedValue(false);
  mockReconcileMessageNotifications.mockResolvedValue(undefined);
  useSyncStore.getState().reset();
  // The slot is keyed by the session INSTANCE it belongs to, so start each test from a fresh one
  // (`reset` mints a new epoch, so nothing a previous test parked in the slot is shareable here).
  disconnectSession();
});

describe('runSync — retained finite failure diagnostics', () => {
  const syncDiagnostics = () =>
    memoryLogSink.entries().filter((entry) => entry.message.startsWith('sync.run_failed'));

  it('retains one real logger diagnostic with ApiError kind/status and no private failure material', async () => {
    const privateValue = 'PRIVATE_SYNC_BODY /private/path account-guid user@example.com token-123';
    const error = new ApiError(
      'server_error',
      privateValue,
      503,
      { response: privateValue },
      privateValue,
      privateValue,
    );
    error.stack = privateValue;
    incrementalSync.mockRejectedValueOnce(error);
    connectSession('https://diagnostic.example');

    await startSync();

    expect(useSyncStore.getState()).toMatchObject({ status: 'error', error: privateValue });
    expect(syncDiagnostics()).toHaveLength(1);
    const diagnostic = syncDiagnostics()[0]!;
    expect(diagnostic.message).toBe('sync.run_failed [ApiError|server_error|http_5xx]');
    expect(JSON.parse(diagnostic.meta!)).toEqual({
      schemaVersion: 1,
      errorName: 'ApiError',
      errorCode: 'server_error',
      status: 503,
      stack: `at gator.site.${ERROR_DIAGNOSTIC_SITES.syncRun}`,
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(
      /PRIVATE_SYNC|private\/path|account-guid|user@example|token-123|serverDetail|serverErrorType/,
    );
  });

  it('records a genuine DB fence failure with its finite class', async () => {
    incrementalSync.mockRejectedValueOnce(new DbWriteFenceRejectedError());
    connectSession('https://diagnostic.example');
    await startSync();
    expect(syncDiagnostics()).toHaveLength(1);
    expect(JSON.parse(syncDiagnostics()[0]!.meta!).errorName).toBe('DbWriteFenceRejectedError');
    expect(useSyncStore.getState().error).toMatch(/Retry sync to finish safely/);
  });

  it.each([
    new ApiError('cancelled', 'PRIVATE_CANCEL'),
    Object.assign(new Error('PRIVATE_ABORT'), { name: 'AbortError' }),
  ])('does not report a cancelled transport ($name)', async (error) => {
    incrementalSync.mockRejectedValueOnce(error);
    connectSession('https://diagnostic.example');
    await startSync();
    expect(syncDiagnostics()).toHaveLength(0);
  });

  it('does not retain a late failure after account or lease retirement', async () => {
    const request = gate();
    incrementalSync.mockImplementationOnce(async () => {
      await request.promise;
      throw new ApiError('timeout', 'PRIVATE_STALE', 504);
    });
    connectSession('https://old.example');
    const running = startSync();
    await settle();
    mockAccountLeaseCurrent = false;
    disconnectSession();
    connectSession('https://new.example');
    request.open();
    await running;
    expect(syncDiagnostics()).toHaveLength(0);
  });

  it('does not retain a failure unwinding an explicitly cancelled repair', async () => {
    const request = gate();
    fullSync.mockImplementationOnce(async () => {
      await request.promise;
      throw new ApiError('timeout', 'PRIVATE_CANCELLED_REPAIR', 504);
    });
    connectSession('https://diagnostic.example', SNAPSHOT_SERVER_INFO);
    const running = startFullRepair();
    await settle();
    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(cancelFullRepair()).toBe(true);
    request.open();
    await running;
    expect(syncDiagnostics()).toHaveLength(0);
    expect(useSyncStore.getState().repairStatus).toBe('cancelled');
  });
});

describe('ensureChatSynced — on-demand work participates in account teardown', () => {
  it('keeps the idle barrier closed and aborts an account-A backfill after Disconnect', async () => {
    const request = gate();
    let shouldAbort: (() => boolean) | undefined;
    syncChatMessages.mockImplementation(
      async (_db: unknown, _api: unknown, _guid: string, opts: { shouldAbort?: () => boolean }) => {
        shouldAbort = opts.shouldAbort;
        await request.promise;
        return shouldAbort?.() ? 0 : 7;
      },
    );

    connectSession('https://old.example');
    const backfill = ensureChatSynced('chat-a');
    await settle();
    expect(syncChatMessages).toHaveBeenCalledTimes(1);
    expect(shouldAbort?.()).toBe(false);

    let idle = false;
    const waiting = awaitSyncIdle().then(() => {
      idle = true;
    });
    disconnectSession();
    expect(shouldAbort?.()).toBe(true);
    await settle();
    expect(idle).toBe(false);

    request.open();
    await expect(backfill).resolves.toBe(0);
    await waiting;
    expect(idle).toBe(true);
  });

  it('pages history on the first open of a chat and only refreshes the newest page after that', async () => {
    const caps = (): unknown[] =>
      syncChatMessages.mock.calls
        .filter((call: unknown[]) => call[2] === 'chat-reopened')
        .map((call: unknown[]) => (call[3] as { maxMessages: number }).maxMessages);
    syncChatMessages.mockResolvedValue(0);

    connectSession('https://one.example');
    await ensureChatSynced('chat-reopened');
    await ensureChatSynced('chat-reopened');
    expect(caps()).toEqual([500, 100]);

    // A new session has not paged this chat yet, so it starts with the full backfill again.
    disconnectSession();
    connectSession('https://two.example');
    await ensureChatSynced('chat-reopened');
    expect(caps()).toEqual([500, 100, 500]);
  });

  it('pages history again when the first backfill was cut short by a disconnect', async () => {
    syncChatMessages.mockImplementation(async () => {
      disconnectSession();
      return 0;
    });
    connectSession('https://one.example');
    await ensureChatSynced('chat-cut-short');
    syncChatMessages.mockResolvedValue(0);
    connectSession('https://one.example');
    await ensureChatSynced('chat-cut-short');
    const last = syncChatMessages.mock.calls.at(-1) as unknown[];
    expect((last[3] as { maxMessages: number }).maxMessages).toBe(500);
  });

  it('stops an RCS backfill that began before the server switched to number identities', async () => {
    // A page read while the server named people by Google name must not land after the switch:
    // it would move those messages back to the old handles once the one-time refresh is done.
    const request = gate();
    let shouldAbort: (() => boolean) | undefined;
    syncChatMessages.mockImplementation(
      async (_db: unknown, _api: unknown, _guid: string, opts: { shouldAbort?: () => boolean }) => {
        shouldAbort = opts.shouldAbort;
        await request.promise;
        return shouldAbort?.() ? 0 : 7;
      },
    );
    const epoch = `gpe1_${'A'.repeat(43)}`;
    const named: ServerInfo = {
      ...SNAPSHOT_SERVER_INFO,
      rcs: true,
      supports_rcs_epoch_qualified_ids: true,
      rcs_provider_epoch: epoch,
    };
    const origin = 'https://rcs-identity.example';
    const chat = `RCS;-;g1.${epoch}.${Buffer.from('friend', 'utf8').toString('base64url')}`;

    connectSession(origin, named);
    const backfill = ensureChatSynced(chat);
    await settle();
    expect(syncChatMessages).toHaveBeenCalledTimes(1);
    expect(shouldAbort?.()).toBe(false);

    const { transportRevision } = useSessionStore.getState();
    expect(
      useSessionStore.getState().setServerInfoForTransport(origin, transportRevision, {
        ...named,
        rcs_identity_version: 2,
      }),
    ).toBe(true);
    expect(shouldAbort?.()).toBe(true);

    request.open();
    await expect(backfill).resolves.toBe(0);
  });
});

describe('runTrackedSync — the background task participates in the coalescing slot', () => {
  it('keeps awaitSyncIdle waiting for the whole of an out-of-band run', async () => {
    const run = gate();
    const tracked = runTrackedSync(() => run.promise);

    let idle = false;
    const waiting = awaitSyncIdle().then(() => {
      idle = true;
    });

    await settle();
    expect(idle).toBe(false); // the wipe must NOT be allowed to start here

    run.open();
    await tracked;
    await waiting;
    expect(idle).toBe(true);
  });

  it('waits for a run CHAINED into the slot after the drain already started', async () => {
    const first = gate();
    const trackedFirst = runTrackedSync(() => first.promise);

    let idle = false;
    const waiting = awaitSyncIdle().then(() => {
      idle = true;
    });

    // A second out-of-band run publishes itself while the drain is parked on the first.
    const second = gate();
    const trackedSecond = runTrackedSync(() => second.promise);

    first.open();
    await trackedFirst;
    await settle();
    expect(idle).toBe(false); // the successor is still paging

    second.open();
    await trackedSecond;
    await waiting;
    expect(idle).toBe(true);
  });

  it('serializes behind a run already in the slot instead of paging alongside it', async () => {
    const first = gate();
    let secondStarted = false;
    runTrackedSync(() => first.promise);
    const trackedSecond = runTrackedSync(async () => {
      secondStarted = true;
    });

    await settle();
    expect(secondStarted).toBe(false);

    first.open();
    await trackedSecond;
    expect(secondStarted).toBe(true);
  });

  it('a failed predecessor still hands the slot on (a run that stopped writing is idle)', async () => {
    runTrackedSync(async () => {
      throw new Error('page fetch failed');
    });
    await expect(runTrackedSync(async () => undefined)).resolves.toBeUndefined();
    await expect(awaitSyncIdle()).resolves.toBeUndefined();
  });

  it('a finishing startSync does not clear a slot a tracked run has taken over', async () => {
    // startSync publishes its own run; the background task then chains behind it. When the
    // foreground run finishes it must NOT null the slot out from under the successor — that is
    // exactly what would leave forget() blind again.
    const foreground = gate();
    incrementalSync.mockImplementation(async () => {
      await foreground.promise;
      return { chats: 0, messages: 0 };
    });
    const started = startSync();

    const background = gate();
    const tracked = runTrackedSync(() => background.promise);

    let idle = false;
    const waiting = awaitSyncIdle().then(() => {
      idle = true;
    });

    foreground.open();
    await started;
    await settle();
    expect(idle).toBe(false); // the background page is still in flight

    background.open();
    await tracked;
    await waiting;
    expect(idle).toBe(true);
  });
});

describe('first sync — stable snapshot completion', () => {
  it('waits for capabilities when boot has not published server info yet', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    let resolveServerInfo!: (info: ServerInfo) => void;
    fetchServerInfo.mockImplementationOnce(
      () =>
        new Promise<ServerInfo>((resolve) => {
          resolveServerInfo = resolve;
        }),
    );
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      return { chats: 3, messages: 7 };
    });

    connectSession('https://boot-race.example', SNAPSHOT_SERVER_INFO);
    useSessionStore.setState({ serverInfo: null });
    const running = startSync();
    await settle();

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(fullSync).not.toHaveBeenCalled();

    resolveServerInfo(SNAPSHOT_SERVER_INFO);
    await running;
    expect(beginRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({ exhaustive: true });
    expect(setSyncMarkerWithinTransaction).toHaveBeenCalledTimes(1);
  });

  it('keeps the additive bounded path when the server omits the snapshot capability', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });

    connectSession('https://legacy.example');
    await startSync();

    expect(pinTransport).not.toHaveBeenCalled();
    expect(beginRepairSnapshot).not.toHaveBeenCalled();
    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(fullSync.mock.calls[0]?.[2]).toMatchObject({
      commitMarker: true,
      failOnChatError: false,
    });
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).not.toHaveProperty('exhaustive');
    expect(isDeletionSnapshotInitialized).not.toHaveBeenCalled();
    expect(kvSetWithinTransaction).not.toHaveBeenCalled();
    expect(useSyncStore.getState().status).toBe('done');
  });

  it('runs one stable initialization when an upgraded account has a marker but no proof flag', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: 10, lastSyncedTimestamp: 1_000 });
    isDeletionSnapshotInitialized.mockResolvedValueOnce(false);
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      return { chats: 3, messages: 7 };
    });

    connectSession('https://upgraded.example', SNAPSHOT_SERVER_INFO);
    await startSync();

    expect(isDeletionSnapshotInitialized).toHaveBeenCalledTimes(1);
    expect(incrementalSync).not.toHaveBeenCalled();
    expect(beginRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(fullSync.mock.calls[0]?.[2]).toMatchObject({ commitMarker: false });
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({ exhaustive: true });
    expect(finishRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(setSyncMarkerWithinTransaction).toHaveBeenCalledTimes(1);
    expect(kvSetWithinTransaction).toHaveBeenCalledWith(
      expect.any(Object),
      'sync.deletionSnapshotInitialized',
      '{"v":1}',
    );
    expect(useSyncStore.getState()).toMatchObject({ status: 'done', chats: 3, messages: 7 });
  });

  it('finishes exhaustive deletions and the server lease before installing the marker', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      return { chats: 3, messages: 7 };
    });

    connectSession('https://snapshot.example', SNAPSHOT_SERVER_INFO);
    await startSync();

    expect(pinTransport).toHaveBeenCalledTimes(1);
    expect(beginRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(bindRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(fullSync.mock.calls[0]?.[2]).toMatchObject({
      commitMarker: false,
      failOnChatError: true,
    });
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[1]).toBe(fullSync.mock.calls[0]?.[1]);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({ exhaustive: true });
    expect(finishRepairSnapshot).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000001',
      undefined,
    );
    expect(setSyncMarkerWithinTransaction).toHaveBeenCalledTimes(1);
    expect(setSyncMarkerWithinTransaction.mock.calls[0]?.[1]).toEqual({
      lastSyncedRowId: 42,
      lastSyncedTimestamp: 4_200,
    });
    expect(kvSetWithinTransaction).toHaveBeenCalledWith(
      expect.any(Object),
      'sync.deletionSnapshotInitialized',
      '{"v":1}',
    );
    expect(beginRepairSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      fullSync.mock.invocationCallOrder[0]!,
    );
    expect(fullSync.mock.invocationCallOrder[0]).toBeLessThan(
      syncDeletedMessages.mock.invocationCallOrder[0]!,
    );
    expect(syncDeletedMessages.mock.invocationCallOrder[0]).toBeLessThan(
      finishRepairSnapshot.mock.invocationCallOrder[0]!,
    );
    expect(finishRepairSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      setSyncMarkerWithinTransaction.mock.invocationCallOrder[0]!,
    );
    expect(cancelRepairSnapshot).not.toHaveBeenCalled();
    expect(useSyncStore.getState()).toMatchObject({
      status: 'done',
      chats: 3,
      messages: 7,
      error: null,
    });
  });

  it('reads the retained v2 ledger even when live deletion discovery is unavailable', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      return { chats: 3, messages: 7 };
    });

    connectSession('https://snapshot.example', {
      ...SNAPSHOT_SERVER_INFO,
      supports_message_deleted: false,
    });
    await startSync();

    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({
      exhaustive: true,
      supported: true,
    });
    expect(kvSetWithinTransaction).toHaveBeenCalledWith(
      expect.any(Object),
      'sync.deletionSnapshotInitialized',
      '{"v":1}',
    );
  });

  it('keeps additive sync usable while RCS prevents a stable server snapshot', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    beginRepairSnapshot.mockRejectedValueOnce(new RepairSnapshotRcsActiveError());

    connectSession('https://rcs.example', { ...SNAPSHOT_SERVER_INFO, rcs: true });
    await startSync();

    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(fullSync.mock.calls[0]?.[2]).toMatchObject({
      commitMarker: true,
      failOnChatError: false,
    });
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).not.toHaveProperty('exhaustive');
    expect(finishRepairSnapshot).not.toHaveBeenCalled();
    expect(kvSetWithinTransaction).not.toHaveBeenCalled();
    expect(useSyncStore.getState().status).toBe('done');
  });

  it('cancels a lease whose finish fails and leaves the first-sync marker empty', async () => {
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      return { chats: 3, messages: 7 };
    });
    finishRepairSnapshot.mockRejectedValueOnce(new Error('snapshot finish failed'));

    connectSession('https://snapshot.example', SNAPSHOT_SERVER_INFO);
    await startSync();

    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({ exhaustive: true });
    expect(finishRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(setSyncMarkerWithinTransaction).not.toHaveBeenCalled();
    expect(kvSetWithinTransaction).not.toHaveBeenCalled();
    expect(cancelRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(useSyncStore.getState()).toMatchObject({
      status: 'error',
      error: 'snapshot finish failed',
    });
  });
});

describe('full repair — cancellation ownership', () => {
  it('binds one crawl, verifies it, then reconciles and installs the rebuilt marker', async () => {
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      options.onServerView?.({
        chats: new Map([['chat-a', 7]]),
        messages: new Map(),
        attachmentsByMessage: new Map(),
      });
      return { chats: 1, messages: 0 };
    });

    connectSession('https://repair.example', SNAPSHOT_SERVER_INFO);
    await startFullRepair();

    expect(beginRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(bindRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(finishRepairSnapshot).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages).toHaveBeenCalledTimes(1);
    expect(syncDeletedMessages.mock.calls[0]?.[1]).toBe(fullSync.mock.calls[0]?.[1]);
    expect(syncDeletedMessages.mock.calls[0]?.[2]).toMatchObject({ exhaustive: true });
    expect(reconcileFullRepairPruneExposure).toHaveBeenCalledTimes(1);
    expect(setSyncMarkerWithinTransaction).toHaveBeenCalledTimes(1);
    expect(kvSetWithinTransaction).toHaveBeenCalledWith(
      expect.any(Object),
      'sync.deletionSnapshotInitialized',
      '{"v":1}',
    );
    expect(mockReconcileMessageNotifications).toHaveBeenCalledWith(mockSyncDb, mockAccountLease);
    expect(beginRepairSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      fullSync.mock.invocationCallOrder[0]!,
    );
    expect(fullSync.mock.invocationCallOrder[0]).toBeLessThan(
      finishRepairSnapshot.mock.invocationCallOrder[0]!,
    );
    expect(finishRepairSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      reconcileFullRepairPruneExposure.mock.invocationCallOrder[0]!,
    );
    expect(reconcileFullRepairPruneExposure.mock.invocationCallOrder[0]).toBeLessThan(
      setSyncMarkerWithinTransaction.mock.invocationCallOrder[0]!,
    );
    expect(useSyncStore.getState()).toMatchObject({
      repairStatus: 'done',
      repairPhase: 'Repair complete',
    });
  });

  it('keeps old-server refresh additive and reports its limited completion truthfully', async () => {
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      options.onServerView?.({
        chats: new Map([['chat-a', 7]]),
        messages: new Map(),
        attachmentsByMessage: new Map(),
      });
      return { chats: 1, messages: 0 };
    });

    connectSession('https://old-repair.example');
    await startFullRepair();

    expect(beginRepairSnapshot).not.toHaveBeenCalled();
    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(captureFullRepairPruneExposure).not.toHaveBeenCalled();
    expect(bindRepairSnapshot).not.toHaveBeenCalled();
    expect(finishRepairSnapshot).not.toHaveBeenCalled();
    expect(reconcileFullRepairPruneExposure).not.toHaveBeenCalled();
    expect(setSyncMarkerWithinTransaction).not.toHaveBeenCalled();
    expect(kvSetWithinTransaction).not.toHaveBeenCalled();
    expect(cancelRepairSnapshot).not.toHaveBeenCalled();
    expect(useSyncStore.getState()).toMatchObject({
      repairStatus: 'done',
      repairPhase: 'Refresh complete (limited)',
    });
  });

  it('aborts the active request and leaves the previous marker untouched', async () => {
    let repairOptions:
      | {
          maxMessagesPerChat?: number;
          failOnChatError?: boolean;
          commitMarker?: boolean;
          signal?: AbortSignal;
        }
      | undefined;
    fullSync.mockImplementation(
      async (_db: unknown, _api: unknown, options: typeof repairOptions) => {
        repairOptions = options;
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('repair request aborted'), { name: 'AbortError' }));
          });
        });
        return { chats: 0, messages: 0 };
      },
    );

    connectSession('https://repair.example', SNAPSHOT_SERVER_INFO);
    const running = startFullRepair();
    await settle();

    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(repairOptions).toMatchObject({
      maxMessagesPerChat: 0,
      failOnChatError: true,
      commitMarker: false,
    });
    expect(repairOptions?.signal?.aborted).toBe(false);
    expect(useSyncStore.getState().repairStatus).toBe('running');

    expect(cancelFullRepair()).toBe(true);
    expect(repairOptions?.signal?.aborted).toBe(true);
    await expect(running).resolves.toBeUndefined();

    expect(setSyncMarkerWithinTransaction).not.toHaveBeenCalled();
    expect(cancelRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(useSyncStore.getState()).toMatchObject({
      status: 'idle',
      repairStatus: 'cancelled',
      repairPhase: 'Repair stopped',
    });
    expect(mockReleaseInvalidation).toHaveBeenCalledTimes(1);
  });

  it('abandons a repair when the RCS provider epoch rotates during its crawl', async () => {
    const crawl = gate();
    let shouldAbort: (() => boolean) | undefined;
    fullSync.mockImplementation(async (_db, _api, options) => {
      shouldAbort = options.shouldAbort;
      await crawl.promise;
      return { chats: 0, messages: 0 };
    });
    const providerEpochA = `gpe1_${'A'.repeat(43)}`;
    const providerEpochB = `gpe1_${'E'.repeat(43)}`;
    const serverInfoA: ServerInfo = {
      ...SNAPSHOT_SERVER_INFO,
      rcs: true,
      supports_rcs_epoch_qualified_ids: true,
      rcs_provider_epoch: providerEpochA,
    };
    const serverInfoB: ServerInfo = {
      ...serverInfoA,
      rcs_provider_epoch: providerEpochB,
    };
    const origin = 'https://provider-rotation.example';

    expect(currentRcsProviderEpoch(serverInfoA)).toBe(providerEpochA);
    expect(currentRcsProviderEpoch(serverInfoB)).toBe(providerEpochB);
    expect(providerEpochB).not.toBe(providerEpochA);

    connectSession(origin, serverInfoA);
    const running = startFullRepair();
    await settle();

    expect(fullSync).toHaveBeenCalledTimes(1);
    expect(shouldAbort?.()).toBe(false);
    const { transportRevision } = useSessionStore.getState();
    expect(
      useSessionStore.getState().setServerInfoForTransport(origin, transportRevision, serverInfoB),
    ).toBe(true);
    expect(shouldAbort?.()).toBe(true);

    crawl.open();
    await expect(running).resolves.toBeUndefined();

    expect(cancelRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(syncDeletedMessages).not.toHaveBeenCalled();
    expect(finishRepairSnapshot).not.toHaveBeenCalled();
    expect(reconcileFullRepairPruneExposure).not.toHaveBeenCalled();
    expect(setSyncMarkerWithinTransaction).not.toHaveBeenCalled();
    expect(kvSetWithinTransaction).not.toHaveBeenCalled();
    expect(mockReconcileMessageNotifications).not.toHaveBeenCalled();
    expect(syncContacts).not.toHaveBeenCalled();
    expect(useSyncStore.getState()).toMatchObject({
      repairStatus: 'cancelled',
      repairPhase: 'Repair stopped',
      repairLog: expect.arrayContaining([
        'Repair stopped because the connection changed. Restart it to continue.',
      ]),
    });
  });

  it('releases the server lease when snapshot finish fails', async () => {
    fullSync.mockImplementation(async (_db, _api, options) => {
      options.onServerMarker?.({ lastSyncedRowId: 42, lastSyncedTimestamp: 4_200 });
      options.onServerView?.({
        chats: new Map([['chat-a', 7]]),
        messages: new Map(),
        attachmentsByMessage: new Map(),
      });
      return { chats: 1, messages: 0 };
    });
    finishRepairSnapshot.mockRejectedValueOnce(new Error('snapshot finish failed'));

    connectSession('https://repair.example', SNAPSHOT_SERVER_INFO);
    await startFullRepair();

    expect(cancelRepairSnapshot).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(reconcileFullRepairPruneExposure).not.toHaveBeenCalled();
    expect(setSyncMarkerWithinTransaction).not.toHaveBeenCalled();
    expect(useSyncStore.getState()).toMatchObject({
      repairStatus: 'error',
      repairPhase: 'Repair failed',
    });
  });
});

/**
 * The tracked slot must never SUBSTITUTE for a foreground sync.
 *
 * The background task pages an incremental catch-up and nothing else — no chat-list refresh, no
 * deletion catch-up, no contacts sync, no first-sync branch, no begin/progress/done for the sync
 * banner. Handing that run back to a boot / pull-to-refresh / resume (which is what one shared
 * slot did) means the whole pipeline is silently skipped: the refresh spinner tracks work the
 * user did not ask for and clears having done none of the work they did.
 */
describe('startSync vs. the tracked slot', () => {
  it('passes the session ownership check into incremental commits', async () => {
    const request = gate();
    let shouldAbort: (() => boolean) | undefined;
    incrementalSync.mockImplementation(
      async (_db: unknown, _api: unknown, opts: { shouldAbort?: () => boolean }) => {
        shouldAbort = opts.shouldAbort;
        await request.promise;
        return { chats: 0, messages: 0 };
      },
    );

    connectSession('https://guarded.example');
    const running = startSync();
    await settle();
    expect(shouldAbort?.()).toBe(false);

    disconnectSession();
    expect(shouldAbort?.()).toBe(true);

    request.open();
    await running;
  });

  it('cannot overwrite a replacement account banner or launch its contacts sync after retiring', async () => {
    const request = gate();
    incrementalSync.mockImplementation(async () => {
      await request.promise;
      return { chats: 7, messages: 70 };
    });

    connectSession('https://old.example');
    const oldRun = startSync();
    await settle();
    expect(useSyncStore.getState().status).toBe('syncing');

    disconnectSession();
    connectSession('https://new.example');
    // Represent the replacement account's own pending banner while A unwinds behind the scenes.
    useSyncStore.getState().reset();
    useSyncStore.getState().begin();

    request.open();
    await oldRun;

    expect(useSyncStore.getState()).toMatchObject({
      status: 'syncing',
      chats: 0,
      messages: 0,
      error: null,
    });
    expect(syncContacts).not.toHaveBeenCalled();
  });

  it('does not publish an old account error after its session is retired', async () => {
    const request = gate();
    incrementalSync.mockImplementation(async () => {
      await request.promise;
      throw new Error('old account failed late');
    });

    connectSession('https://old.example');
    const oldRun = startSync();
    await settle();
    disconnectSession();
    connectSession('https://new.example');
    useSyncStore.getState().reset();

    request.open();
    await oldRun;

    expect(useSyncStore.getState()).toMatchObject({ status: 'idle', error: null });
    expect(syncContacts).not.toHaveBeenCalled();
  });

  it('abandons a server-capability response that returns after Disconnect', async () => {
    const request = gate();
    fetchServerInfo.mockImplementation(async () => {
      await request.promise;
      return SERVER_INFO;
    });

    connectSession('https://old.example');
    // Force the fallback request instead of using the already-cached connected server info.
    useSessionStore.setState({ serverInfo: null });
    const oldRun = startSync();
    await settle();
    expect(fetchServerInfo).toHaveBeenCalledTimes(1);

    disconnectSession();
    request.open();
    await oldRun;

    expect(incrementalSync).not.toHaveBeenCalled();
    expect(syncContacts).not.toHaveBeenCalled();
  });

  it('still runs the WHOLE pipeline when a tracked run holds the slot', async () => {
    connectSession('https://tracked-slot.example');
    const background = gate();
    const tracked = runTrackedSync(() => background.promise);

    const foreground = startSync(); // the user opens the app / pulls to refresh mid-task
    expect(foreground).not.toBe(tracked);

    // Serialized, not concurrent: both walk the same cursor, so the foreground run waits.
    await settle();
    expect(syncAllChats).not.toHaveBeenCalled();

    background.open();
    await tracked;
    await foreground;

    // The steps the tracked run does NOT perform, and which used to be skipped entirely.
    expect(syncAllChats).toHaveBeenCalledTimes(1);
    expect(incrementalSync).toHaveBeenCalledTimes(1);
    expect(syncContacts).toHaveBeenCalledTimes(1);
  });

  /**
   * …but only within ONE session.
   *
   * `forget()` gives a dying sync 20 seconds and then wipes regardless, so on a large account the
   * previous server's run is routinely still in the slot when the user connects to the next one.
   * Coalescing on "a promise is present" handed `connect()` that doomed run as if it were the new
   * server's initial sync, so the new server never got one — and silently, because the old run
   * resolves normally and reports done over an empty inbox.
   */
  it('never hands a NEW session the run belonging to the previous account', async () => {
    const oldRun = gate();
    incrementalSync.mockImplementation(async () => {
      await oldRun.promise;
      return { chats: 0, messages: 0 };
    });

    connectSession('https://old.example');
    const forServerA = startSync();
    await settle();
    expect(syncAllChats).toHaveBeenCalledTimes(1); // A's run is genuinely under way

    // Disconnect + connect to a different server while A's run is still unwinding.
    disconnectSession();
    connectSession('https://new.example');
    const forServerB = startSync();
    expect(forServerB).not.toBe(forServerA);

    // Chained, not concurrent — both walk the same cursor, and both must stay visible to the drain.
    await settle();
    expect(syncAllChats).toHaveBeenCalledTimes(1);

    oldRun.open();
    await forServerA;
    await forServerB;
    // The new server got its OWN full pipeline run, which is what used to be skipped entirely.
    expect(syncAllChats).toHaveBeenCalledTimes(2);
  });

  /**
   * …and "one session" means one session INSTANCE, not one URL.
   *
   * Reconnecting to the SAME server is the ordinary reason people tap Disconnect — a changed
   * password, a rotated tunnel URL, an accidental tap — and `sanitizeServerAddress` is
   * deterministic, so the restored origin string is byte-identical. Keying on the origin therefore
   * matched the DEAD run twice over: `connect()` was handed it (so the new session never synced at
   * all — no first-sync branch, no chat-list refresh, no deletion catch-up, no contacts sync, no
   * spinner) AND the dead run's own abort check went false again, so its closing phases put the
   * pre-wipe chat snapshot back into the just-emptied DB and committed a marker over the wipe's
   * reset — an inbox of unnamed, message-less chats and a permanent history hole.
   */
  it('never hands a RE-CREATED session the previous run, even on the very same server', async () => {
    const SAME = 'https://gator.example';
    // A post-wipe reconnect finds a reset marker, so this is the FULL-sync branch — the one whose
    // closing phases write from memory and are gated on the abort check.
    getSyncMarker.mockResolvedValue({ lastSyncedRowId: null, lastSyncedTimestamp: null });
    const doomedRun = gate();
    let deadRunShouldAbort: (() => boolean) | undefined;
    fullSync.mockImplementation(
      async (_db: unknown, _api: unknown, opts: { shouldAbort?: () => boolean }) => {
        deadRunShouldAbort ??= opts.shouldAbort;
        await doomedRun.promise;
        return { chats: 0, messages: 0 };
      },
    );

    connectSession(SAME);
    const doomed = startSync();
    await settle();
    expect(fullSync).toHaveBeenCalledTimes(1); // genuinely paging
    expect(deadRunShouldAbort?.()).toBe(false); // …under a live session

    disconnectSession(); // Disconnect: the wipe follows, the run keeps unwinding
    expect(deadRunShouldAbort?.()).toBe(true);

    connectSession(SAME); // …and back to the same server, identical origin string
    const fresh = startSync();
    expect(fresh).not.toBe(doomed);
    // The run belonging to the destroyed session must STAY disowned.
    expect(deadRunShouldAbort?.()).toBe(true);

    // Chained, not concurrent — both stay visible to the drain and neither pages alongside the other.
    await settle();
    expect(fullSync).toHaveBeenCalledTimes(1);

    doomedRun.open();
    await doomed;
    await fresh;
    // The reconnected session got its own full pipeline run.
    expect(fullSync).toHaveBeenCalledTimes(2);
    // The retired run must not launch contact work under the replacement account.
    expect(syncContacts).toHaveBeenCalledTimes(1);
  });

  it('a foreground run in flight is still shared by other foreground callers', async () => {
    connectSession('https://foreground-coalesce.example');
    const foregroundGate = gate();
    incrementalSync.mockImplementation(async () => {
      await foregroundGate.promise;
      return { chats: 0, messages: 0 };
    });

    const first = startSync();
    const second = startSync();
    expect(second).toBe(first); // coalesced — one run, not two syncs hammering the server

    foregroundGate.open();
    await first;
    expect(syncAllChats).toHaveBeenCalledTimes(1);
  });

  it('uses one pre-open account scope for both attachment-cache retirement phases', async () => {
    connectSession('https://cache-scope.example');
    const callOrder: string[] = [];
    mockEnsureDatabase.mockImplementationOnce(async () => {
      // The account lease must be captured before the first await can cross a Disconnect boundary.
      expect(mockCaptureRealtimeDeliveryLease).toHaveBeenCalledTimes(1);
      return mockSyncDb;
    });
    mockRetireInactiveEntries
      .mockImplementationOnce(async () => {
        callOrder.push('retire');
      })
      .mockImplementationOnce(async () => {
        callOrder.push('retire');
      });
    mockDrainDueRetirements
      .mockImplementationOnce(async () => {
        callOrder.push('drain');
      })
      .mockImplementationOnce(async () => {
        callOrder.push('drain');
      });

    await startSync();

    expect(mockCaptureRealtimeDeliveryLease).toHaveBeenCalledTimes(1);
    expect(mockCreateAttachmentCacheAccountScope).toHaveBeenCalledTimes(1);
    expect(mockCreateAttachmentCacheAccountScope).toHaveBeenCalledWith(mockAccountLease);
    expect(mockRetireInactiveEntries).toHaveBeenCalledTimes(2);
    expect(mockRetireInactiveEntries).toHaveBeenNthCalledWith(1, mockSyncDb, {
      scope: mockAttachmentCacheScope,
    });
    expect(mockRetireInactiveEntries).toHaveBeenNthCalledWith(2, mockSyncDb, {
      scope: mockAttachmentCacheScope,
    });
    expect(mockDrainDueRetirements).toHaveBeenCalledTimes(2);
    expect(mockDrainDueRetirements).toHaveBeenNthCalledWith(1, mockSyncDb, {
      scope: mockAttachmentCacheScope,
    });
    expect(mockDrainDueRetirements).toHaveBeenNthCalledWith(2, mockSyncDb, {
      scope: mockAttachmentCacheScope,
    });
    expect(callOrder).toEqual(['retire', 'drain', 'retire', 'drain']);
  });

  it.each([false, true])(
    'cleans newly hidden attachment cache after provider sync (repair=%s)',
    async (repair) => {
      connectSession('https://provider-cache.example', {
        server_version: '2.0.0',
        supports_message_state_sync: true,
        message_state_sync_version: 1,
        supports_provider_repair_snapshot: true,
        imessage_provider_epoch: '11111111-1111-4111-8111-111111111111',
      });
      const order: string[] = [];
      mockRetireInactiveEntries.mockImplementation(async () => {
        order.push('retire');
      });
      mockDrainDueRetirements.mockImplementation(async () => {
        order.push('drain');
      });
      syncProviderMessages.mockImplementationOnce(async () => {
        order.push('provider-state');
        return { chats: 1, messages: 2 };
      });
      await (repair ? startFullRepair() : startSync());
      expect(order).toEqual(['retire', 'drain', 'provider-state', 'retire', 'drain']);
      expect(mockRetireInactiveEntries).toHaveBeenLastCalledWith(mockSyncDb, {
        scope: mockAttachmentCacheScope,
      });
      expect(mockDrainDueRetirements).toHaveBeenLastCalledWith(mockSyncDb, {
        scope: mockAttachmentCacheScope,
      });
    },
  );

  it.each([
    [
      'checked',
      'Repair complete',
      'Re-downloaded every chat and checked deleted messages with the server; RCS history was refreshed additively.',
    ],
    [
      'check-paused',
      'Refresh complete (limited)',
      'Re-downloaded every chat; the deleted-message check did not finish, so it continues automatically on later syncs.',
    ],
  ] as const)(
    'reports a Full Repair whose deleted-message check %s',
    async (repairResult, phase, note) => {
      connectSession('https://provider-repair.example', {
        server_version: '2.0.0',
        supports_message_state_sync: true,
        message_state_sync_version: 1,
        supports_provider_repair_snapshot: true,
        imessage_provider_epoch: '11111111-1111-4111-8111-111111111111',
      });
      syncProviderMessages.mockResolvedValueOnce({ chats: 1, messages: 2, repairResult });

      await startFullRepair();

      expect(useSyncStore.getState()).toMatchObject({ repairStatus: 'done', repairPhase: phase });
      expect(useSyncStore.getState().repairLog).toContain(note);
    },
  );

  it("shows the provider repair's progress notes on the repair screen", async () => {
    connectSession('https://provider-repair.example', {
      server_version: '2.0.0',
      supports_message_state_sync: true,
      message_state_sync_version: 1,
      supports_provider_repair_snapshot: true,
      imessage_provider_epoch: '11111111-1111-4111-8111-111111111111',
    });
    syncProviderMessages.mockImplementationOnce(
      async (
        _db: unknown,
        options: { onRepairNote?: (phase: string, message: string) => void },
      ) => {
        options.onRepairNote?.('Checking deleted messages', 'Asking the server.');
        return { chats: 1, messages: 2, repairResult: 'checked' };
      },
    );

    await startFullRepair();

    expect(useSyncStore.getState().repairLog).toContain('Asking the server.');
  });

  it('does not start provider cleanup after account ownership is revoked', async () => {
    connectSession('https://provider-cache.example', {
      server_version: '2.0.0',
      supports_message_state_sync: true,
      message_state_sync_version: 1,
      supports_provider_repair_snapshot: true,
      imessage_provider_epoch: '11111111-1111-4111-8111-111111111111',
    });
    syncProviderMessages.mockImplementationOnce(async () => {
      mockAccountLeaseCurrent = false;
      return { chats: 1, messages: 2 };
    });
    await startSync();
    expect(mockRetireInactiveEntries).toHaveBeenCalledTimes(1);
    expect(mockDrainDueRetirements).toHaveBeenCalledTimes(1);
    expect(useSyncStore.getState().status).toBe('syncing');
  });

  it('stops after account ownership expires without a session-epoch change', async () => {
    const request = gate();
    incrementalSync.mockImplementation(async () => {
      await request.promise;
      return { chats: 7, messages: 70 };
    });

    connectSession('https://lease-guarded.example');
    const running = startSync();
    await settle();
    expect(incrementalSync).toHaveBeenCalledTimes(1);
    expect(mockRetireInactiveEntries).toHaveBeenCalledTimes(1);
    expect(mockDrainDueRetirements).toHaveBeenCalledTimes(1);

    // Revoke only the realtime account lease: the session epoch deliberately stays unchanged.
    mockAccountLeaseCurrent = false;
    useSyncStore.getState().reset();
    useSyncStore.getState().begin();
    request.open();
    await running;

    expect(mockRetireInactiveEntries).toHaveBeenCalledTimes(1);
    expect(mockDrainDueRetirements).toHaveBeenCalledTimes(1);
    expect(syncContacts).not.toHaveBeenCalled();
    expect(useSyncStore.getState()).toMatchObject({
      status: 'syncing',
      chats: 0,
      messages: 0,
      error: null,
    });
  });
});

describe('maybeResumeSync — a failed sync does not hold back the retry', () => {
  // `lastSyncAt` is module state shared with the other tests, which stamp it with the real clock.
  // Run this clock far enough ahead that their stamps are always outside the 10 s window.
  const base = Date.now() + 1_000_000_000;
  let now = base;
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('retries one second after a failed sync', async () => {
    now = base;
    incrementalSync.mockRejectedValueOnce(new Error('offline'));
    connectSession('https://retry.example');
    await startSync();
    expect(useSyncStore.getState().status).toBe('error');
    const callsAfterFailure = incrementalSync.mock.calls.length;

    now = base + 1_000;
    maybeResumeSync();
    await awaitSyncIdle();

    expect(incrementalSync.mock.calls.length).toBe(callsAfterFailure + 1);
  });

  it('still waits 10 seconds after a sync that finished', async () => {
    now = base + 100_000;
    connectSession('https://retry-ok.example');
    await startSync();
    const callsAfterSuccess = incrementalSync.mock.calls.length;

    now = base + 101_000;
    maybeResumeSync();
    await awaitSyncIdle();
    expect(incrementalSync.mock.calls.length).toBe(callsAfterSuccess);

    now = base + 111_000;
    maybeResumeSync();
    await awaitSyncIdle();
    expect(incrementalSync.mock.calls.length).toBe(callsAfterSuccess + 1);
  });
});

describe('maybeResumeSync — catch up again once a restarted server has RCS back', () => {
  // A restarted server lists no RCS chats until its RCS store is back. Sync reuses the cached
  // server info, so the reconnect's one catch-up cannot tell and an RCS chat that got a message
  // during the restart stayed out of date until a pull-to-refresh (device, 2026-11-06).
  const epoch = `gpe1_${'Q'.repeat(43)}`;
  const RCS_READY: ServerInfo = {
    server_version: '2.0.54',
    rcs: true,
    supports_rcs_epoch_qualified_ids: true,
    rcs_provider_epoch: epoch,
  };
  const RCS_STARTING: ServerInfo = { ...RCS_READY, rcs_provider_epoch: null };
  const syncRuns = (): number =>
    incrementalSync.mock.calls.length + syncProviderMessages.mock.calls.length;
  const flush = async (ms = 0): Promise<void> => {
    await jest.advanceTimersByTimeAsync(ms);
    await awaitSyncIdle();
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    // Far past every lastSyncAt stamp the other tests left in module state.
    jest.setSystemTime(Date.now() + 2_000_000_000);
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('runs one more sync as soon as the server reports RCS ready again', async () => {
    connectSession('https://rcs-restart.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);

    maybeResumeSync();
    await flush();
    const afterResume = syncRuns();
    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    // The "not ready" answer is never published: a null epoch in the session would mark live RCS
    // events stale and drop them.
    expect(useSessionStore.getState().serverInfo?.rcs_provider_epoch).toBe(epoch);

    await flush(5_000);
    expect(fetchServerInfo).toHaveBeenCalledTimes(2);
    expect(syncRuns()).toBe(afterResume + 1);

    await flush(30_000);
    expect(fetchServerInfo).toHaveBeenCalledTimes(2);
    expect(syncRuns()).toBe(afterResume + 1);
  });

  it('adds nothing when RCS was already ready at the reconnect', async () => {
    connectSession('https://rcs-ready.example', RCS_READY);
    fetchServerInfo.mockResolvedValue(RCS_READY);

    maybeResumeSync();
    await flush();
    const afterResume = syncRuns();
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(syncRuns()).toBe(afterResume);
  });

  it('with RCS off, asks once and shows a server upgrade’s new switches', async () => {
    connectSession('https://imessage-only.example', SERVER_INFO);
    // The server was upgraded while the app stayed connected: the reconnect must pick that up.
    fetchServerInfo.mockResolvedValue({
      ...SERVER_INFO,
      capabilities: { imessage: { helper: false, files: false, extended: true } },
    });

    maybeResumeSync();
    await flush();
    const afterResume = syncRuns();
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().serverInfo?.capabilities?.imessage.extended).toBe(true);
    expect(syncRuns()).toBe(afterResume);
  });

  it('publishes the ready answer, so new switches show without a cold restart', async () => {
    connectSession('https://rcs-upgraded.example', RCS_READY);
    fetchServerInfo.mockResolvedValue({
      ...RCS_READY,
      capabilities: { imessage: { helper: false, files: false, extended: true } },
    });

    maybeResumeSync();
    await flush();

    expect(useSessionStore.getState().serverInfo?.capabilities?.imessage.extended).toBe(true);
    expect(useSessionStore.getState().serverInfo?.rcs_provider_epoch).toBe(epoch);
  });

  it('never publishes an answer for a transport that was replaced while it was asked', async () => {
    connectSession('https://rcs-replaced.example', RCS_READY);
    let answer!: (info: ServerInfo) => void;
    fetchServerInfo.mockImplementationOnce(
      () =>
        new Promise<ServerInfo>((resolve) => {
          answer = resolve;
        }),
    );

    maybeResumeSync();
    await flush();
    // A newer transport (here: the same account's credential replaced) supersedes the question.
    const session = useSessionStore.getState();
    session.replaceCredentialForTransport(
      session.origin!,
      session.password!,
      session.transportRevision,
      'rotated-credential',
    );
    answer({
      ...RCS_READY,
      capabilities: { imessage: { helper: false, files: false, extended: true } },
    });
    await flush();

    expect(useSessionStore.getState().serverInfo?.capabilities?.imessage.extended).not.toBe(true);
  });

  it('stops asking after a disconnect and never syncs the next account', async () => {
    connectSession('https://rcs-gone.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);

    maybeResumeSync();
    await flush();
    disconnectSession();
    const runsAtDisconnect = syncRuns();
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(syncRuns()).toBe(runsAtDisconnect);
  });

  it('gives up after two minutes of RCS still starting', async () => {
    connectSession('https://rcs-slow.example', RCS_READY);
    fetchServerInfo.mockResolvedValue(RCS_STARTING);

    maybeResumeSync();
    await flush();
    const afterResume = syncRuns();
    await flush(125_000);
    const asked = fetchServerInfo.mock.calls.length;
    await flush(60_000);

    expect(asked).toBeLessThanOrEqual(26);
    expect(fetchServerInfo.mock.calls.length).toBe(asked);
    expect(syncRuns()).toBe(afterResume);
  });

  /** The invalidation listener the follow-up registered for its account, as Disconnect fires it. */
  const latestInvalidation = (): (() => void) => {
    const call = mockSubscribeRealtimeGenerationInvalidation.mock.calls.at(-1);
    if (!call) throw new Error('no invalidation subscription');
    return call[1];
  };

  it('registers its account before asking, and Disconnect stops a waiting probe at once', async () => {
    connectSession('https://rcs-disconnect.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);
    mockSubscribeRealtimeGenerationInvalidation.mockClear();
    mockReleaseInvalidation.mockClear();

    maybeResumeSync();
    expect(mockSubscribeRealtimeGenerationInvalidation).toHaveBeenCalledWith(
      mockAccountLease.generation,
      expect.any(Function),
    );
    await flush();
    const runsBefore = syncRuns();

    latestInvalidation()();
    disconnectSession();
    expect(mockReleaseInvalidation).toHaveBeenCalledTimes(1);
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(syncRuns()).toBe(runsBefore);
  });

  it('releases its subscription on every way out', async () => {
    connectSession('https://rcs-release.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);
    mockReleaseInvalidation.mockClear();

    maybeResumeSync();
    await flush(5_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(2);
    expect(mockReleaseInvalidation).toHaveBeenCalledTimes(1);
  });

  it('stops when the account lease is no longer current', async () => {
    connectSession('https://rcs-lease.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);

    maybeResumeSync();
    await flush();
    const runsBefore = syncRuns();
    mockAccountLeaseCurrent = false;
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(syncRuns()).toBe(runsBefore);
  });

  it("never lets account A's pending chain probe or sync once account B has connected", async () => {
    connectSession('https://rcs-account-a.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);

    maybeResumeSync();
    await flush();
    const accountAInvalidation = latestInvalidation();
    const runsBefore = syncRuns();

    disconnectSession();
    accountAInvalidation();
    connectSession('https://rcs-account-b.example', RCS_READY);
    await flush(30_000);

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
    expect(syncRuns()).toBe(runsBefore);
  });

  it('asks once per reconnect, not once per caller', async () => {
    connectSession('https://rcs-twice.example', RCS_READY);
    fetchServerInfo.mockResolvedValueOnce(RCS_STARTING).mockResolvedValue(RCS_READY);

    maybeResumeSync();
    maybeResumeSync();
    await flush();

    expect(fetchServerInfo).toHaveBeenCalledTimes(1);
  });
});
