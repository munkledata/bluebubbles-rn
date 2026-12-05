/**
 * Account ownership at the production UI send barrel.
 *
 * Low-level send orchestrators have their own detailed DB/network tests. These tests pin the
 * composition boundary that screens actually call: complete work holds Disconnect's drain, a
 * retired screen lease is a quiet no-op, and a native picker result cannot adopt the next account.
 */
jest.mock('@db/database', () => ({ getDatabase: jest.fn(() => ({ account: 'A' })) }));
jest.mock('@db/repositories', () => {
  const actual = jest.requireActual('@db/repositories') as Record<string, unknown>;
  return {
    ...actual,
    discardOutgoingMessageWithinTransaction: jest.fn(
      actual.discardOutgoingMessageWithinTransaction as () => unknown,
    ),
    deleteMessageLocalWithinTransaction: jest.fn(
      actual.deleteMessageLocalWithinTransaction as () => unknown,
    ),
    resolveServerSendErrorOwnersWithinTransaction: jest.fn(async () => ({
      chatGuids: [],
      hasEvidence: false,
      hasConflict: false,
    })),
  };
});
/** Leases handed to `accountHttp` (review item 1073). */
const mockAccountHttpLeases: unknown[] = [];
const mockRunOutgoingQueue = jest.fn(async (..._args: unknown[]) => ({ eligible: 0, sent: 0 }));
// The shared client has a different shape, so every `{ account: 'A' }` client assertion below
// proves the request went through the account-bound client.
jest.mock('@/services/clients', () => ({
  http: { account: 'A', shared: true },
  accountHttp: (lease: unknown) => {
    mockAccountHttpLeases.push(lease);
    return { account: 'A' };
  },
}));
jest.mock('@/services/send/outgoingQueueService', () => ({
  ...jest.requireActual('@/services/send/outgoingQueueService'),
  runOutgoingQueue: (...args: unknown[]) => mockRunOutgoingQueue(...args),
}));
jest.mock('@/services/send/sendService', () => ({
  generateTempGuid: jest.fn(() => 'temp-test'),
  sendTextMessage: jest.fn(),
}));
jest.mock('@/services/send/sendAttachmentService', () => {
  class UnsendableAttachmentNameError extends Error {}
  class RcsAttachmentTooLargeError extends Error {}
  class SeveralFilesUnavailableError extends Error {}
  return {
    sendImageMessage: jest.fn(),
    UnsendableAttachmentNameError,
    RcsAttachmentTooLargeError,
    SeveralFilesUnavailableError,
  };
});
jest.mock('@/services/send/outgoingPasteOwnership', () => ({
  createOutgoingPasteOwnershipPreparer: jest.fn(() => jest.fn()),
}));
jest.mock('@/services/send/sendReactionService', () => ({ sendReactionMessage: jest.fn() }));
jest.mock('@/services/send/sendEditService', () => ({
  sendEdit: jest.fn(),
  sendUnsend: jest.fn(),
}));
jest.mock('@/services/send/sendEffectService', () => ({ sendIMessageEffect: jest.fn() }));
jest.mock('@/services/send/sendSubjectService', () => ({ sendIMessageSubject: jest.fn() }));
jest.mock('@/services/send/rcsAttemptCapability', () => ({
  ...jest.requireActual('@/services/send/rcsAttemptCapability'),
  captureSessionRcsCapabilityLease: jest.fn(),
}));
jest.mock('@/services/send/sendContactService', () => ({
  contactDisplayName: jest.fn(() => 'Contact'),
  hasContactContent: jest.fn((contact: { firstName?: string }) =>
    Boolean(contact.firstName?.trim()),
  ),
  sendContactMessage: jest.fn(),
}));
jest.mock('@/services/send/sendLocationService', () => ({
  sendCurrentLocationMessage: jest.fn(),
}));
jest.mock('@/services/location/currentLocation', () => ({
  acquireCurrentLocation: jest.fn(),
}));
jest.mock('@/services/location/expoLocationAdapter', () => ({
  getExpoLocationAdapter: jest.fn(() => ({ native: 'location' })),
}));
jest.mock('@/services/contacts/contactsService', () => ({ pickContact: jest.fn() }));
jest.mock('@/services/send/attachmentUpload', () => ({
  expoAttachmentUploader: jest.fn(),
  expoFileExists: jest.fn(async () => true),
  expoFileSize: jest.fn(async () => null),
}));
jest.mock('@/services/send/uploadControl', () => {
  // The real gate helpers (pure); send/index.ts builds the paced RCS uploader at module load.
  const actual = jest.requireActual<typeof import('@/services/send/uploadControl')>(
    '@/services/send/uploadControl',
  );
  // A real registry, because a waiting file of a multi-file pick registers while it waits; only
  // cancel is spied on. (Its methods use no `this`, so they can be passed on directly.)
  const registry = actual.createUploadRegistry();
  return {
    ...actual,
    uploadRegistry: {
      add: registry.add,
      has: registry.has,
      cancelAll: registry.cancelAll,
      awaitIdle: registry.awaitIdle,
      cancel: jest.fn((key: string) => registry.cancel(key)),
      get pending() {
        return registry.pending;
      },
      get size() {
        return registry.size;
      },
    },
  };
});
// eslint-disable-next-line import/first
import {
  acquireAndSendCurrentLocation,
  discardMessage,
  editText,
  pickAndSendContact,
  react,
  recoverOutgoing,
  reply,
  retry,
  send,
  sendContactCard,
  sendEffect,
  sendImage,
  sendSubject,
  sendImages,
  sendTextAttachment,
  unsend,
} from '@/services/send';
// eslint-disable-next-line import/first
import { pickContact } from '@/services/contacts/contactsService';
// eslint-disable-next-line import/first
import { sendContactMessage } from '@/services/send/sendContactService';
// eslint-disable-next-line import/first
import { sendCurrentLocationMessage } from '@/services/send/sendLocationService';
// eslint-disable-next-line import/first
import { acquireCurrentLocation } from '@/services/location/currentLocation';
// eslint-disable-next-line import/first
import { sendTextMessage } from '@/services/send/sendService';
// eslint-disable-next-line import/first
import {
  RcsAttachmentTooLargeError,
  sendImageMessage,
  SeveralFilesUnavailableError,
  UnsendableAttachmentNameError,
} from '@/services/send/sendAttachmentService';
// eslint-disable-next-line import/first
import { expoFileSize } from '@/services/send/attachmentUpload';
// eslint-disable-next-line import/first
import { sendReactionMessage } from '@/services/send/sendReactionService';
// eslint-disable-next-line import/first
import { sendEdit, sendUnsend } from '@/services/send/sendEditService';
// eslint-disable-next-line import/first
import { captureSessionRcsCapabilityLease } from '@/services/send/rcsAttemptCapability';
// eslint-disable-next-line import/first
import { UploadGateCancelledError, uploadRegistry } from '@/services/send/uploadControl';
// eslint-disable-next-line import/first
import {
  deleteMessageLocalWithinTransaction,
  discardOutgoingMessageWithinTransaction,
} from '@db/repositories';
// eslint-disable-next-line import/first
import { getDatabase } from '@db/database';
// eslint-disable-next-line import/first
import { useSessionStore } from '@state/sessionStore';
// eslint-disable-next-line import/first
import { ServerInfo } from '@core/models';
// eslint-disable-next-line import/first
import { createAttachmentCacheAccountScope } from '@/services/download/attachmentCacheAccountScope';
// eslint-disable-next-line import/first
import { attachmentCacheCoordinator } from '@/services/download/attachmentCacheCoordinator';
// eslint-disable-next-line import/first
import {
  captureRealtimeDeliveryLease,
  pauseRealtimeDeliveries,
  resumeRealtimeDeliveries,
} from '@/services/realtime/deliveryCoordinator';
// eslint-disable-next-line import/first
import { createTestDb } from '../support/testDb';

const RCS_PROVIDER_EPOCH = `gpe1_${'A'.repeat(43)}`;
const rcsChatGuid = (sourceId: string): string =>
  `RCS;-;g1.${RCS_PROVIDER_EPOCH}.${Buffer.from(sourceId).toString('base64url')}`;
const rcsMessageGuid = (sourceId: string): string =>
  `rcs-g1.${RCS_PROVIDER_EPOCH}.${Buffer.from(sourceId).toString('base64url')}`;
const RCS_CHAT_A = rcsChatGuid('chat-a');
const RCS_CHAT_B = rcsChatGuid('chat-b');
const RCS_MESSAGE_A = rcsMessageGuid('message-a');
const RCS_SERVER_INFO = ServerInfo.parse({
  version: '2.0.0',
  private_api: true,
  rcs: true,
  supports_rcs_epoch_qualified_ids: true,
  rcs_provider_epoch: RCS_PROVIDER_EPOCH,
  supports_message_part_topology: true,
  capabilities: { imessage: { helper: false, files: true, extended: false } },
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('deferred operation did not reach its test seam');
}

function activeForegroundLifecycle(): {
  isActive(): boolean;
  subscribeToInactive(listener: () => void): () => void;
} {
  return {
    isActive: () => true,
    subscribeToInactive: () => () => undefined,
  };
}

const mockSendText = sendTextMessage as jest.Mock;
const mockPickContact = pickContact as jest.Mock;
const mockSendContact = sendContactMessage as jest.Mock;
const mockSendLocation = sendCurrentLocationMessage as jest.Mock;
const mockAcquireLocation = acquireCurrentLocation as jest.Mock;
const mockSendImage = sendImageMessage as jest.Mock;
const mockFileSize = expoFileSize as jest.Mock;
const mockSendReaction = sendReactionMessage as jest.Mock;
const mockSendEdit = sendEdit as jest.Mock;
const mockSendUnsend = sendUnsend as jest.Mock;
const mockCaptureCapability = captureSessionRcsCapabilityLease as jest.Mock;
const mockDiscardOutgoingWithinTransaction = discardOutgoingMessageWithinTransaction as jest.Mock;
const mockDeleteMessageLocalWithinTransaction = deleteMessageLocalWithinTransaction as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  resumeRealtimeDeliveries();
  mockSendText.mockResolvedValue({ tempGuid: 'temp-text' });
  mockSendContact.mockResolvedValue({ tempGuid: 'temp-contact' });
  mockSendLocation.mockResolvedValue({ tempGuid: 'temp-location' });
  mockAcquireLocation.mockResolvedValue({
    status: 'success',
    location: {
      coords: {
        latitude: 39.7392,
        longitude: -104.9903,
        altitude: null,
        accuracy: 25,
        altitudeAccuracy: null,
        heading: null,
        speed: null,
      },
      timestamp: 1_000,
    },
  });
  mockSendImage.mockResolvedValue({ tempGuid: 'temp-image' });
  mockSendReaction.mockResolvedValue({ tempGuid: 'temp-reaction' });
  mockSendEdit.mockResolvedValue({ status: 'accepted' });
  mockSendUnsend.mockResolvedValue({ status: 'accepted' });
  mockCaptureCapability.mockReturnValue({
    kind: 'session',
    origin: 'https://capability.test',
    revision: 1,
    serverInfo: RCS_SERVER_INFO,
    isCurrent: () => true,
    publish: () => true,
  });
  useSessionStore.setState({ serverInfo: RCS_SERVER_INFO });
});

afterEach(async () => {
  await pauseRealtimeDeliveries();
  resumeRealtimeDeliveries();
});

describe('UI send account lease', () => {
  it('does not invoke native location acquisition without the exact server capability', async () => {
    mockCaptureCapability.mockReturnValueOnce({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: { capabilities: { imessage: { helper: false, files: false, extended: false } } },
      isCurrent: () => true,
      publish: () => true,
    });

    await expect(
      acquireAndSendCurrentLocation('any;-;+15551234567', {
        foregroundLifecycle: activeForegroundLifecycle(),
      }),
    ).resolves.toEqual({ status: 'unavailable' });
    expect(mockAcquireLocation).not.toHaveBeenCalled();
    expect(mockSendLocation).not.toHaveBeenCalled();
  });

  it('passes one captured fix and the original capability lease into the location send', async () => {
    const capabilityLease = mockCaptureCapability();
    mockCaptureCapability.mockReturnValueOnce(capabilityLease);
    const unsubscribeForeground = jest.fn();
    mockSendLocation.mockImplementationOnce(async () => {
      expect(unsubscribeForeground).toHaveBeenCalledTimes(1);
      return { tempGuid: 'temp-location' };
    });

    await expect(
      acquireAndSendCurrentLocation('any;-;+15551234567', {
        foregroundLifecycle: {
          isActive: () => true,
          subscribeToInactive: () => unsubscribeForeground,
        },
      }),
    ).resolves.toEqual({ status: 'queued', tempGuid: 'temp-location' });

    expect(mockAcquireLocation).toHaveBeenCalledTimes(1);
    expect(mockSendLocation).toHaveBeenCalledWith(
      { account: 'A' },
      { account: 'A' },
      {
        chatGuid: 'any;-;+15551234567',
        coordinates: { latitude: 39.7392, longitude: -104.9903 },
      },
      expect.any(Number),
      expect.any(Function),
      capabilityLease,
      expect.any(Function),
    );
    expect(unsubscribeForeground).toHaveBeenCalledTimes(1);
  });

  it('aborts native acquisition when the confirming foreground lifetime ends', async () => {
    let cancelForBackground: (() => void) | undefined;
    const unsubscribeForeground = jest.fn();
    let observedSignal: AbortSignal | undefined;
    mockAcquireLocation.mockImplementationOnce(
      (_adapter: unknown, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          observedSignal = options.signal;
          options.signal?.addEventListener('abort', () => resolve({ status: 'cancelled' }), {
            once: true,
          });
        }),
    );

    const pending = acquireAndSendCurrentLocation('any;-;+15551234567', {
      foregroundLifecycle: {
        isActive: () => true,
        subscribeToInactive: (cancel) => {
          cancelForBackground = cancel;
          return unsubscribeForeground;
        },
      },
    });
    await waitUntil(() => mockAcquireLocation.mock.calls.length === 1);
    cancelForBackground?.();

    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(observedSignal?.aborted).toBe(true);
    expect(unsubscribeForeground).toHaveBeenCalledTimes(1);
    expect(getDatabase).not.toHaveBeenCalled();
    expect(mockSendLocation).not.toHaveBeenCalled();
  });

  it('aborts native acquisition when the captured send capability is revoked', async () => {
    let capabilityCurrent = true;
    mockCaptureCapability.mockReturnValueOnce({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: { capabilities: { imessage: { helper: false, files: true, extended: false } } },
      isCurrent: () => capabilityCurrent,
      publish: () => true,
    });
    let observedSignal: AbortSignal | undefined;
    mockAcquireLocation.mockImplementationOnce(
      (_adapter: unknown, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          observedSignal = options.signal;
          options.signal?.addEventListener('abort', () => resolve({ status: 'cancelled' }), {
            once: true,
          });
        }),
    );

    const pending = acquireAndSendCurrentLocation('any;-;+15551234567', {
      foregroundLifecycle: activeForegroundLifecycle(),
    });
    await waitUntil(() => mockAcquireLocation.mock.calls.length === 1);
    capabilityCurrent = false;
    useSessionStore.setState((state) => ({
      sendCapabilityRevision: state.sendCapabilityRevision + 1,
    }));

    await expect(pending).resolves.toEqual({ status: 'unavailable' });
    expect(observedSignal?.aborted).toBe(true);
    expect(mockSendLocation).not.toHaveBeenCalled();
  });

  it('closes a capability revocation race while acquisition listeners are registering', async () => {
    let capabilityCurrent = true;
    mockCaptureCapability.mockReturnValueOnce({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: { capabilities: { imessage: { helper: false, files: true, extended: false } } },
      isCurrent: () => capabilityCurrent,
      publish: () => true,
    });
    let observedSignal: AbortSignal | undefined;
    mockAcquireLocation.mockImplementationOnce(
      async (_adapter: unknown, options: { signal?: AbortSignal }) => {
        observedSignal = options.signal;
        return { status: 'cancelled' };
      },
    );

    await expect(
      acquireAndSendCurrentLocation('any;-;+15551234567', {
        foregroundLifecycle: {
          isActive: () => true,
          subscribeToInactive: () => {
            capabilityCurrent = false;
            return () => undefined;
          },
        },
      }),
    ).resolves.toEqual({ status: 'unavailable' });

    expect(observedSignal?.aborted).toBe(true);
    expect(getDatabase).not.toHaveBeenCalled();
    expect(mockSendLocation).not.toHaveBeenCalled();
  });

  it('fails closed for helper-only mutations while preserving an enabled RCS reaction', async () => {
    mockCaptureCapability.mockReturnValue({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: {
        ...RCS_SERVER_INFO,
        private_api: false,
      },
      isCurrent: () => true,
      publish: () => true,
    });

    await expect(
      react({ chatGuid: 'iMessage;-;+15551234567', targetGuid: 'm1', reaction: 'love' }),
    ).resolves.toBeNull();
    await expect(
      editText({
        chatGuid: 'iMessage;-;+15551234567',
        messageGuid: 'm1',
        newText: 'edited',
        partIndex: 0,
      }),
    ).resolves.toBeNull();
    await expect(
      unsend({ chatGuid: 'iMessage;-;+15551234567', messageGuid: 'm1', partIndex: 0 }),
    ).resolves.toBeNull();
    await expect(
      reply({
        chatGuid: 'iMessage;-;+15551234567',
        text: 'reply',
        replyToGuid: 'm1',
        replyToPartIndex: 0,
      }),
    ).resolves.toBeNull();

    expect(mockSendReaction).not.toHaveBeenCalled();
    expect(mockSendEdit).not.toHaveBeenCalled();
    expect(mockSendUnsend).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();

    await expect(
      send({ chatGuid: 'iMessage;-;+15551234567', text: 'plain text' }),
    ).resolves.toEqual({ tempGuid: 'temp-text' });
    expect(mockSendText).toHaveBeenCalledTimes(1);

    await expect(
      react({
        chatGuid: rcsChatGuid('+15551234567'),
        targetGuid: rcsMessageGuid('m1'),
        reaction: 'love',
      }),
    ).resolves.toEqual({ tempGuid: 'temp-reaction' });
    expect(mockSendReaction).toHaveBeenCalledTimes(1);
  });

  it('runs current cache work and rejects a retired lease before invoking work', async () => {
    const lease = captureRealtimeDeliveryLease();
    const scope = createAttachmentCacheAccountScope(lease);
    const currentTask = jest.fn(async () => ({ source: 'tracked-account' }) as const);

    await expect(scope.runTracked(currentTask)).resolves.toEqual({ source: 'tracked-account' });
    expect(currentTask).toHaveBeenCalledTimes(1);

    await pauseRealtimeDeliveries();
    resumeRealtimeDeliveries();
    expect(scope.isCurrent()).toBe(false);
    const staleTask = jest.fn(async () => 'wrong-account');
    await expect(scope.runTracked(staleTask)).resolves.toBeNull();
    expect(staleTask).not.toHaveBeenCalled();
  });

  it('drains admitted tracked cache work before completing account revocation', async () => {
    const taskStarted = deferred<void>();
    const releaseTask = deferred<void>();
    let operation: Promise<unknown> | undefined;
    let pause: Promise<void> | undefined;
    try {
      const lease = captureRealtimeDeliveryLease();
      const scope = createAttachmentCacheAccountScope(lease);
      const admittedTask = jest.fn(async () => {
        taskStarted.resolve(undefined);
        await releaseTask.promise;
        return 'finished';
      });
      operation = scope.runTracked(admittedTask);
      await taskStarted.promise;

      let pauseSettled = false;
      pause = pauseRealtimeDeliveries().then(() => {
        pauseSettled = true;
      });
      await Promise.resolve();
      expect(pauseSettled).toBe(false);

      releaseTask.resolve(undefined);
      await expect(operation).resolves.toBe('finished');
      await pause;
      expect(scope.isCurrent()).toBe(false);
      expect(admittedTask).toHaveBeenCalledTimes(1);

      resumeRealtimeDeliveries();
      const successor = createAttachmentCacheAccountScope(captureRealtimeDeliveryLease());
      await expect(successor.runTracked(async () => 'successor')).resolves.toBe('successor');
    } finally {
      releaseTask.resolve(undefined);
      await Promise.allSettled([operation, pause].filter(Boolean) as Promise<unknown>[]);
    }
  });

  it('passes one cache scope from message discard through retirement and retry drain', async () => {
    const { db } = await createTestDb();
    (getDatabase as jest.Mock).mockReturnValueOnce(db);
    mockDiscardOutgoingWithinTransaction.mockResolvedValueOnce(true);
    const retire = jest
      .spyOn(attachmentCacheCoordinator, 'retireInactiveEntries')
      .mockResolvedValue({
        status: 'complete',
        attempted: 0,
        confirmed: 0,
        failed: 0,
        skipped: 0,
      });
    const drain = jest.spyOn(attachmentCacheCoordinator, 'drainDueRetirements').mockResolvedValue({
      status: 'complete',
      attempted: 0,
      confirmed: 0,
      failed: 0,
      skipped: 0,
    });
    const lease = captureRealtimeDeliveryLease();
    try {
      await discardMessage('temp-cache-scope', 1_000, lease);

      expect(retire).toHaveBeenCalledTimes(1);
      expect(drain).toHaveBeenCalledTimes(1);
      const scope = retire.mock.calls[0]?.[1]?.scope;
      expect(scope).toBeDefined();
      expect(scope?.generation).toBe(lease.generation);
      expect(scope?.isCurrent()).toBe(true);
      expect(drain.mock.calls[0]?.[1]?.scope).toBe(scope);
    } finally {
      retire.mockRestore();
      drain.mockRestore();
    }
  });

  it('quietly rejects every ordinary action carrying a retired screen lease', async () => {
    const screenLease = captureRealtimeDeliveryLease();
    await pauseRealtimeDeliveries();
    resumeRealtimeDeliveries();

    await expect(send({ chatGuid: 'chat-a', text: 'A secret' }, screenLease)).resolves.toBeNull();
    await expect(
      sendImage(
        {
          chatGuid: 'chat-a',
          image: {
            uri: 'file:///a.jpg',
            name: 'a.jpg',
            mimeType: 'image/jpeg',
            size: 10,
          },
        },
        screenLease,
      ),
    ).resolves.toBeNull();
    await expect(
      sendImages(
        {
          chatGuid: 'chat-a',
          images: [
            {
              uri: 'file:///a.jpg',
              name: 'a.jpg',
              mimeType: 'image/jpeg',
              size: 10,
            },
          ],
        },
        screenLease,
      ),
    ).resolves.toBeNull();
    await expect(
      sendContactCard({ chatGuid: 'chat-a', contact: { firstName: 'Alice' } }, screenLease),
    ).resolves.toBeNull();
    await expect(pickAndSendContact('chat-a', screenLease)).resolves.toBeNull();
    await expect(
      react({ chatGuid: 'chat-a', targetGuid: 'message-a', reaction: 'love' }, screenLease),
    ).resolves.toBeNull();
    await expect(
      reply(
        {
          chatGuid: 'chat-a',
          text: 'reply',
          replyToGuid: 'message-a',
          replyToPartIndex: 0,
        },
        screenLease,
      ),
    ).resolves.toBeNull();
    await expect(
      editText(
        { messageGuid: 'message-a', newText: 'edited', chatGuid: 'chat-a', partIndex: 0 },
        screenLease,
      ),
    ).resolves.toBeNull();
    await expect(
      unsend({ messageGuid: 'message-a', chatGuid: 'chat-a', partIndex: 0 }, screenLease),
    ).resolves.toBeNull();
    await expect(retry('temp-a', screenLease)).resolves.toBe('stale');
    await expect(discardMessage('message-a', 1_000, screenLease)).resolves.toBe('stale');

    expect(mockSendText).not.toHaveBeenCalled();
    expect(mockSendImage).not.toHaveBeenCalled();
    expect(mockSendContact).not.toHaveBeenCalled();
    expect(mockPickContact).not.toHaveBeenCalled();
    expect(mockSendReaction).not.toHaveBeenCalled();
    expect(mockSendEdit).not.toHaveBeenCalled();
    expect(mockSendUnsend).not.toHaveBeenCalled();
    expect(uploadRegistry.cancel).not.toHaveBeenCalled();
  });

  it('keeps an admitted send visible to Disconnect until the complete operation settles', async () => {
    const response = deferred<{ tempGuid: string }>();
    mockSendText.mockReturnValueOnce(response.promise);

    const pending = send({ chatGuid: 'chat-a', text: 'A secret' });
    await waitUntil(() => mockSendText.mock.calls.length === 1);

    let drained = false;
    const drain = pauseRealtimeDeliveries().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    // Model a future regression that reopens admission too early. The immutable A lease still
    // cannot become current again, and the old completion is returned quietly.
    resumeRealtimeDeliveries();
    response.resolve({ tempGuid: 'temp-a' });

    await expect(pending).resolves.toBeNull();
    await drain;
    expect(drained).toBe(true);
  });

  it('passes a text persistence guard tied to its captured lease', async () => {
    const sendQueued = jest.fn();
    const sendLease = captureRealtimeDeliveryLease();
    await expect(
      send({ chatGuid: 'chat-a', text: 'plain text' }, sendLease, undefined, sendQueued),
    ).resolves.toEqual({ tempGuid: 'temp-text' });

    expect(mockSendText).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.anything(),
      { chatGuid: 'chat-a', text: 'plain text', mentions: undefined },
      expect.any(Number),
      expect.any(Function),
      undefined,
      expect.any(Function),
      expect.anything(),
    );
    const sendGuard = mockSendText.mock.calls[0]?.[6] as (() => boolean) | undefined;
    const sendAdmission = mockSendText.mock.calls[0]?.[4] as
      ((tempGuid: string) => void) | undefined;
    expect(sendGuard?.()).toBe(true);
    sendAdmission?.('temp-send');
    expect(sendQueued).toHaveBeenCalledWith('temp-send');

    await pauseRealtimeDeliveries();
    expect(sendGuard?.()).toBe(false);
    sendAdmission?.('late-send');
    expect(sendQueued).toHaveBeenCalledTimes(1);
    resumeRealtimeDeliveries();
  });

  it('passes both contact persistence fronts guards tied to their captured leases', async () => {
    const directQueued = jest.fn();
    const pickerQueued = jest.fn();
    const directLease = captureRealtimeDeliveryLease();
    await expect(
      sendContactCard(
        {
          chatGuid: RCS_CHAT_A,
          contact: { firstName: 'Alice' },
        },
        directLease,
        undefined,
        directQueued,
      ),
    ).resolves.toEqual({ tempGuid: 'temp-contact' });

    mockPickContact.mockResolvedValueOnce({ firstName: 'Bob' });
    const pickerLease = captureRealtimeDeliveryLease();
    await expect(
      pickAndSendContact(RCS_CHAT_B, pickerLease, undefined, undefined, pickerQueued),
    ).resolves.toEqual({ tempGuid: 'temp-contact' });

    expect(mockSendContact).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.anything(),
      {
        chatGuid: RCS_CHAT_A,
        contact: { firstName: 'Alice' },
        selectedMessageGuid: undefined,
        partIndex: undefined,
      },
      expect.any(Number),
      expect.any(Function),
      expect.anything(),
      expect.any(Function),
    );
    expect(mockSendContact).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.anything(),
      {
        chatGuid: RCS_CHAT_B,
        contact: { firstName: 'Bob' },
        selectedMessageGuid: undefined,
        partIndex: undefined,
      },
      expect.any(Number),
      expect.any(Function),
      expect.anything(),
      expect.any(Function),
    );
    const directGuard = mockSendContact.mock.calls[0]?.[4] as (() => boolean) | undefined;
    const pickerGuard = mockSendContact.mock.calls[1]?.[4] as (() => boolean) | undefined;
    const directAdmission = mockSendContact.mock.calls[0]?.[6] as
      ((tempGuid: string) => void) | undefined;
    const pickerAdmission = mockSendContact.mock.calls[1]?.[6] as
      ((tempGuid: string) => void) | undefined;
    expect(directGuard?.()).toBe(true);
    expect(pickerGuard?.()).toBe(true);
    directAdmission?.('temp-direct-contact');
    pickerAdmission?.('temp-picker-contact');
    expect(directQueued).toHaveBeenCalledWith('temp-direct-contact');
    expect(pickerQueued).toHaveBeenCalledWith('temp-picker-contact');

    await pauseRealtimeDeliveries();
    expect(directGuard?.()).toBe(false);
    expect(pickerGuard?.()).toBe(false);
    directAdmission?.('late-direct-contact');
    pickerAdmission?.('late-picker-contact');
    expect(directQueued).toHaveBeenCalledTimes(1);
    expect(pickerQueued).toHaveBeenCalledTimes(1);
    resumeRealtimeDeliveries();
  });

  it('passes single and multi-image persistence guards tied to their captured leases', async () => {
    const singleQueued = jest.fn();
    const batchAdmission = jest.fn();
    const singleLease = captureRealtimeDeliveryLease();
    await expect(
      sendImage(
        {
          chatGuid: RCS_CHAT_A,
          image: { uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg', size: 10 },
        },
        singleLease,
        undefined,
        singleQueued,
      ),
    ).resolves.toEqual({ tempGuid: 'temp-image' });

    const batchLease = captureRealtimeDeliveryLease();
    await expect(
      sendImages(
        {
          chatGuid: RCS_CHAT_B,
          images: [
            { uri: 'file:///b.jpg', name: 'b.jpg', mimeType: 'image/jpeg', size: 20 },
            { uri: 'file:///c.jpg', name: 'c.jpg', mimeType: 'image/jpeg', size: 30 },
          ],
        },
        batchLease,
        undefined,
        batchAdmission,
      ),
    ).resolves.toEqual([{ tempGuid: 'temp-image' }, { tempGuid: 'temp-image' }]);

    expect(mockSendImage).toHaveBeenCalledTimes(3);
    for (const call of mockSendImage.mock.calls) {
      expect(call).toEqual([
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          chatGuid: expect.stringMatching(new RegExp(`^RCS;-;g1\\.${RCS_PROVIDER_EPOCH}\\.`)),
        }),
        expect.anything(),
        expect.any(Number),
        expect.any(Function),
        undefined,
        expect.any(Function),
        expect.any(Function),
        expect.anything(),
      ]);
    }
    const singleGuard = mockSendImage.mock.calls[0]?.[5] as (() => boolean) | undefined;
    const firstBatchGuard = mockSendImage.mock.calls[1]?.[5] as (() => boolean) | undefined;
    const secondBatchGuard = mockSendImage.mock.calls[2]?.[5] as (() => boolean) | undefined;
    expect(singleGuard?.()).toBe(true);
    expect(firstBatchGuard?.()).toBe(true);
    expect(secondBatchGuard?.()).toBe(true);
    expect(mockSendImage.mock.calls[0]?.[7]).not.toBe(mockSendImage.mock.calls[1]?.[7]);
    expect(mockSendImage.mock.calls[1]?.[7]).toBe(mockSendImage.mock.calls[2]?.[7]);
    const singleAdmission = mockSendImage.mock.calls[0]?.[8] as
      ((tempGuid: string) => void) | undefined;
    const firstBatchAdmission = mockSendImage.mock.calls[1]?.[8] as
      ((tempGuid: string) => void) | undefined;
    singleAdmission?.('temp-single');
    firstBatchAdmission?.('temp-b');
    expect(singleQueued).toHaveBeenCalledWith('temp-single');
    expect(batchAdmission).toHaveBeenCalledWith({
      uri: 'file:///b.jpg',
      queued: true,
      tempGuid: 'temp-b',
    });

    await pauseRealtimeDeliveries();
    expect(singleGuard?.()).toBe(false);
    expect(firstBatchGuard?.()).toBe(false);
    expect(secondBatchGuard?.()).toBe(false);
    singleAdmission?.('late-single');
    firstBatchAdmission?.('late-b');
    expect(singleQueued).toHaveBeenCalledTimes(1);
    expect(batchAdmission).toHaveBeenCalledTimes(1);
    resumeRealtimeDeliveries();
  });

  it('passes React persistence a commit guard tied to the captured screen lease', async () => {
    const screenLease = captureRealtimeDeliveryLease();
    await expect(
      react({ chatGuid: RCS_CHAT_A, targetGuid: RCS_MESSAGE_A, reaction: 'love' }, screenLease),
    ).resolves.toEqual({ tempGuid: 'temp-reaction' });

    expect(mockSendReaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { chatGuid: RCS_CHAT_A, targetGuid: RCS_MESSAGE_A, reaction: 'love' },
      expect.any(Number),
      expect.any(Function),
      expect.anything(),
    );
    const commitGuard = mockSendReaction.mock.calls[0]?.[4] as (() => boolean) | undefined;
    expect(commitGuard?.()).toBe(true);
    await pauseRealtimeDeliveries();
    expect(commitGuard?.()).toBe(false);
    resumeRealtimeDeliveries();
  });

  it('sends up to three chats at once, keeps a multi-image job together and queues a fourth chat', async () => {
    const starts: string[] = [];
    const textResult = deferred<{ tempGuid: string }>();
    const contactResult = deferred<{ tempGuid: string }>();
    const firstImageResult = deferred<{ tempGuid: string }>();
    const secondImageResult = deferred<{ tempGuid: string }>();
    const reactionResult = deferred<{ tempGuid: string }>();
    mockSendText.mockImplementationOnce(() => {
      starts.push('text');
      return textResult.promise;
    });
    mockSendContact.mockImplementationOnce(() => {
      starts.push('contact');
      return contactResult.promise;
    });
    mockSendImage
      .mockImplementationOnce(() => {
        starts.push('image-1');
        return firstImageResult.promise;
      })
      .mockImplementationOnce(() => {
        starts.push('image-2');
        return secondImageResult.promise;
      });
    mockSendReaction.mockImplementationOnce(() => {
      starts.push('reaction');
      return reactionResult.promise;
    });

    const text = send({ chatGuid: 'chat-a', text: 'first' });
    const contact = sendContactCard({
      chatGuid: rcsChatGuid('contact-chat'),
      contact: { firstName: 'Alice' },
    });
    const images = sendImages({
      chatGuid: rcsChatGuid('image-chat'),
      images: [
        { uri: 'file:///one.jpg', name: 'one.jpg', mimeType: 'image/jpeg', size: 1 },
        { uri: 'file:///two.jpg', name: 'two.jpg', mimeType: 'image/jpeg', size: 2 },
      ],
    });
    const reaction = react({
      chatGuid: rcsChatGuid('reaction-chat'),
      targetGuid: rcsMessageGuid('target-a'),
      reaction: 'love',
    });

    // Up to three chats send at once (LOGICAL_SEND_MAX_ACTIVE_CHATS): the text, the contact card and
    // the two-image job start together, the job's images side by side. The reaction, in a fourth
    // chat, waits for a free slot.
    await waitUntil(() => starts.length === 4);
    expect([...starts].sort()).toEqual(['contact', 'image-1', 'image-2', 'text']);
    expect(starts.indexOf('image-1')).toBeLessThan(starts.indexOf('image-2'));

    // One image finishing does not end its job's turn while the other image is still sending.
    firstImageResult.resolve({ tempGuid: 'temp-image-1' });
    await Promise.resolve();
    expect(starts).toHaveLength(4);

    // A finished chat frees its slot for the waiting fourth chat.
    textResult.resolve({ tempGuid: 'temp-text' });
    await waitUntil(() => starts.length === 5);
    expect(starts[4]).toBe('reaction');

    contactResult.resolve({ tempGuid: 'temp-contact' });
    secondImageResult.resolve({ tempGuid: 'temp-image-2' });
    reactionResult.resolve({ tempGuid: 'temp-reaction' });

    await expect(Promise.all([text, contact, images, reaction])).resolves.toEqual([
      { tempGuid: 'temp-text' },
      { tempGuid: 'temp-contact' },
      [{ tempGuid: 'temp-image-1' }, { tempGuid: 'temp-image-2' }],
      { tempGuid: 'temp-reaction' },
    ]);
  });

  it('sends several iMessage files of one pick as one message when they can go together', async () => {
    mockSendImage.mockClear();
    // The real sender writes one message for all of them and reports it once queued.
    mockSendImage.mockImplementation(async (...call: unknown[]) => {
      const onQueued = call[8] as (tempGuid: string) => void;
      onQueued('temp-together');
      return { tempGuid: 'temp-together' };
    });
    const admissions: unknown[] = [];
    const sent = await sendImages(
      {
        chatGuid: 'any;+;chat-group',
        service: 'iMessage',
        images: ['a.jpg', 'b.heic', 'c.mov'].map((name) => ({
          uri: `file:///${name}`,
          name,
          mimeType: 'image/jpeg',
          size: 1,
        })),
      },
      undefined,
      undefined,
      (admission) => admissions.push(admission),
    );

    expect(sent).toEqual([{ tempGuid: 'temp-together' }]);
    expect(mockSendImage).toHaveBeenCalledTimes(1);
    const args = mockSendImage.mock.calls[0]![2] as {
      image: { name: string };
      additionalImages?: { name: string }[];
    };
    expect(args.image.name).toBe('a.jpg');
    expect(args.additionalImages?.map((image) => image.name)).toEqual(['b.heic', 'c.mov']);
    expect(admissions).toEqual(
      ['a.jpg', 'b.heic', 'c.mov'].map((name) => ({
        uri: `file:///${name}`,
        queued: true,
        tempGuid: 'temp-together',
      })),
    );
  });

  it('never sends RCS files or a pick that mixes shared and picked files as one message', async () => {
    const cases: { chatGuid: string; service?: 'iMessage'; origins: ('share' | undefined)[] }[] = [
      { chatGuid: rcsChatGuid('rcs-pick'), origins: [undefined, undefined] },
      { chatGuid: 'any;+;chat-group', service: 'iMessage', origins: ['share', undefined] },
    ];
    for (const { chatGuid, service, origins } of cases) {
      mockSendImage.mockClear();
      mockSendImage.mockImplementation(async (...call: unknown[]) => ({
        tempGuid: `temp-${(call[2] as { image: { name: string } }).image.name}`,
      }));
      const sent = await sendImages({
        chatGuid,
        ...(service ? { service } : {}),
        ...(origins.includes('share')
          ? { shareIntake: { batchId: 'batch-1', manifestSha256: 'a'.repeat(64) } as never }
          : {}),
        images: origins.map((origin, index) => ({
          uri: `file:///${index}.jpg`,
          name: `${index}.jpg`,
          mimeType: 'image/jpeg',
          size: 1,
          ...(origin ? { origin, shareItemIndex: index } : {}),
        })),
      });
      expect(sent).toEqual([{ tempGuid: 'temp-0.jpg' }, { tempGuid: 'temp-1.jpg' }]);
      expect(mockSendImage).toHaveBeenCalledTimes(2);
      for (const call of mockSendImage.mock.calls) {
        expect(call[2]).not.toHaveProperty('additionalImages');
      }
    }
  });

  it('a one-message attempt that fails for another reason reports every file and stops', async () => {
    mockSendImage.mockClear();
    mockSendImage.mockRejectedValueOnce(new Error('server info unavailable'));
    const admissions: unknown[] = [];
    await expect(
      sendImages(
        {
          chatGuid: 'any;+;chat-group',
          service: 'iMessage',
          images: ['a.jpg', 'b.jpg'].map((name) => ({
            uri: `file:///${name}`,
            name,
            mimeType: 'image/jpeg',
            size: 1,
          })),
        },
        undefined,
        undefined,
        (admission) => admissions.push(admission),
      ),
    ).rejects.toThrow('server info unavailable');
    expect(mockSendImage).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual([
      { uri: 'file:///a.jpg', queued: false },
      { uri: 'file:///b.jpg', queued: false },
    ]);
  });

  it('when a pick cannot go as one message, its iMessage files upload one at a time, in pick order', async () => {
    const uploads: Array<{ name: string; finish: Deferred<{ guid: string }> }> = [];
    const mockUploader = jest.requireMock('@/services/send/attachmentUpload')
      .expoAttachmentUploader as jest.Mock;
    mockUploader.mockImplementation(({ name }: { name: string }) => {
      const finish = deferred<{ guid: string }>();
      uploads.push({ name, finish });
      return finish.promise;
    });
    // These files can't go together (say, over 200 MiB in all), so the combined attempt declines
    // before writing anything; then each queued file runs its upload through the uploader.
    mockSendImage.mockImplementation(
      async (
        _db: unknown,
        http: unknown,
        args: { image: { name: string }; additionalImages?: unknown[] },
        upload: Function,
      ) => {
        if (args.additionalImages) throw new SeveralFilesUnavailableError();
        await upload({
          http,
          service: 'iMessage',
          name: args.image.name,
          tempGuid: args.image.name,
        });
        return { tempGuid: `temp-${args.image.name}` };
      },
    );

    const admissions: unknown[] = [];
    const images = sendImages(
      {
        chatGuid: 'any;+;chat-group',
        service: 'iMessage',
        images: ['a.mov', 'b.mov', 'c.mov'].map((name) => ({
          uri: `file:///${name}`,
          name,
          mimeType: 'video/quicktime',
          size: 1,
        })),
      },
      undefined,
      undefined,
      (admission) => admissions.push(admission),
    );
    // Observed from the start, so a broken send fails this test instead of escaping it.
    images.catch(() => undefined);

    await waitUntil(() => uploads.length === 1);
    // The declined one-message attempt reports nothing: no file reads as "not queued".
    expect(admissions).toEqual([]);
    expect(uploads.map((u) => u.name)).toEqual(['a.mov']);
    uploads[0]!.finish.resolve({ guid: 'g-a' });
    await waitUntil(() => uploads.length === 2);
    expect(uploads.map((u) => u.name)).toEqual(['a.mov', 'b.mov']);
    uploads[1]!.finish.resolve({ guid: 'g-b' });
    await waitUntil(() => uploads.length === 3);
    uploads[2]!.finish.resolve({ guid: 'g-c' });

    await expect(images).resolves.toEqual([
      { tempGuid: 'temp-a.mov' },
      { tempGuid: 'temp-b.mov' },
      { tempGuid: 'temp-c.mov' },
    ]);
    mockUploader.mockReset();
  });

  it('keeps the waiting files of one pick registered, and Cancel Sending ends a wait before it uploads', async () => {
    const uploads: { name: string; finish: Deferred<{ guid: string }> }[] = [];
    const mockUploader = jest.requireMock('@/services/send/attachmentUpload')
      .expoAttachmentUploader as jest.Mock;
    mockUploader.mockImplementation(({ name }: { name: string }) => {
      const finish = deferred<{ guid: string }>();
      uploads.push({ name, finish });
      return finish.promise;
    });
    const outcomes: Record<string, string> = {};
    // These files can't go together as one message (say, over 200 MiB in all), so the combined
    // attempt declines before writing anything and each file waits its turn in the lane.
    mockSendImage.mockImplementation(
      async (
        _db: unknown,
        http: unknown,
        args: { image: { name: string }; additionalImages?: unknown[] },
        upload: Function,
      ) => {
        if (args.additionalImages) throw new SeveralFilesUnavailableError();
        try {
          await upload({
            http,
            service: 'iMessage',
            name: args.image.name,
            tempGuid: args.image.name,
          });
          outcomes[args.image.name] = 'sent';
        } catch (error) {
          outcomes[args.image.name] =
            error instanceof UploadGateCancelledError ? 'cancelled' : 'failed';
        }
        return { tempGuid: `temp-${args.image.name}` };
      },
    );

    const images = sendImages({
      chatGuid: 'any;+;chat-group',
      service: 'iMessage',
      images: ['a.mov', 'b.mov', 'c.mov'].map((name) => ({
        uri: `file:///${name}`,
        name,
        mimeType: 'video/quicktime',
        size: 1,
      })),
    });

    await waitUntil(() => uploads.length === 1);
    // b and c are still waiting for their turn, yet look in-flight to the outgoing recovery, so a
    // slow first upload can no longer get them retired as "may have been delivered".
    expect(uploadRegistry.has('b.mov')).toBe(true);
    expect(uploadRegistry.has('c.mov')).toBe(true);

    // Cancel Sending on c while it waits: its upload never starts.
    expect(uploadRegistry.cancel('c.mov')).toBe(true);
    uploads[0]!.finish.resolve({ guid: 'g-a' });
    await waitUntil(() => uploads.length === 2);
    uploads[1]!.finish.resolve({ guid: 'g-b' });
    await images;

    expect(uploads.map((u) => u.name)).toEqual(['a.mov', 'b.mov']);
    expect(outcomes).toEqual({ 'a.mov': 'sent', 'b.mov': 'sent', 'c.mov': 'cancelled' });
    expect(['a.mov', 'b.mov', 'c.mov'].some((key) => uploadRegistry.has(key))).toBe(false);
    mockUploader.mockReset();
  });

  it('refuses more than ten iMessage files in one pick before any send', async () => {
    mockSendImage.mockClear();
    const images = Array.from({ length: 11 }, (_, i) => ({
      uri: `file:///${i}.mov`,
      name: `${i}.mov`,
      mimeType: 'video/quicktime',
      size: 1,
    }));
    await expect(
      sendImages({ chatGuid: 'any;+;chat-group', service: 'iMessage', images }),
    ).rejects.toThrow('Send one to 10 iMessage attachments at a time.');
    expect(mockSendImage).not.toHaveBeenCalled();
  });

  it('fails closed before the send queue when narrow edit and unsend flags are absent', async () => {
    const sendResult = deferred<{ tempGuid: string }>();
    mockSendText.mockReturnValueOnce(sendResult.promise);

    const pendingSend = send({ chatGuid: 'chat-a', text: 'slow send' });
    await waitUntil(() => mockSendText.mock.calls.length === 1);
    const edit = editText({
      messageGuid: 'message-a',
      newText: 'edited',
      chatGuid: 'chat-a',
      partIndex: 0,
    });
    const retract = unsend({ messageGuid: 'message-b', chatGuid: 'chat-a', partIndex: 0 });

    await expect(edit).resolves.toBeNull();
    await expect(retract).resolves.toBeNull();
    expect(mockSendEdit).not.toHaveBeenCalled();
    expect(mockSendUnsend).not.toHaveBeenCalled();

    sendResult.resolve({ tempGuid: 'temp-slow' });
    await expect(pendingSend).resolves.toEqual({ tempGuid: 'temp-slow' });
  });

  it('delegates enabled narrow edit and unsend once while a revoked lease does no work', async () => {
    mockCaptureCapability.mockReturnValue({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: {
        ...RCS_SERVER_INFO,
        capabilities: { imessage: { helper: true, files: false, extended: false } },
      },
      isCurrent: () => true,
      publish: () => true,
    });

    await expect(
      editText({
        messageGuid: 'message-edit',
        newText: 'edited',
        chatGuid: 'iMessage;-;+15551234567',
        partIndex: 0,
      }),
    ).resolves.toEqual({ status: 'accepted' });
    await expect(
      unsend({
        messageGuid: 'message-unsend',
        chatGuid: 'iMessage;-;+15551234567',
        partIndex: 0,
      }),
    ).resolves.toEqual({ status: 'accepted' });
    expect(mockSendEdit).toHaveBeenCalledTimes(1);
    expect(mockSendUnsend).toHaveBeenCalledTimes(1);

    const revokedLease = captureRealtimeDeliveryLease();
    await pauseRealtimeDeliveries();
    resumeRealtimeDeliveries();
    (getDatabase as jest.Mock).mockClear();
    mockCaptureCapability.mockClear();
    mockSendEdit.mockClear();
    mockSendUnsend.mockClear();

    await expect(
      editText(
        {
          messageGuid: 'message-edit',
          newText: 'edited again',
          chatGuid: 'iMessage;-;+15551234567',
          partIndex: 0,
        },
        revokedLease,
      ),
    ).resolves.toBeNull();
    await expect(
      unsend(
        {
          messageGuid: 'message-unsend',
          chatGuid: 'iMessage;-;+15551234567',
          partIndex: 0,
        },
        revokedLease,
      ),
    ).resolves.toBeNull();
    expect(mockCaptureCapability).not.toHaveBeenCalled();
    expect(getDatabase).not.toHaveBeenCalled();
    expect(mockSendEdit).not.toHaveBeenCalled();
    expect(mockSendUnsend).not.toHaveBeenCalled();
  });

  it.each([
    [
      'one-to-one switches only',
      { capabilities: { imessage: { helper: true, files: false, extended: false } } },
      false,
      true,
    ],
    [
      'group switches only',
      { capabilities: { imessage: { helper: false, files: false, extended: true } } },
      true,
      false,
    ],
  ])(
    'FP-006: with %s, a group edit/unsend is sent %s and a one-to-one one %s',
    async (_label, flags, groupSent, directSent) => {
      mockCaptureCapability.mockReturnValue({
        kind: 'session',
        origin: 'https://capability.test',
        revision: 1,
        serverInfo: { ...RCS_SERVER_INFO, ...flags },
        isCurrent: () => true,
        publish: () => true,
      });
      const group = 'any;+;chat-group';
      const direct = 'iMessage;-;+15551234567';
      for (const [chatGuid, sent] of [
        [group, groupSent],
        [direct, directSent],
      ] as const) {
        mockSendEdit.mockClear();
        mockSendUnsend.mockClear();
        await expect(
          editText({ messageGuid: 'm-edit', newText: 'edited', chatGuid, partIndex: 0 }),
        ).resolves.toEqual(sent ? { status: 'accepted' } : null);
        await expect(unsend({ messageGuid: 'm-unsend', chatGuid, partIndex: 0 })).resolves.toEqual(
          sent ? { status: 'accepted' } : null,
        );
        expect(mockSendEdit).toHaveBeenCalledTimes(sent ? 1 : 0);
        expect(mockSendUnsend).toHaveBeenCalledTimes(sent ? 1 : 0);
        if (sent) {
          const restoredGroup = chatGuid === group;
          expect(mockSendEdit.mock.calls[0]?.[2]).toMatchObject({ chatGuid, restoredGroup });
          expect(mockSendUnsend.mock.calls[0]?.[2]).toMatchObject({ chatGuid, restoredGroup });
        }
      }
    },
  );

  it.each([
    [
      'the one-to-one switch only',
      { capabilities: { imessage: { helper: true, files: false, extended: false } } },
      false,
      true,
    ],
    [
      'the group switch only',
      { capabilities: { imessage: { helper: false, files: false, extended: true } } },
      true,
      false,
    ],
  ])(
    'FP-006: with %s, a group effect is sent %s and a one-to-one effect %s',
    async (_label, flags, groupSent, directSent) => {
      const { sendIMessageEffect } = jest.requireMock('@/services/send/sendEffectService') as {
        sendIMessageEffect: jest.Mock;
      };
      sendIMessageEffect.mockResolvedValue({ status: 'accepted', tempGuid: 'temp-effect' });
      mockCaptureCapability.mockReturnValue({
        kind: 'session',
        origin: 'https://capability.test',
        revision: 1,
        serverInfo: { ...RCS_SERVER_INFO, ...flags },
        isCurrent: () => true,
        publish: () => true,
      });
      const slam = 'com.apple.MobileSMS.expressivesend.impact';
      for (const [chatGuid, sent] of [
        ['any;+;chat-group', groupSent],
        ['iMessage;-;+15551234567', directSent],
      ] as const) {
        sendIMessageEffect.mockClear();
        await expect(sendEffect({ chatGuid, text: 'boom', effectId: slam })).resolves.toEqual(
          sent ? { status: 'accepted', tempGuid: 'temp-effect' } : null,
        );
        expect(sendIMessageEffect).toHaveBeenCalledTimes(sent ? 1 : 0);
      }
    },
  );

  it.each([
    [
      'the subject switch on',
      { capabilities: { imessage: { helper: false, files: false, extended: true } } },
      true,
    ],
    [
      'the subject switch off',
      { capabilities: { imessage: { helper: true, files: false, extended: false } } },
      false,
    ],
  ])('FP-006: with %s, a subject send is delegated=%s', async (_label, flags, sent) => {
    const { sendIMessageSubject } = jest.requireMock('@/services/send/sendSubjectService') as {
      sendIMessageSubject: jest.Mock;
    };
    sendIMessageSubject.mockResolvedValue({ status: 'accepted', tempGuid: 'temp-subject' });
    mockCaptureCapability.mockReturnValue({
      kind: 'session',
      origin: 'https://capability.test',
      revision: 1,
      serverInfo: { ...RCS_SERVER_INFO, ...flags },
      isCurrent: () => true,
      publish: () => true,
    });
    for (const chatGuid of ['any;+;chat-group', 'iMessage;-;+15551234567']) {
      sendIMessageSubject.mockClear();
      await expect(sendSubject({ chatGuid, text: 'hi', subject: 'Plans' })).resolves.toEqual(
        sent ? { status: 'accepted', tempGuid: 'temp-subject' } : null,
      );
      expect(sendIMessageSubject).toHaveBeenCalledTimes(sent ? 1 : 0);
    }
    // RCS never takes a subject, whatever the switch says.
    sendIMessageSubject.mockClear();
    await expect(
      sendSubject({ chatGuid: rcsChatGuid('subject'), text: 'hi', subject: 'Plans' }),
    ).resolves.toBeNull();
    expect(sendIMessageSubject).not.toHaveBeenCalled();
  });

  it('snapshots mutable send payloads before they wait behind an earlier job', async () => {
    const blockerResult = deferred<{ tempGuid: string }>();
    mockSendText.mockImplementationOnce(() => blockerResult.promise);
    const blocker = send({ chatGuid: 'blocker-chat', text: 'blocker' });
    await waitUntil(() => mockSendText.mock.calls.length === 1);

    const textArgs = {
      chatGuid: 'text-chat',
      text: 'original text',
    };
    const singleImageArgs = {
      chatGuid: rcsChatGuid('single-image-chat'),
      image: {
        uri: 'file:///single.jpg',
        name: 'single.jpg',
        mimeType: 'image/jpeg',
        size: 10,
      },
    };
    const imageBatchArgs = {
      chatGuid: rcsChatGuid('batch-chat'),
      images: [{ uri: 'file:///batch.jpg', name: 'batch.jpg', mimeType: 'image/jpeg', size: 20 }],
    };
    const contactArgs = {
      chatGuid: rcsChatGuid('contact-chat'),
      contact: {
        firstName: 'Alice',
        phones: [{ number: '+15550000001', label: 'cell' }],
        emails: [{ address: 'alice@example.com', label: 'home' }],
      },
    };
    const reactionArgs = {
      chatGuid: rcsChatGuid('reaction-chat'),
      targetGuid: rcsMessageGuid('reaction-target'),
      reaction: 'love',
      selectedMessageText: 'original target',
    };

    const queued = [
      send(textArgs),
      sendImage(singleImageArgs),
      sendImages(imageBatchArgs),
      sendContactCard(contactArgs),
      react(reactionArgs),
    ];

    textArgs.chatGuid = 'mutated-text-chat';
    textArgs.text = 'mutated text';
    singleImageArgs.chatGuid = 'mutated-single-chat';
    singleImageArgs.image.uri = 'file:///mutated-single.jpg';
    imageBatchArgs.chatGuid = 'mutated-batch-chat';
    imageBatchArgs.images[0]!.uri = 'file:///mutated-batch.jpg';
    imageBatchArgs.images.push({
      uri: 'file:///extra.jpg',
      name: 'extra.jpg',
      mimeType: 'image/jpeg',
      size: 30,
    });
    contactArgs.chatGuid = 'mutated-contact-chat';
    contactArgs.contact.firstName = 'Mallory';
    contactArgs.contact.phones[0]!.number = '+15559999999';
    contactArgs.contact.emails[0]!.address = 'mallory@example.com';
    reactionArgs.chatGuid = 'mutated-reaction-chat';
    reactionArgs.targetGuid = 'mutated-reaction-target';
    reactionArgs.reaction = 'dislike';
    reactionArgs.selectedMessageText = 'mutated target';
    blockerResult.resolve({ tempGuid: 'temp-blocker' });
    await expect(Promise.all([blocker, ...queued])).resolves.toHaveLength(6);

    expect(mockSendText.mock.calls[1]?.[2]).toEqual({
      chatGuid: 'text-chat',
      text: 'original text',
      mentions: undefined,
    });
    expect(mockSendImage.mock.calls[0]?.[2]).toEqual({
      chatGuid: rcsChatGuid('single-image-chat'),
      image: {
        uri: 'file:///single.jpg',
        name: 'single.jpg',
        mimeType: 'image/jpeg',
        size: 10,
      },
    });
    expect(mockSendImage.mock.calls[1]?.[2]).toEqual({
      chatGuid: rcsChatGuid('batch-chat'),
      image: {
        uri: 'file:///batch.jpg',
        name: 'batch.jpg',
        mimeType: 'image/jpeg',
        size: 20,
      },
    });
    expect(mockSendContact.mock.calls[0]?.[2]).toEqual({
      chatGuid: rcsChatGuid('contact-chat'),
      contact: {
        firstName: 'Alice',
        phones: [{ number: '+15550000001', label: 'cell' }],
        emails: [{ address: 'alice@example.com', label: 'home' }],
      },
      selectedMessageGuid: undefined,
      partIndex: undefined,
    });
    expect(mockSendReaction.mock.calls[0]?.[2]).toEqual({
      chatGuid: rcsChatGuid('reaction-chat'),
      targetGuid: rcsMessageGuid('reaction-target'),
      reaction: 'love',
      selectedMessageText: 'original target',
    });
  });

  it('refuses a 33rd retained logical send visibly without invoking its transport', async () => {
    const firstResult = deferred<{ tempGuid: string }>();
    mockSendText.mockReturnValueOnce(firstResult.promise);
    const retained = Array.from({ length: 32 }, (_, index) =>
      send({ chatGuid: 'chat-a', text: `retained-${index}` }),
    );
    await waitUntil(() => mockSendText.mock.calls.length === 1);

    const reportIssue = jest.fn();
    await expect(
      send({ chatGuid: 'chat-a', text: 'over-capacity' }, undefined, reportIssue),
    ).resolves.toBeNull();
    expect(reportIssue).toHaveBeenCalledWith('queue-capacity');
    expect(mockSendText).toHaveBeenCalledTimes(1);

    firstResult.resolve({ tempGuid: 'temp-first' });
    await Promise.all(retained);
    expect(mockSendText).toHaveBeenCalledTimes(32);
  });

  it('suppresses unresolved-message copy when Disconnect invalidates the lease during the DB await', async () => {
    const { db } = await createTestDb();
    (getDatabase as jest.Mock).mockReturnValueOnce(db);
    const deletion = deferred<'unresolved-temp'>();
    mockDiscardOutgoingWithinTransaction.mockResolvedValueOnce(false);
    mockDeleteMessageLocalWithinTransaction.mockReturnValueOnce(deletion.promise);
    const screenLease = captureRealtimeDeliveryLease();

    const pending = discardMessage('temp-stale-account', 1_000, screenLease);
    await waitUntil(() => mockDeleteMessageLocalWithinTransaction.mock.calls.length === 1);

    let drained = false;
    const drain = pauseRealtimeDeliveries().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    deletion.resolve('unresolved-temp');
    await expect(pending).resolves.toBe('stale');
    await drain;
    resumeRealtimeDeliveries();
  });

  it('keeps tracking sibling image sends after one item rejects early', async () => {
    const slowImage = deferred<{ tempGuid: string }>();
    mockSendImage
      .mockRejectedValueOnce(new Error('first image failed'))
      .mockReturnValueOnce(slowImage.promise);

    const pending = sendImages({
      chatGuid: RCS_CHAT_A,
      images: [
        { uri: 'file:///one.jpg', name: 'one.jpg', mimeType: 'image/jpeg', size: 1 },
        { uri: 'file:///two.jpg', name: 'two.jpg', mimeType: 'image/jpeg', size: 2 },
      ],
    });
    await waitUntil(() => mockSendImage.mock.calls.length === 2);

    let drained = false;
    const drain = pauseRealtimeDeliveries().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    slowImage.resolve({ tempGuid: 'temp-two' });
    // Disconnect retired this operation, so its old failure is quiet after every sibling settles.
    await expect(pending).resolves.toBeNull();
    await drain;
    expect(drained).toBe(true);
  });

  it('does not hold the drain on an OS contact picker or send its late A result through B', async () => {
    const picked = deferred<{ firstName: string } | null>();
    mockPickContact.mockReturnValueOnce(picked.promise);
    const screenLease = captureRealtimeDeliveryLease();

    const pending = pickAndSendContact(RCS_CHAT_A, screenLease);
    await waitUntil(() => mockPickContact.mock.calls.length === 1);

    // No account mutation has begun, so Disconnect need not wait for a user-controlled OS sheet.
    await expect(pauseRealtimeDeliveries()).resolves.toBeUndefined();
    resumeRealtimeDeliveries();
    picked.resolve({ firstName: 'Alice A' });

    await expect(pending).resolves.toBeNull();
    expect(mockSendContact).not.toHaveBeenCalled();
  });
});

// Review item 1073: the foreground outgoing queue opens its Disconnect drain slot inside
// runOutgoingQueue, so the client it is handed must be bound to that same account lease.
describe('recoverOutgoing', () => {
  it('hands the queue drain the account-bound client for the lease it is admitted with', async () => {
    mockAccountHttpLeases.length = 0;
    mockRunOutgoingQueue.mockClear();

    await recoverOutgoing();

    expect(mockRunOutgoingQueue).toHaveBeenCalledTimes(1);
    const [, client, , , lease] = mockRunOutgoingQueue.mock.calls[0] ?? [];
    expect(client).toEqual({ account: 'A' });
    expect(mockAccountHttpLeases).toEqual([lease]);
  });
});

describe('picked files whose size the picker did not report', () => {
  // clearAllMocks keeps queued one-time values; a value one test left unused must not leak.
  beforeEach(() => {
    mockFileSize.mockReset();
    mockFileSize.mockResolvedValue(null);
  });

  const picked = (name: string, size: number, origin?: 'paste' | 'share') => ({
    uri: `file:///${name}`,
    name,
    mimeType: 'image/jpeg',
    size,
    ...(origin ? { origin } : {}),
  });
  const sentImage = (call: number) =>
    (mockSendImage.mock.calls[call]?.[2] as { image: { uri: string; size: number } }).image;

  it('measures the file before sending, so the server copy can be matched by size', async () => {
    mockFileSize.mockResolvedValueOnce(4321);
    await expect(
      sendImage({ chatGuid: rcsChatGuid('tray-chat'), image: picked('tray.jpg', 0) }),
    ).resolves.toEqual({ tempGuid: 'temp-image' });

    expect(mockFileSize).toHaveBeenCalledWith('file:///tray.jpg');
    expect(sentImage(0)).toMatchObject({ uri: 'file:///tray.jpg', size: 4321 });
  });

  it('keeps a reported size, and an unreadable file keeps size 0 as before', async () => {
    await sendImage({ chatGuid: rcsChatGuid('sized-chat'), image: picked('sized.jpg', 10) });
    expect(mockFileSize).not.toHaveBeenCalled();
    expect(sentImage(0).size).toBe(10);

    mockFileSize.mockResolvedValueOnce(null);
    await sendImage({ chatGuid: rcsChatGuid('unreadable-chat'), image: picked('gone.jpg', 0) });
    expect(sentImage(1).size).toBe(0);
  });

  it('measures captioned pictures and every unsized file of a multi-file send, in order', async () => {
    mockFileSize.mockImplementation(async (uri: string) => (uri.endsWith('a.jpg') ? 11 : 22));
    try {
      await sendTextAttachment({
        chatGuid: rcsChatGuid('caption-chat'),
        image: picked('a.jpg', 0),
        text: 'look',
        service: 'RCS',
      });
      await sendImages({
        chatGuid: rcsChatGuid('batch-chat'),
        images: [picked('a.jpg', 0), picked('b.jpg', 0), picked('c.jpg', 33)],
      });
    } finally {
      mockFileSize.mockResolvedValue(null);
    }

    expect(sentImage(0)).toMatchObject({ uri: 'file:///a.jpg', size: 11 });
    expect([1, 2, 3].map((call) => [sentImage(call).uri, sentImage(call).size])).toEqual([
      ['file:///a.jpg', 11],
      ['file:///b.jpg', 22],
      ['file:///c.jpg', 33],
    ]);
  });

  it('sends nothing when the account changes while the file is measured', async () => {
    let current = true;
    const lease = {
      generation: captureRealtimeDeliveryLease().generation,
      isCurrent: () => current,
    };
    mockFileSize.mockImplementationOnce(async () => {
      current = false;
      return 4321;
    });

    await expect(
      sendImage({ chatGuid: rcsChatGuid('switch-chat'), image: picked('switch.jpg', 0) }, lease),
    ).resolves.toBeNull();
    expect(mockSendImage).not.toHaveBeenCalled();
  });

  it('never measures a pasted or shared file, which its own ownership step sizes', async () => {
    await sendImage({
      chatGuid: rcsChatGuid('paste-chat'),
      image: picked('pasted.jpg', 0, 'paste'),
    });
    await sendImages({
      chatGuid: rcsChatGuid('share-chat'),
      images: [picked('shared.jpg', 0, 'share')],
    });
    expect(mockFileSize).not.toHaveBeenCalled();
  });
});

describe('why sendImages did not queue a file', () => {
  const file = (name: string) => ({
    uri: `file:///${name}`,
    name,
    mimeType: 'image/jpeg',
    size: 10,
  });

  it('tells the screen apart a name that cannot be sent and a file too large for RCS', async () => {
    mockSendImage
      .mockRejectedValueOnce(new UnsendableAttachmentNameError())
      .mockRejectedValueOnce(new RcsAttachmentTooLargeError());
    const admissions: unknown[] = [];

    await expect(
      sendImages(
        { chatGuid: rcsChatGuid('limits-chat'), images: [file('quoted.jpg'), file('huge.jpg')] },
        undefined,
        undefined,
        (admission) => admissions.push(admission),
      ),
    ).rejects.toBeInstanceOf(UnsendableAttachmentNameError);

    expect(admissions).toEqual([
      { uri: 'file:///quoted.jpg', queued: false, reason: 'file-name' },
      { uri: 'file:///huge.jpg', queued: false, reason: 'too-large' },
    ]);
  });
});
