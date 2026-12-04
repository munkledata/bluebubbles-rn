import type Database from 'better-sqlite3';
import { ApiError } from '@core/api/errors';
import type { SendAck } from '@core/api/endpoints/messages';
import type { HttpClient } from '@core/api/http';
import { Chat, Message, ServerInfo } from '@core/models';
import { logger } from '@core/secure';
import {
  claimFailedOutgoingForRetry,
  markMessageDeleted,
  OUTGOING_MAX_ATTEMPTS,
  reconcileEchoByContent,
  reconcileOutgoingAttachmentByContent,
  upsertChats,
  upsertHandles,
  upsertMessages,
} from '@db/repositories';
import { DbCommitGuardRejectedError, withDbTransaction } from '@db/transaction';
import type { ReadDb } from '@db/types';
import { MAX_RCS_ATTACHMENT_UPLOAD_BYTES } from '@core/models/serverInfo';
import {
  RcsAttachmentTooLargeError,
  sendImageMessage,
  SeveralFilesUnavailableError,
  UnsendableAttachmentNameError,
  type AttachmentOwnershipPreparer,
  type AttachmentUploader,
  type PickedImage,
} from '@/services/send/sendAttachmentService';
import {
  claimShareIntakeFileWithinTransaction,
  type ShareIntakeManifestIdentity,
} from '@db/repositories/shareIntakeReceipts';
import {
  attachmentCacheCoordinator,
  type AttachmentCacheReservation,
} from '@/services/download/attachmentCacheCoordinator';
import {
  captureRealtimeDeliveryLease,
  pauseRealtimeDeliveries,
  resumeRealtimeDeliveries,
  runTrackedRealtimeWork,
} from '@/services/realtime/deliveryCoordinator';
import { fixedRcsCapabilitySource } from '@/services/send/rcsAttemptCapability';
import { ClientErrorCode } from '@utils';
import { createTestDb as createBaseTestDb } from '../support/testDb';
import { seedChat } from '../support/chatFixtures';

const RCS_PROVIDER_EPOCH = `gpe1_${'A'.repeat(43)}`;
const rcsChatGuid = (sourceId: string): string =>
  `RCS;-;g1.${RCS_PROVIDER_EPOCH}.${Buffer.from(sourceId).toString('base64url')}`;
const RCS_CHAT_GUID = rcsChatGuid('attachment-chat');
const RCS_THREAD_GUID = rcsChatGuid('thread-1');
const RCS_CAPABILITY_FIELDS = {
  rcs: true,
  supports_rcs_epoch_qualified_ids: true,
  rcs_provider_epoch: RCS_PROVIDER_EPOCH,
} as const;

let dummyHttp!: HttpClient;
dummyHttp = {
  get: async () => ({
    ...RCS_CAPABILITY_FIELDS,
    supports_rcs_text_with_attachment: true,
  }),
  pinTransport: () => dummyHttp,
  isTransportCurrent: () => true,
  assertTransportCurrent: () => undefined,
} as unknown as HttpClient;
const openedDatabases: Database.Database[] = [];

async function createTestDb() {
  const testDb = await createBaseTestDb();
  openedDatabases.push(testDb.raw);
  return testDb;
}

afterEach(() => {
  jest.restoreAllMocks();
  for (const raw of openedDatabases.splice(0)) {
    if (raw.open) raw.close();
  }
});

/**
 * Stub uploader: production streams the file via a native upload (`expo-file-system`), which isn't
 * available in Node, so tests inject a fake that returns/throws the server's ack and captures the
 * args the service passed it.
 */
function fakeUploader(impl: (args: Parameters<AttachmentUploader>[0]) => Promise<SendAck>): {
  upload: AttachmentUploader;
  captured?: Parameters<AttachmentUploader>[0];
} {
  const holder: { upload: AttachmentUploader; captured?: Parameters<AttachmentUploader>[0] } = {
    upload: async (args) => {
      holder.captured = args;
      return impl(args);
    },
  };
  return holder;
}

const IMG = {
  uri: 'file:///photo.jpg',
  name: 'photo.jpg',
  mimeType: 'image/jpeg',
  size: 1000,
  width: 800,
  height: 600,
};

async function seedProvenImessageChat(
  db: ReadDb,
  guid = 'any;-;+15551234567',
  service: 'iMessage' | 'SMS' = 'iMessage',
  style = 45,
) {
  const participant = { address: '+15551234567', service };
  const handles = await upsertHandles(db, [participant]);
  await upsertChats(db, [Chat.parse({ guid, style, participants: [participant] })], handles);
}

async function seedReplyTarget(db: ReadDb) {
  const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
  const chats = await upsertChats(
    db,
    [Chat.parse({ guid: RCS_CHAT_GUID, participants: [{ address: 'a@x.com' }] })],
    handles,
  );
  await upsertMessages(
    db,
    [
      Message.parse({
        guid: 'reply-target',
        text: 'reply target',
        dateCreated: 900,
        messagePartTopology: {
          complete: true,
          originalPartIndexes: [2],
          currentParts: [{ index: 2, kind: 'text' }],
          attachmentOwnership: [],
        },
      }),
    ],
    () => chats.get(RCS_CHAT_GUID)!,
    handles,
  );
}
const one = (raw: Database.Database, sql: string) =>
  raw.prepare(sql).get() as Record<string, unknown>;

/**
 * Simulate the socket `new-message` echo: the server re-broadcasts the just-sent message
 * by its REAL guid, carrying the real attachment guid (which the HTTP attachment ack does
 * NOT include — the Gator ack is `{ guid }`, the message guid only). DbEventSink routes
 * this through upsertMessages → upsertAttachments, which reconciles the optimistic temp
 * attachment in place (preserving local_path).
 */
async function echoMessageWithAttachment(
  db: ReadDb,
  raw: Database.Database,
  msgGuid: string,
  attGuid: string,
) {
  const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
  const chatId = (
    raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }
  ).id;
  await upsertMessages(
    db,
    [
      Message.parse({
        guid: msgGuid,
        isFromMe: true,
        dateCreated: 1000,
        hasAttachments: true,
        attachments: [{ guid: attGuid, mimeType: 'image/jpeg' }],
      }),
    ],
    () => chatId,
    handles,
  );
}

describe('sendImageMessage', () => {
  const voice = {
    uri: 'file:///cache/voice.m4a',
    name: 'voice.m4a',
    mimeType: 'audio/mp4',
    size: 2048,
  };
  const voiceCapability = (enabled: boolean) =>
    fixedRcsCapabilitySource(
      ServerInfo.parse({
        version: '2.0.15-bbd',
        capabilities: { imessage: { helper: false, files: enabled, extended: false } },
      }),
    );

  it('admits one bounded voice note only through the separate voice capability', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async (args) => {
      expect(args.service).toBe('iMessage');
      expect(args.voice).toBe(true);
      expect(args.text).toBeUndefined();
      expect(
        JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload)),
      ).toMatchObject({
        imessageAttachmentV1: true,
      });
      return { guid: 'voice-message-guid', viaPrivateApi: true };
    });

    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid, image: voice, service: 'iMessage', voice: true },
      up.upload,
      1_000,
      undefined,
      undefined,
      undefined,
      undefined,
      voiceCapability(true),
    );
    expect(one(raw, 'SELECT guid FROM messages').guid).toBe('voice-message-guid');
  });

  it('keeps voice out of the queue when only broad or image capability is present', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: voice, service: 'iMessage', voice: true },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        voiceCapability(false),
      ),
    ).rejects.toThrow('cannot send iMessage voice notes');
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it.each(['imessage_voice_mode_invalid', 'imessage_voice_type_unsupported'] as const)(
    'labels a definite voice rejection (%s) as not sent without replaying it',
    async (serverErrorType) => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => {
        throw ApiError.fromStatus(400, 'voice upload failed', undefined, serverErrorType);
      });

      const result = await sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: voice, service: 'iMessage', voice: true },
        up.upload,
        1_000,
        undefined,
        { failureNoticeMode: 'suppressed' },
        undefined,
        undefined,
        voiceCapability(true),
      );

      expect(up.captured?.voice).toBe(true);
      expect(
        one(
          raw,
          'SELECT send_state AS state, error AS code, error_message AS detail FROM messages',
        ),
      ).toMatchObject({
        state: 'error',
        code: 400,
        detail: 'The server rejected this upload before dispatch. This attempt was not sent.',
      });
      expect(one(raw, 'SELECT attempts FROM outgoing_queue').attempts).toBe(OUTGOING_MAX_ATTEMPTS);
      await expect(claimFailedOutgoingForRetry(db, result.tempGuid)).resolves.toMatchObject({
        claim: 'unsendable',
      });
    },
  );

  const imessageCapability = (pdf = false, captions = false) =>
    fixedRcsCapabilitySource(
      ServerInfo.parse({
        version: '2.0.15-bbd',
        private_api: true,
        capabilities: { imessage: { helper: false, files: true, extended: false } },
      }),
    );

  it.each([
    ['JPEG', IMG, false],
    [
      'PDF',
      {
        uri: 'file:///cache/report.pdf',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        size: 2048,
      },
      true,
    ],
  ] as const)(
    'sends one %s and its exact caption under one message identity',
    async (_kind, image, pdf) => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      const caption = '  Look at this 📄  ';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async (args) => {
        expect(args.text).toBe(caption);
        expect(args.service).toBe('iMessage');
        expect(one(raw, 'SELECT text FROM messages').text).toBe(caption);
        expect(
          JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload)),
        ).toMatchObject({
          text: caption,
          imessageAttachmentV1: true,
        });
        expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
        expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(1);
        return { guid: 'captioned-message-guid', viaPrivateApi: true };
      });

      await sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image, text: caption, service: 'iMessage' },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        imessageCapability(pdf, true),
      );

      expect(one(raw, 'SELECT guid FROM messages').guid).toBe('captioned-message-guid');
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    },
  );

  it('rejects a caption before queue admission when only the retired broad flag is advertised', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: IMG, text: 'keep this draft', service: 'iMessage' },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        fixedRcsCapabilitySource(
          ServerInfo.parse({
            version: '2.0.15-bbd',
            supports_imessage_text_with_attachment: true,
            capabilities: { imessage: { helper: false, files: true, extended: false } },
          }),
        ),
      ),
    ).rejects.toThrow('cannot send text with an iMessage attachment');
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it.each(['  ', '📄'.repeat(16_385)])(
    'rejects blank or oversized iMessage caption before queue admission',
    async (caption) => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        sendImageMessage(
          db,
          dummyHttp,
          { chatGuid, image: IMG, text: caption, service: 'iMessage' },
          up.upload,
          1_000,
          undefined,
          undefined,
          undefined,
          undefined,
          imessageCapability(false, true),
        ),
      ).rejects.toThrow('Attachment caption is blank or exceeds the 65,536-byte limit.');
      expect(up.captured).toBeUndefined();
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    },
  );

  it('sends one bounded PDF only when the server advertises the PDF helper', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const pdf = {
      uri: 'file:///cache/report.pdf',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 2048,
    };
    const up = fakeUploader(async () => ({ guid: 'delivered-pdf-guid', viaPrivateApi: true }));

    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid, image: pdf, service: 'iMessage' },
      up.upload,
      1_000,
      undefined,
      undefined,
      undefined,
      undefined,
      imessageCapability(true),
    );

    expect(up.captured).toMatchObject({
      service: 'iMessage',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      totalBytes: 2048,
    });
    expect(up.captured?.text).toBeUndefined();
    expect(one(raw, 'SELECT guid FROM messages').guid).toBe('delivered-pdf-guid');
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('rejects PDF before queue admission when only image uploads are advertised', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        {
          chatGuid,
          image: {
            uri: 'file:///cache/report.pdf',
            name: 'report.pdf',
            mimeType: 'application/pdf',
            size: 2048,
          },
          service: 'iMessage',
        },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        imessageCapability(),
      ),
    ).rejects.toThrow('This server cannot send PDF iMessage attachments.');
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('sends one marked image to a proven any;-; iMessage DM without broad helper authority', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async (args) => {
      expect(args.service).toBe('iMessage');
      expect(args.text).toBeUndefined();
      expect(args.clientAttemptGeneration).toBeUndefined();
      expect(
        JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload)),
      ).toMatchObject({
        imessageAttachmentV1: true,
      });
      return { guid: 'delivered-image-guid', viaPrivateApi: true };
    });

    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid, image: IMG, service: 'iMessage' },
      up.upload,
      1_000,
      undefined,
      { failureNoticeMode: 'suppressed' },
      undefined,
      undefined,
      imessageCapability(),
    );

    expect(up.captured?.chatGuid).toBe(chatGuid);
    expect(one(raw, 'SELECT guid FROM messages').guid).toBe('delivered-image-guid');
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it.each([
    ['SMS participant', 'SMS', 45],
    ['group style', 'iMessage', 43],
  ] as const)('refuses an %s before queue/upload work', async (_label, service, style) => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid, service, style);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: IMG, service: 'iMessage' },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        imessageCapability(),
      ),
    ).rejects.toThrow('proven existing one-to-one iMessage chat');
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('makes an uncertain image send terminal without deleting its local file or queue row', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async () => {
      throw new ApiError('no_connection', 'ack was lost');
    });

    const result = await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid, image: IMG, service: 'iMessage' },
      up.upload,
      1_000,
      undefined,
      { failureNoticeMode: 'suppressed' },
      undefined,
      undefined,
      imessageCapability(),
    );
    const queue = one(raw, 'SELECT attempts, payload FROM outgoing_queue') as {
      attempts: number;
      payload: string;
    };
    expect(queue.attempts).toBe(OUTGOING_MAX_ATTEMPTS);
    expect(JSON.parse(queue.payload)).toMatchObject({ imessageAttachmentV1: true });
    expect(
      one(raw, 'SELECT send_state AS state, error AS code, error_message AS detail FROM messages'),
    ).toMatchObject({
      state: 'error',
      code: ClientErrorCode.attachmentDeliveryUnconfirmed,
      detail: 'Delivery may have occurred. Check Messages before sending a new copy.',
    });
    expect(one(raw, 'SELECT local_path AS path FROM attachments').path).toBe(IMG.uri);
    await expect(claimFailedOutgoingForRetry(db, result.tempGuid)).resolves.toMatchObject({
      claim: 'unsendable',
    });
    expect(up.captured).toBeDefined();
  });

  it.each([
    [400, 'imessage_attachment_type_unsupported', false],
    [413, 'imessage_attachment_too_large', false],
    [400, 'imessage_attachment_caption_unavailable', true],
    [400, 'invalid_attachment_text', true],
    [400, 'attachment_text_too_large', true],
    [409, 'idempotency_key_reused', false],
  ] as const)(
    'labels a definite HTTP %i image rejection (%s) as not sent without replaying it',
    async (status, serverErrorType, withCaption) => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const up = fakeUploader(async () => {
        throw ApiError.fromStatus(
          status,
          'attachment upload failed',
          'private recipient data must not be logged',
          serverErrorType,
        );
      });

      const result = await sendImageMessage(
        db,
        dummyHttp,
        {
          chatGuid,
          image: IMG,
          ...(withCaption ? { text: 'valid caption' } : {}),
          service: 'iMessage',
        },
        up.upload,
        1_000,
        undefined,
        { failureNoticeMode: 'suppressed' },
        undefined,
        undefined,
        imessageCapability(false, withCaption),
      );

      expect(
        one(
          raw,
          'SELECT send_state AS state, error AS code, error_message AS detail FROM messages',
        ),
      ).toMatchObject({
        state: 'error',
        code: status,
        detail: 'The server rejected this upload before dispatch. This attempt was not sent.',
      });
      expect(one(raw, 'SELECT attempts FROM outgoing_queue').attempts).toBe(OUTGOING_MAX_ATTEMPTS);
      await expect(claimFailedOutgoingForRetry(db, result.tempGuid)).resolves.toMatchObject({
        claim: 'unsendable',
      });
      expect(warn).toHaveBeenCalledWith(
        `[send-attachment] one-shot attachment rejected before dispatch (code ${status}, HTTP ${status})`,
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private recipient data');
    },
  );

  it.each([
    [400, undefined],
    [409, undefined],
  ] as const)(
    'keeps an unproven HTTP %i image failure delivery-unconfirmed',
    async (status, serverErrorType) => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => {
        throw ApiError.fromStatus(status, 'attachment upload failed', undefined, serverErrorType);
      });

      const result = await sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: IMG, service: 'iMessage' },
        up.upload,
        1_000,
        undefined,
        { failureNoticeMode: 'suppressed' },
        undefined,
        undefined,
        imessageCapability(),
      );

      expect(one(raw, 'SELECT error AS code, error_message AS detail FROM messages')).toMatchObject(
        {
          code: ClientErrorCode.attachmentDeliveryUnconfirmed,
          detail: 'Delivery may have occurred. Check Messages before sending a new copy.',
        },
      );
      expect(one(raw, 'SELECT attempts FROM outgoing_queue').attempts).toBe(OUTGOING_MAX_ATTEMPTS);
      await expect(claimFailedOutgoingForRetry(db, result.tempGuid)).resolves.toMatchObject({
        claim: 'unsendable',
      });
    },
  );

  it('rejects an image with unknown zero bytes before creating an optimistic row', async () => {
    const { db, raw } = await createTestDb();
    const chatGuid = 'any;-;+15551234567';
    await seedProvenImessageChat(db, chatGuid);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image: { ...IMG, size: 0 }, service: 'iMessage' },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        imessageCapability(),
      ),
    ).rejects.toThrow('Choose one JPEG, PNG, or PDF file no larger than 10 MiB.');
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it.each([
    ['an iMessage DM', 'any;-;+15551234567', 'iMessage'],
    ['an RCS chat', RCS_CHAT_GUID, undefined],
  ] as const)(
    'refuses a file name the uploader cannot carry before any bubble or queue row (%s)',
    async (_label, chatGuid, service) => {
      // The document picker keeps a provider's display name, quotes included. The uploader used to
      // reject it only after admission: iMessage then said "may have been sent", RCS retried 5x.
      const { db, raw } = await createTestDb();
      if (service === 'iMessage') await seedProvenImessageChat(db, chatGuid);
      else await seedChat(db, chatGuid);
      const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        sendImageMessage(
          db,
          dummyHttp,
          {
            chatGuid,
            image: { ...IMG, name: 'Q3 "final".jpg' },
            ...(service ? { service } : {}),
          },
          up.upload,
          1_000,
          undefined,
          undefined,
          undefined,
          undefined,
          service === 'iMessage' ? imessageCapability() : undefined,
        ),
      ).rejects.toBeInstanceOf(UnsendableAttachmentNameError);

      expect(protect).not.toHaveBeenCalled();
      expect(up.captured).toBeUndefined();
      expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    },
  );

  it('refuses an RCS file over the RCS limit before any bubble, cache, queue row, or upload', async () => {
    // The server stops an RCS upload over 100 MiB only after receiving it, then answers 413.
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: false }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_CHAT_GUID, image: { ...IMG, size: MAX_RCS_ATTACHMENT_UPLOAD_BYTES + 1 } },
        up.upload,
        1_000,
      ),
    ).rejects.toBeInstanceOf(RcsAttachmentTooLargeError);

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('still sends an RCS file of exactly the RCS limit', async () => {
    const { db } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async (args) => ({ guid: args.tempGuid, viaPrivateApi: false }));

    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid: RCS_CHAT_GUID, image: { ...IMG, size: MAX_RCS_ATTACHMENT_UPLOAD_BYTES } },
      up.upload,
      1_000,
    );

    expect(up.captured).toBeDefined();
  });

  it('rejects an iMessage attachment before DB, cache, or upload when capability is false', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, 'iMessage;-;retired');
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: 'iMessage;-;retired', image: IMG },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        fixedRcsCapabilitySource(ServerInfo.parse({ version: '2.0.0', private_api: false })),
      ),
    ).rejects.toThrow('iMessage attachments require the narrow attachment-only capability');

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('rejects an RCS attachment before DB, cache, or upload when RCS is unavailable', async () => {
    const { db, raw } = await createTestDb();
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_THREAD_GUID, image: IMG },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        fixedRcsCapabilitySource(
          ServerInfo.parse({ version: '2.0.0', private_api: true, rcs: false }),
        ),
      ),
    ).rejects.toThrow('unavailable or previous Google pairing');

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('rejects an attachment-only RCS reply before DB, cache, or upload work', async () => {
    const { db, raw } = await createTestDb();
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        {
          chatGuid: RCS_THREAD_GUID,
          image: IMG,
          // A stale caller cannot bypass the guard with the wrong service label.
          service: 'iMessage',
          selectedMessageGuid: 'rcs-target',
          partIndex: 0,
        },
        up.upload,
      ),
    ).rejects.toThrow('This server cannot send an RCS media reply.');

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('does not let old server flags restore retired iMessage attachment sending', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, 'iMessage;-;retired-flags');
    const onQueued = jest.fn();
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        {
          chatGuid: 'iMessage;-;retired-flags',
          image: IMG,
          text: 'caption',
          service: 'iMessage',
        },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        onQueued,
        fixedRcsCapabilitySource(
          ServerInfo.parse({
            version: '1.0.0',
            private_api: true,
            supports_imessage_text_with_attachment: true,
          }),
        ),
      ),
    ).rejects.toThrow('This server cannot send iMessage attachments.');

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect(onQueued).not.toHaveBeenCalled();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('fails closed before DB, cache, or upload work when the server omits combined-send support', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect');
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_CHAT_GUID, image: IMG, text: 'keep me', service: 'RCS' },
        up.upload,
        1_000,
        undefined,
        undefined,
        undefined,
        undefined,
        fixedRcsCapabilitySource(
          ServerInfo.parse({
            version: '1.0.0',
            private_api: true,
            ...RCS_CAPABILITY_FIELDS,
            supports_rcs_text_with_attachment: false,
          }),
        ),
      ),
    ).rejects.toThrow('cannot send text with an attachment');

    expect(protect).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(0);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('fails before DB/network work when cache retirement already owns the source path', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const protect = jest.spyOn(attachmentCacheCoordinator, 'protect').mockReturnValueOnce(null);
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload),
    ).rejects.toThrow('Attachment is no longer available for sending.');

    expect(protect).toHaveBeenCalledWith(IMG.uri);
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    protect.mockRestore();
  });

  it('keeps the source pinned through the durable outgoing commit, then releases before upload', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const release = jest.fn();
    const protect = jest
      .spyOn(attachmentCacheCoordinator, 'protect')
      .mockReturnValueOnce({ path: IMG.uri, release });
    const up = fakeUploader(async () => {
      expect(release).toHaveBeenCalledTimes(1);
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(1);
      return { guid: 'real-msg', viaPrivateApi: true };
    });

    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload);

    expect(protect.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]!);
    expect(release).toHaveBeenCalledTimes(1);
    protect.mockRestore();
  });

  it('refuses a pasted path unless ownership preparation returns its exact reservation', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const image = { ...IMG, origin: 'paste' as const };
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image }, up.upload),
    ).rejects.toThrow('ownership preparation is unavailable');

    const incompletePrepare: AttachmentOwnershipPreparer = async () => ({ image });
    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_CHAT_GUID, image },
        up.upload,
        1_000,
        undefined,
        undefined,
        incompletePrepare,
      ),
    ).rejects.toThrow('ownership is inconsistent');

    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
  });

  it('atomically promotes an adopted paste path with the attachment and retry row', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const durableUri = 'file:///documents/attachments/media-temp/generation-7/media-photo.jpg';
    raw
      .prepare(
        "INSERT INTO attachment_cache_entries(path, bytes, last_used_at, state, attempts, next_retry_at) VALUES (?, 1000, 1, 'reserved', 0, 0)",
      )
      .run(durableUri);
    const beginProtectionHandoff = jest.fn(() => true);
    const release = jest.fn(async () => undefined);
    const reservation: AttachmentCacheReservation = {
      path: durableUri,
      maxBytes: 1000,
      generation: 7,
      beginProtectionHandoff,
      rollbackProtectionHandoff: jest.fn(() => true),
      release,
    };
    const prepare: AttachmentOwnershipPreparer = jest.fn(async ({ image }) => ({
      image: { ...image, uri: durableUri },
      cacheReservation: reservation,
    }));
    const up = fakeUploader(async (upload) => {
      expect(upload.uri).toBe(durableUri);
      expect(one(raw, 'SELECT state FROM attachment_cache_entries')).toEqual({ state: 'active' });
      expect(one(raw, 'SELECT local_path AS localPath FROM attachments')).toEqual({
        localPath: durableUri,
      });
      expect(JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload))).toEqual({
        attachmentGuid: upload.attachmentGuid,
        localPath: durableUri,
      });
      expect(release).toHaveBeenCalledTimes(1);
      return { guid: 'real-adopted-paste', viaPrivateApi: true };
    });

    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid: RCS_CHAT_GUID, image: { ...IMG, origin: 'paste' } },
      up.upload,
      1000,
      undefined,
      undefined,
      prepare,
    );

    expect(beginProtectionHandoff).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rolls an adopted paste promotion back to reserved when the outgoing transaction fails', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const durableUri = 'file:///documents/attachments/media-temp/generation-7/media-photo.jpg';
    raw
      .prepare(
        "INSERT INTO attachment_cache_entries(path, bytes, last_used_at, state, attempts, next_retry_at) VALUES (?, 1000, 1, 'reserved', 0, 0)",
      )
      .run(durableUri);
    let conflictingAttachmentGuid: string | undefined;
    const rollbackProtectionHandoff = jest.fn(() => true);
    const release = jest.fn(async () => undefined);
    const reservation: AttachmentCacheReservation = {
      path: durableUri,
      maxBytes: 1000,
      generation: 7,
      beginProtectionHandoff: jest.fn(() => true),
      rollbackProtectionHandoff,
      release,
    };
    const prepare: AttachmentOwnershipPreparer = async ({ image, attachmentGuid }) => {
      conflictingAttachmentGuid = attachmentGuid;
      raw.prepare('INSERT INTO attachments(guid) VALUES (?)').run(attachmentGuid);
      return {
        image: { ...image, uri: durableUri },
        cacheReservation: reservation,
      };
    };
    const up = fakeUploader(async () => ({ guid: 'must-not-upload', viaPrivateApi: true }));

    await expect(
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_CHAT_GUID, image: { ...IMG, origin: 'paste' } },
        up.upload,
        1000,
        undefined,
        undefined,
        prepare,
      ),
    ).rejects.toMatchObject({
      name: 'SqliteError',
      code: 'SQLITE_CONSTRAINT_UNIQUE',
      message: 'UNIQUE constraint failed: attachments.guid',
    });

    expect(rollbackProtectionHandoff).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(up.captured).toBeUndefined();
    expect(one(raw, 'SELECT state FROM attachment_cache_entries')).toEqual({ state: 'reserved' });
    expect((one(raw, 'SELECT COUNT(*) AS count FROM messages') as { count: number }).count).toBe(0);
    expect(conflictingAttachmentGuid).toBeDefined();
    expect(one(raw, 'SELECT guid FROM attachments')).toEqual({ guid: conflictingAttachmentGuid });
  });

  it('rolls back a retired attachment insert before upload and lets a fresh lease send', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    raw.prepare('UPDATE chats SET latest_message_date = 321 WHERE guid = ?').run(RCS_CHAT_GUID);
    let drain: Promise<void> | undefined;
    let triggerRan = false;
    raw.function('pause_attachment_during_chat_update', () => {
      triggerRan = true;
      drain = pauseRealtimeDeliveries();
      return 0;
    });
    raw.exec(`CREATE TRIGGER pause_attachment_during_chat_update
      AFTER UPDATE OF latest_message_date ON chats
      WHEN NEW.guid = '${RCS_CHAT_GUID}' AND NEW.latest_message_date = 1000
      BEGIN SELECT pause_attachment_during_chat_update(); END`);

    const oldRelease = jest.fn();
    const freshRelease = jest.fn();
    const protect = jest
      .spyOn(attachmentCacheCoordinator, 'protect')
      .mockReturnValueOnce({ path: IMG.uri, release: oldRelease })
      .mockReturnValueOnce({ path: IMG.uri, release: freshRelease });
    let uploadCount = 0;
    let uploadRanInsideTransaction = true;
    let provisionalState: Record<string, unknown> | undefined;
    const up = fakeUploader(async () => {
      uploadCount += 1;
      uploadRanInsideTransaction = raw.inTransaction;
      expect(freshRelease).toHaveBeenCalledTimes(1);
      provisionalState = one(
        raw,
        `SELECT m.guid AS messageGuid, m.send_state AS sendState,
                m.has_attachments AS hasAttachments, m.date_created AS created,
                a.guid AS attachmentGuid, a.local_path AS localPath,
                a.mime_type AS mimeType, a.transfer_name AS transferName,
                a.total_bytes AS totalBytes, a.width, a.height,
                q.temp_guid AS queueGuid, q.kind, q.payload,
                c.latest_message_date AS chatDate
           FROM messages m
           JOIN attachments a ON a.message_id = m.id
           JOIN outgoing_queue q ON q.temp_guid = m.guid
           JOIN chats c ON c.id = m.chat_id`,
      );
      return { guid: 'real-image-after-retirement', viaPrivateApi: true };
    });

    resumeRealtimeDeliveries();
    const oldLease = captureRealtimeDeliveryLease();
    try {
      const oldSend = runTrackedRealtimeWork(oldLease, (lease) =>
        sendImageMessage(
          db,
          dummyHttp,
          { chatGuid: RCS_CHAT_GUID, image: IMG },
          up.upload,
          1_000,
          () => lease.isCurrent(),
        ),
      );

      await expect(oldSend).rejects.toBeInstanceOf(DbCommitGuardRejectedError);
      if (!drain) throw new Error('attachment insert did not retire the account lease');
      await drain;

      expect(triggerRan).toBe(true);
      expect(oldRelease).toHaveBeenCalledTimes(1);
      expect(uploadCount).toBe(0);
      expect(up.captured).toBeUndefined();
      expect(raw.inTransaction).toBe(false);
      expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
      expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(0);
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
      expect(
        (
          raw
            .prepare('SELECT latest_message_date d FROM chats WHERE guid = ?')
            .get(RCS_CHAT_GUID) as { d: number }
        ).d,
      ).toBe(321);

      raw.exec('DROP TRIGGER pause_attachment_during_chat_update');
      resumeRealtimeDeliveries();
      const freshLease = captureRealtimeDeliveryLease();
      let result: { tempGuid: string } | undefined;
      await expect(
        runTrackedRealtimeWork(freshLease, async (lease) => {
          result = await sendImageMessage(
            db,
            dummyHttp,
            { chatGuid: RCS_CHAT_GUID, image: IMG },
            up.upload,
            2_000,
            () => lease.isCurrent(),
          );
        }),
      ).resolves.toBe('delivered');

      expect(uploadCount).toBe(1);
      expect(uploadRanInsideTransaction).toBe(false);
      expect(freshRelease).toHaveBeenCalledTimes(1);
      expect(provisionalState).toMatchObject({
        messageGuid: result?.tempGuid,
        sendState: 'sending',
        hasAttachments: 1,
        created: 2_000,
        attachmentGuid: `${result?.tempGuid}-att`,
        localPath: IMG.uri,
        mimeType: IMG.mimeType,
        transferName: IMG.name,
        totalBytes: IMG.size,
        width: IMG.width,
        height: IMG.height,
        queueGuid: result?.tempGuid,
        kind: 'attachment',
        chatDate: 2_000,
      });
      expect(JSON.parse(String(provisionalState?.payload))).toEqual({
        attachmentGuid: `${result?.tempGuid}-att`,
        localPath: IMG.uri,
      });
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
      expect(
        one(
          raw,
          "SELECT send_state s, has_attachments h FROM messages WHERE guid='real-image-after-retirement'",
        ),
      ).toEqual({ s: 'sent', h: 1 });
      expect(one(raw, 'SELECT guid, local_path p FROM attachments')).toEqual({
        guid: `${result?.tempGuid}-att`,
        p: IMG.uri,
      });
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS pause_attachment_during_chat_update');
      if (drain) await drain;
      resumeRealtimeDeliveries();
      protect.mockRestore();
      raw.close();
    }
  });

  it('atomically rejects a path already owned by crash-surviving retirement', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    raw
      .prepare(
        "INSERT INTO attachment_cache_entries(path, bytes, last_used_at, state, attempts, next_retry_at) VALUES (?, 1000, 1, 'retiring', 0, 0)",
      )
      .run(IMG.uri);
    const release = jest.fn();
    const protect = jest
      .spyOn(attachmentCacheCoordinator, 'protect')
      .mockReturnValueOnce({ path: IMG.uri, release });
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload),
    ).rejects.toEqual(expect.objectContaining({ message: 'attachment cache path is not active' }));

    expect(release).toHaveBeenCalledTimes(1);
    expect(up.captured).toBeUndefined();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
    expect(one(raw, 'SELECT state FROM attachment_cache_entries').state).toBe('retiring');
    protect.mockRestore();
  });

  it('promotes the message on the ack; the attachment keeps its local guid+path until the echo', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    // Gator's attachment-send ack carries ONLY the message guid (no attachment guid).
    const up = fakeUploader(async () => ({ guid: 'real-msg', viaPrivateApi: true }));
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload);

    // The service hands the picked file's fields to the uploader (production streams them natively).
    expect(up.captured).toMatchObject({
      chatGuid: RCS_CHAT_GUID,
      name: 'photo.jpg',
      uri: 'file:///photo.jpg',
      mimeType: 'image/jpeg',
      totalBytes: 1000,
    });
    expect(up.captured?.tempGuid).toBeTruthy();
    // The uploader publishes byte progress under the ATTACHMENT guid, because that is what the
    // attachment components render under — keyed by the message temp guid instead, the ring would
    // have nothing to attach to. It must match the row actually written.
    expect(up.captured?.attachmentGuid).toBe(`${up.captured?.tempGuid}-att`);
    expect(up.captured?.attachmentGuid).toBe(
      (one(raw, 'SELECT guid FROM attachments') as { guid: string }).guid,
    );
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
    const msg = one(raw, 'SELECT guid, send_state s, has_attachments h FROM messages');
    expect(msg.guid).toBe('real-msg'); // promoted via the ack guid
    expect(msg.s).toBe('sent');
    expect(msg.h).toBe(1);
    // The attachment is NOT promoted by the ack — it keeps its optimistic temp guid + the
    // on-disk local path so it renders immediately.
    const att = one(raw, 'SELECT guid, local_path lp FROM attachments');
    expect(att.guid as string).toMatch(/-att$/);
    expect(att.lp).toBe('file:///photo.jpg');
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
  });

  it('reconciles the temp attachment to the real guid (preserving local_path) on the socket echo', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async () => ({ guid: 'real-msg', viaPrivateApi: true }));
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload);

    await echoMessageWithAttachment(db, raw, 'real-msg', 'real-att');

    // One attachment, now under the REAL guid, with the local path carried over → no
    // duplicate bubble, no re-download.
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(1);
    const att = one(raw, 'SELECT guid, local_path lp FROM attachments');
    expect(att.guid).toBe('real-att');
    expect(att.lp).toBe('file:///photo.jpg');
  });

  it('does not duplicate the attachment when the echo real guid already exists', async () => {
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async () => {
      // A prior echo already inserted the real attachment guid (message_id nullable).
      raw
        .prepare("INSERT INTO attachments (guid, mime_type) VALUES ('real-att2', 'image/jpeg')")
        .run();
      return { guid: 'real-msg2', viaPrivateApi: true };
    });
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload);

    await echoMessageWithAttachment(db, raw, 'real-msg2', 'real-att2');
    // The temp row is dropped (the real guid pre-existed) → exactly one 'real-att2'.
    expect(
      (one(raw, "SELECT COUNT(*) c FROM attachments WHERE guid='real-att2'") as { c: number }).c,
    ).toBe(1);
  });

  it('RCS: ack echoes back the tempGuid → keeps the optimistic image, then the fanout reconciles it', async () => {
    // An RCS (bridge) send acks with `guid === tempGuid` (a correlation token, NOT a real message
    // guid — the real `rcs-<id>` only arrives on the live `new-message` fanout). This must NOT
    // delete the optimistic row (which would lose the picture's on-disk local_path → reload button).
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async (args) => ({ guid: args.tempGuid, viaPrivateApi: false }));
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload, 1000);
    const tempGuid = up.captured!.tempGuid;

    // The image survives: one message, flipped to 'sent', still its temp guid, local_path intact.
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
    const sent = one(raw, 'SELECT guid, send_state s FROM messages');
    expect(sent.guid).toBe(tempGuid);
    expect(sent.s).toBe('sent');
    expect((one(raw, 'SELECT local_path lp FROM attachments') as { lp: string }).lp).toBe(
      'file:///photo.jpg',
    );
    // Queue row dropped (no spurious retry), exactly like the guid-absent AppleScript path.
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);

    // Live fanout (DbEventSink path): the real message + attachment arrive under real guids.
    // reconcileEchoByContent promotes the optimistic row in place; upsertMessages/Attachments then
    // reconcile the temp attachment → real guid, preserving local_path (no duplicate, no download).
    const chatId = (
      raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }
    ).id;
    const echo = Message.parse({
      guid: 'rcs-99',
      isFromMe: true,
      dateCreated: 1000,
      hasAttachments: true,
      attachments: [{ guid: 'rcs-media-1', mimeType: 'image/jpeg' }],
    });
    await withDbTransaction(db, (db, context) => reconcileEchoByContent(context, echo, chatId));
    const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
    await upsertMessages(db, [echo], () => chatId, handles);

    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
    expect((one(raw, 'SELECT guid FROM messages') as { guid: string }).guid).toBe('rcs-99');
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(1);
    const att = one(raw, 'SELECT guid, local_path lp FROM attachments');
    expect(att.guid).toBe('rcs-media-1');
    expect(att.lp).toBe('file:///photo.jpg');
  });

  it('RCS sync-first: the real rcs-<id> materialized by SYNC (not the live echo) still keeps the local image', async () => {
    // The disappearing-picture bug: RCS has no server rowid, so the real message is often first
    // written by a SYNC path (thread re-open / pull-to-refresh / reconnect), which does NOT call
    // reconcileEchoByContent. Without the sync-safe reconcile, upsertMessages inserts a SEPARATE
    // rcs-<id> row and upsertAttachments (keyed by message_id) can't find the temp -att → the server
    // attachment lands with local_path NULL (a second, image-less bubble). This reproduces the sync
    // ordering: reconcileOutgoingAttachmentByContent BEFORE upsertMessages (exactly the engine.ts wiring).
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async (args) => ({ guid: args.tempGuid, viaPrivateApi: false }));
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload, 1000);
    const tempGuid = up.captured!.tempGuid;

    const chatId = (
      raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }
    ).id;
    const echo = Message.parse({
      guid: 'rcs-99',
      isFromMe: true,
      dateCreated: 1000,
      hasAttachments: true,
      attachments: [{ guid: 'rcs-media-1', mimeType: 'image/jpeg' }],
    });
    await reconcileOutgoingAttachmentByContent(db, echo, chatId);
    const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
    await upsertMessages(db, [echo], () => chatId, handles);

    // Exactly one message — the temp row promoted IN PLACE, not duplicated — under the real guid,
    // and exactly one attachment, under the real guid, with the on-disk image preserved.
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
    expect((one(raw, 'SELECT guid FROM messages') as { guid: string }).guid).toBe('rcs-99');
    expect(tempGuid).not.toBe('rcs-99');
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(1);
    const att = one(raw, 'SELECT guid, local_path lp FROM attachments');
    expect(att.guid).toBe('rcs-media-1');
    expect(att.lp).toBe('file:///photo.jpg');
  });

  it('RCS sync-first also promotes an ERRORED optimistic picture (client saw 5xx but the upload landed)', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    // Same as the sync-first case, but the client-side send FAILED (e.g. Caddy 502 mid-response)
    // while the server actually delivered. The sync materialization must promote the errored temp
    // row in place — keeping the on-disk image and clearing the queue row (no duplicate upload).
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async () => {
      throw new ApiError('server_error', 'bad gateway', 502);
    });
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload, 1000);
    const tempGuid = up.captured!.tempGuid;
    expect(one(raw, 'SELECT send_state s FROM messages').s).toBe('error');

    const chatId = (
      raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }
    ).id;
    const echo = Message.parse({
      guid: 'rcs-77',
      isFromMe: true,
      dateCreated: 1000,
      hasAttachments: true,
      attachments: [{ guid: 'rcs-media-7', mimeType: 'image/jpeg' }],
    });
    await reconcileOutgoingAttachmentByContent(db, echo, chatId);
    const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
    await upsertMessages(db, [echo], () => chatId, handles);

    expect(tempGuid).not.toBe('rcs-77');
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(1);
    const msg = one(raw, 'SELECT guid, send_state s FROM messages');
    expect(msg.guid).toBe('rcs-77');
    expect(msg.s).toBe('sent');
    const att = one(raw, 'SELECT guid, local_path lp FROM attachments');
    expect(att.guid).toBe('rcs-media-7');
    expect(att.lp).toBe('file:///photo.jpg');
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `[send-attachment] failed for chat ${RCS_CHAT_GUID} (code 10002, HTTP 502): bad gateway`,
    );
    warn.mockRestore();
  });

  // Step 2 (owner phone session 2026-10-21): with attempt ownership on, every RCS send is a modern
  // row that only ever merged on the exact attempt ids. Google often does not echo the server's temp
  // id, so the server's copy arrived WITHOUT them and was stored as a second bubble.
  describe('RCS modern sends whose server copy carries no attempt ids', () => {
    let modernHttp!: HttpClient;
    modernHttp = {
      get: async () => ({
        ...RCS_CAPABILITY_FIELDS,
        supports_rcs_text_with_attachment: true,
        supports_rcs_send_attempt_ownership: true,
      }),
      pinTransport: () => modernHttp,
      isTransportCurrent: () => true,
      assertTransportCurrent: () => undefined,
    } as unknown as HttpClient;

    /** The server acknowledges a modern attempt: our own temp guid plus its attempt ids. */
    const modernUploader = () =>
      fakeUploader(
        async (args) =>
          ({
            guid: args.tempGuid,
            attemptGuid: `server-attempt-${args.tempGuid}`,
            clientAttemptGeneration: args.clientAttemptGeneration,
            viaPrivateApi: false,
          }) as SendAck,
      );

    const serverCopy = (guid: string, totalBytes = IMG.size, text?: string) =>
      Message.parse({
        guid,
        isFromMe: true,
        dateCreated: 1000,
        hasAttachments: true,
        ...(text === undefined ? {} : { text }),
        attachments: [{ guid: `${guid}-media`, mimeType: 'image/jpeg', totalBytes }],
      });

    async function sendModernPicture(
      db: ReadDb,
      now = 1000,
      image = IMG,
      text?: string,
    ): Promise<string> {
      const up = modernUploader();
      await sendImageMessage(
        db,
        modernHttp,
        {
          chatGuid: RCS_CHAT_GUID,
          image,
          ...(text === undefined ? {} : { text, service: 'RCS' as const }),
        },
        up.upload,
        now,
      );
      expect(up.captured?.clientAttemptGeneration).toBeGreaterThan(0);
      return up.captured!.tempGuid;
    }

    /** A modern send whose upload failed, so the server never acknowledged it. */
    async function sendFailedModernPicture(db: ReadDb, now: number, image = IMG) {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const up = fakeUploader(async () => {
        throw new ApiError('server_error', 'boom', 500);
      });
      await sendImageMessage(db, modernHttp, { chatGuid: RCS_CHAT_GUID, image }, up.upload, now);
      warn.mockRestore();
      return up.captured!.tempGuid;
    }

    async function liveCopy(db: ReadDb, chatId: number, copy: Message): Promise<void> {
      await withDbTransaction(db, (db, context) => reconcileEchoByContent(context, copy, chatId));
      const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
      await upsertMessages(db, [copy], () => chatId, handles);
    }

    async function syncedCopy(db: ReadDb, chatId: number, copy: Message): Promise<void> {
      await reconcileOutgoingAttachmentByContent(db, copy, chatId);
      const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
      await upsertMessages(db, [copy], () => chatId, handles);
    }

    const chatIdOf = (raw: Database.Database): number =>
      (raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }).id;
    const count = (raw: Database.Database, sqlText: string): number =>
      (one(raw, sqlText) as { c: number }).c;

    const messageCount = (raw: Database.Database, guid: string): number =>
      count(raw, `SELECT COUNT(*) c FROM messages WHERE guid = '${guid}'`);
    const fileOf = (raw: Database.Database, guid: string): string =>
      (
        one(
          raw,
          `SELECT a.local_path lp FROM attachments a JOIN messages m ON m.id = a.message_id
            WHERE m.guid = '${guid}'`,
        ) as { lp: string }
      ).lp;

    it('merges a live copy into the acknowledged picture instead of adding a second bubble', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      await sendModernPicture(db);
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(count(raw, 'SELECT COUNT(*) c FROM messages')).toBe(1);
      expect(messageCount(raw, 'rcs-99')).toBe(1);
      expect(count(raw, 'SELECT COUNT(*) c FROM attachments')).toBe(1);
      expect(fileOf(raw, 'rcs-99')).toBe('file:///photo.jpg');
    });

    it('merges a synced copy into the acknowledged picture instead of adding a second bubble', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      await sendModernPicture(db);
      const chatId = chatIdOf(raw);

      await syncedCopy(db, chatId, serverCopy('rcs-99'));

      expect(count(raw, 'SELECT COUNT(*) c FROM messages')).toBe(1);
      expect(fileOf(raw, 'rcs-99')).toBe('file:///photo.jpg');
    });

    it('merges each copy of a multi-picture send into its own picture, by file size', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      for (const [i, size] of [1000, 2000, 3000].entries()) {
        await sendModernPicture(db, 1000 + i, { ...IMG, uri: `file:///p${size}.jpg`, size });
      }
      const chatId = chatIdOf(raw);

      for (const size of [3000, 1000, 2000]) {
        await liveCopy(db, chatId, serverCopy(`rcs-${size}`, size));
      }

      expect(count(raw, 'SELECT COUNT(*) c FROM messages')).toBe(3);
      for (const size of [1000, 2000, 3000]) {
        expect(fileOf(raw, `rcs-${size}`)).toBe(`file:///p${size}.jpg`);
        expect(
          count(
            raw,
            `SELECT COUNT(*) c FROM attachments a JOIN messages m ON m.id = a.message_id
              WHERE m.guid = 'rcs-${size}'`,
          ),
        ).toBe(1);
      }
    });

    it('never merges while a picture of unknown size was sent in the same window', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const sized = await sendModernPicture(db, 1000);
      // A pick whose size could not be read is recorded as 0; it may be this very picture.
      const unsized = await sendModernPicture(db, 1001, {
        ...IMG,
        uri: 'file:///tray.jpg',
        size: 0,
      });
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(messageCount(raw, sized)).toBe(1);
      expect(messageCount(raw, unsized)).toBe(1);
      expect(messageCount(raw, 'rcs-99')).toBe(1);
    });

    it('never merges a copy whose file size differs', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db);
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-live', IMG.size + 1));
      await syncedCopy(db, chatId, serverCopy('rcs-synced', IMG.size + 1));

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(messageCount(raw, 'rcs-live')).toBe(1);
      expect(messageCount(raw, 'rcs-synced')).toBe(1);
    });

    it('never merges a copy into another picture when its own send is not acknowledged', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const acknowledged = await sendModernPicture(db, 1000);
      const failed = await sendFailedModernPicture(db, 1001, {
        ...IMG,
        uri: 'file:///other.jpg',
        size: 2000,
      });
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-other', 2000));

      expect(messageCount(raw, acknowledged)).toBe(1);
      expect(messageCount(raw, failed)).toBe(1);
      expect(messageCount(raw, 'rcs-other')).toBe(1);
      expect(fileOf(raw, acknowledged)).toBe('file:///photo.jpg');
    });

    it('never guesses when a send that is not acknowledged has the same picture', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const acknowledged = await sendModernPicture(db, 1000);
      const failed = await sendFailedModernPicture(db, 1001);
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(messageCount(raw, acknowledged)).toBe(1);
      expect(messageCount(raw, failed)).toBe(1);
      expect(messageCount(raw, 'rcs-99')).toBe(1);
    });

    it('never merges a copy from outside the time window', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db, 10_000_000);
      const chatId = chatIdOf(raw);
      const older = (guid: string) =>
        Message.parse({ ...serverCopy(guid), dateCreated: 10_000_000 - 6 * 60_000 });

      await liveCopy(db, chatId, older('rcs-early-live'));
      await syncedCopy(db, chatId, older('rcs-early-synced'));

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(messageCount(raw, 'rcs-early-live')).toBe(1);
      expect(messageCount(raw, 'rcs-early-synced')).toBe(1);
    });

    it('never merges when the file sizes are unknown', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db, 1000, { ...IMG, size: 0 });
      const chatId = chatIdOf(raw);
      const unsized = Message.parse({
        guid: 'rcs-unsized',
        isFromMe: true,
        dateCreated: 1000,
        attachments: [{ guid: 'rcs-unsized-media', mimeType: 'image/jpeg' }],
      });

      await liveCopy(db, chatId, unsized);

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(messageCount(raw, 'rcs-unsized')).toBe(1);
    });

    it('never merges a copy whose caption differs', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db, 1000, IMG, 'first caption');
      const chatId = chatIdOf(raw);

      await liveCopy(db, chatId, serverCopy('rcs-other-caption', IMG.size, 'second caption'));

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(messageCount(raw, 'rcs-other-caption')).toBe(1);
    });

    it('never guesses between two acknowledged sends that look the same', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      await sendModernPicture(db, 1000);
      await sendModernPicture(db, 1001);
      const chatId = chatIdOf(raw);

      await syncedCopy(db, chatId, serverCopy('rcs-99'));

      // Both sends stay as they were; the copy is stored on its own (the old behaviour).
      expect(count(raw, "SELECT COUNT(*) c FROM messages WHERE guid LIKE 'temp-%'")).toBe(2);
      expect(messageCount(raw, 'rcs-99')).toBe(1);
    });

    it('never merges a text-only copy into a captioned picture', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db, 1000, IMG, 'look at this');
      const chatId = chatIdOf(raw);

      await liveCopy(
        db,
        chatId,
        Message.parse({
          guid: 'rcs-caption',
          isFromMe: true,
          dateCreated: 1000,
          text: 'look at this',
          attachments: [],
        }),
      );

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(fileOf(raw, tempGuid)).toBe('file:///photo.jpg');
      expect(messageCount(raw, 'rcs-caption')).toBe(1);
    });

    it('never merges into a send the user deleted', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db);
      const chatId = chatIdOf(raw);
      await markMessageDeleted(db, tempGuid, 5000);

      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(one(raw, `SELECT date_deleted d FROM messages WHERE guid = '${tempGuid}'`)).toEqual({
        d: 5000,
      });
      expect(messageCount(raw, 'rcs-99')).toBe(1);
    });

    it('never merges a copy that is already recorded as deleted', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db);
      const chatId = chatIdOf(raw);
      await markMessageDeleted(db, 'rcs-99', 5000, undefined, RCS_CHAT_GUID);

      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(
        one(raw, `SELECT date_deleted d, send_state s FROM messages WHERE guid = '${tempGuid}'`),
      ).toEqual({ d: null, s: 'sent' });
      expect(fileOf(raw, tempGuid)).toBe('file:///photo.jpg');
    });

    it('leaves a copy that is already stored alone', async () => {
      const { db, raw } = await createTestDb();
      await seedChat(db, RCS_CHAT_GUID);
      const tempGuid = await sendModernPicture(db);
      const chatId = chatIdOf(raw);
      const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
      // An earlier version stored the copy beside the send; later syncs keep both as they are.
      await upsertMessages(db, [serverCopy('rcs-99')], () => chatId, handles);

      await syncedCopy(db, chatId, serverCopy('rcs-99'));
      await liveCopy(db, chatId, serverCopy('rcs-99'));

      expect(messageCount(raw, tempGuid)).toBe(1);
      expect(messageCount(raw, 'rcs-99')).toBe(1);
      expect(fileOf(raw, tempGuid)).toBe('file:///photo.jpg');
    });
  });

  it('sync reconcile does NOT hijack a fresh optimistic send with an OLD identical re-synced picture', async () => {
    // Sync-safety: a history backfill surfacing an OLD identical picture (same null text) must not
    // claim the fresh pending optimistic row — the ±5min window rejects it. This is exactly why the
    // sync path needs a NARROW helper rather than reconcileEchoByContent.
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async (args) => ({ guid: args.tempGuid, viaPrivateApi: false }));
    // Fresh send "now" = 10_000_000.
    await sendImageMessage(
      db,
      dummyHttp,
      { chatGuid: RCS_CHAT_GUID, image: IMG },
      up.upload,
      10_000_000,
    );
    const tempGuid = up.captured!.tempGuid;

    const chatId = (
      raw.prepare('SELECT id FROM chats WHERE guid=?').get(RCS_CHAT_GUID) as { id: number }
    ).id;
    const old = Message.parse({
      guid: 'rcs-old',
      isFromMe: true,
      dateCreated: 10_000_000 - 7 * 24 * 3600_000, // a week earlier — outside the correlation window
      hasAttachments: true,
      attachments: [{ guid: 'rcs-media-old', mimeType: 'image/jpeg' }],
    });
    await reconcileOutgoingAttachmentByContent(db, old, chatId);
    const handles = await upsertHandles(db, [{ address: 'a@x.com' }]);
    await upsertMessages(db, [old], () => chatId, handles);

    // The fresh temp row is untouched (still its temp guid); the old picture inserts as its OWN row.
    expect(raw.prepare('SELECT guid FROM messages WHERE guid=?').get(tempGuid)).toBeTruthy();
    expect(raw.prepare("SELECT guid FROM messages WHERE guid='rcs-old'").get()).toBeTruthy();
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(2);
  });

  it('marks the message errored but keeps the local attachment so it still renders', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const up = fakeUploader(async () => {
      throw new ApiError('server_error', 'boom', 500);
    });
    await sendImageMessage(db, dummyHttp, { chatGuid: RCS_CHAT_GUID, image: IMG }, up.upload);
    const msg = one(raw, 'SELECT send_state s, error e FROM messages');
    expect(msg.s).toBe('error');
    expect(msg.e).toBe(500);
    expect((one(raw, 'SELECT local_path lp FROM attachments') as { lp: string }).lp).toBe(
      'file:///photo.jpg',
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `[send-attachment] failed for chat ${RCS_CHAT_GUID} (code 500, HTTP 500): boom`,
    );
    warn.mockRestore();
  });

  it('multi-select: N picked images → N messages + N attachments + N queue rows', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { db, raw } = await createTestDb();
    await seedChat(db, RCS_CHAT_GUID);
    const fail = fakeUploader(async () => {
      throw new ApiError('server_error', 'boom', 500);
    });
    // Mirrors sendImages(): one optimistic sendImageMessage per picked asset.
    for (let i = 0; i < 3; i++) {
      await sendImageMessage(
        db,
        dummyHttp,
        { chatGuid: RCS_CHAT_GUID, image: { ...IMG, name: `p${i}.jpg` } },
        fail.upload,
      );
    }
    expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(3);
    expect((one(raw, 'SELECT COUNT(*) c FROM attachments') as { c: number }).c).toBe(3);
    expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(3);
    expect(warn.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        `[send-attachment] failed for chat ${RCS_CHAT_GUID} (code 500, HTTP 500): boom`,
      ]),
    );
    warn.mockRestore();
  });

  describe('FP-006 restored upload (one file per send)', () => {
    const HEIC = {
      uri: 'file:///cache/IMG_0001.heic',
      name: 'IMG_0001.heic',
      mimeType: 'image/heic',
      size: 3_000_000,
    };
    const GROUP = 'any;+;chat-5678';
    const restoredCapability = (switches: { v2?: boolean; group?: boolean; narrow?: boolean }) =>
      fixedRcsCapabilitySource(
        ServerInfo.parse({
          version: '2.0.42-bbd',
          private_api: true,
          capabilities: {
            imessage: {
              helper: false,
              files: switches.narrow ?? true,
              extended: (switches.v2 ?? false) || (switches.group ?? false),
            },
          },
        }),
      );
    async function seedGroup(db: ReadDb, secondService = 'iMessage'): Promise<void> {
      const participants = [
        { address: 'ann@example.com', service: 'iMessage' },
        { address: 'ben@example.com', service: secondService },
      ];
      const handles = await upsertHandles(db, participants);
      await upsertChats(db, [Chat.parse({ guid: GROUP, style: 43, participants })], handles);
    }
    const send = (
      db: ReadDb,
      chatGuid: string,
      image: typeof IMG | typeof HEIC,
      upload: AttachmentUploader,
      capability: ReturnType<typeof restoredCapability>,
      text?: string,
    ) =>
      sendImageMessage(
        db,
        dummyHttp,
        { chatGuid, image, service: 'iMessage', ...(text === undefined ? {} : { text }) },
        upload,
        1_000,
        undefined,
        { failureNoticeMode: 'suppressed' },
        undefined,
        undefined,
        capability,
      );

    it('sends a one-to-one HEIC through the restored route, one-shot like the narrow one', async () => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => {
        expect(
          JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload)),
        ).toMatchObject({ imessageAttachmentV1: true });
        return { guid: 'heic-guid', viaPrivateApi: true };
      });

      await send(db, chatGuid, HEIC, up.upload, restoredCapability({ v2: true }), 'Look');

      expect(up.captured).toMatchObject({
        chatGuid,
        service: 'iMessage',
        restored: true,
        text: 'Look',
        name: 'IMG_0001.heic',
      });
      expect(one(raw, 'SELECT guid FROM messages').guid).toBe('heic-guid');
    });

    it('keeps a JPEG the narrow route can take on the narrow route even with the switch on', async () => {
      const { db } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'jpeg-guid', viaPrivateApi: true }));

      await send(db, chatGuid, IMG, up.upload, restoredCapability({ v2: true }));

      expect(up.captured?.service).toBe('iMessage');
      expect(up.captured?.restored).toBeUndefined();
    });

    it('refuses a HEIC with no restored switch before any row or upload', async () => {
      const { db, raw } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(send(db, chatGuid, HEIC, up.upload, restoredCapability({}))).rejects.toThrow(
        'Choose one JPEG, PNG, or PDF file no larger than 10 MiB.',
      );
      expect(up.captured).toBeUndefined();
      expect((one(raw, 'SELECT COUNT(*) c FROM messages') as { c: number }).c).toBe(0);
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    });

    it('sends a picture to a proven group only when both group switches are on', async () => {
      const { db, raw } = await createTestDb();
      await seedGroup(db);
      const refused = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
      await expect(
        send(db, GROUP, IMG, refused.upload, restoredCapability({ v2: true })),
      ).rejects.toThrow('proven existing one-to-one iMessage chat');
      expect(refused.captured).toBeUndefined();
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);

      const up = fakeUploader(async () => ({ guid: 'group-picture-guid', viaPrivateApi: true }));
      await send(db, GROUP, IMG, up.upload, restoredCapability({ v2: true, group: true }));
      expect(up.captured).toMatchObject({ chatGuid: GROUP, service: 'iMessage', restored: true });
    });

    it('refuses a group with a non-iMessage member even with both switches on', async () => {
      const { db, raw } = await createTestDb();
      await seedGroup(db, 'SMS');
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        send(db, GROUP, HEIC, up.upload, restoredCapability({ v2: true, group: true })),
      ).rejects.toThrow('proven existing one-to-one iMessage chat');
      expect(up.captured).toBeUndefined();
      expect((one(raw, 'SELECT COUNT(*) c FROM outgoing_queue') as { c: number }).c).toBe(0);
    });

    // The server may advertise larger caps (owner decision, 2026-11-07: up to 1000 MB).
    const MIB = 1024 * 1024;
    const MOVIE = {
      uri: 'file:///cache/trip.mov',
      name: 'trip.mov',
      mimeType: 'video/quicktime',
      size: 300 * MIB,
    };
    const advertisedCapability = (maxFileBytes: number, maxTotalBytes: number) =>
      fixedRcsCapabilitySource(
        ServerInfo.parse({
          version: '2.0.60-bbd',
          private_api: true,
          imessage_restored_attachment_max_file_bytes: maxFileBytes,
          imessage_restored_attachment_max_total_bytes: maxTotalBytes,
          capabilities: { imessage: { helper: false, files: true, extended: true } },
        }),
      );

    it('sends a file above 100 MiB when the server advertises larger caps, and hands them on', async () => {
      const { db } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'movie-guid', viaPrivateApi: true }));

      await send(
        db,
        chatGuid,
        MOVIE as unknown as typeof HEIC,
        up.upload,
        advertisedCapability(1000 * MIB, 1000 * MIB),
      );

      expect(up.captured).toMatchObject({
        restored: true,
        name: 'trip.mov',
        restoredCaps: { maxFileBytes: 1000 * MIB, maxTotalBytes: 1000 * MIB },
      });
    });

    it('still refuses a file above 100 MiB on a server that advertises no caps', async () => {
      const { db } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        send(
          db,
          chatGuid,
          MOVIE as unknown as typeof HEIC,
          up.upload,
          restoredCapability({ v2: true }),
        ),
      ).rejects.toThrow();
      expect(up.captured).toBeUndefined();
    });

    it('refuses a file above the server’s advertised cap', async () => {
      const { db } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        send(
          db,
          chatGuid,
          MOVIE as unknown as typeof HEIC,
          up.upload,
          advertisedCapability(250 * MIB, 250 * MIB),
        ),
      ).rejects.toThrow();
      expect(up.captured).toBeUndefined();
    });

    it('refuses a restored file over 100 MiB and a caption with a control character', async () => {
      const { db } = await createTestDb();
      const chatGuid = 'any;-;+15551234567';
      await seedProvenImessageChat(db, chatGuid);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
      const capability = restoredCapability({ v2: true });

      await expect(
        send(db, chatGuid, { ...HEIC, size: 100 * 1024 * 1024 + 1 }, up.upload, capability),
      ).rejects.toThrow();
      await expect(send(db, chatGuid, HEIC, up.upload, capability, 'bad\u0007')).rejects.toThrow();
      expect(up.captured).toBeUndefined();
    });
  });
});

describe('sendImageMessage: several files as one iMessage (FP-006 restored route)', () => {
  const ONE_TO_ONE = 'any;-;+15551234567';
  const GROUP = 'any;+;chat-several';
  const file = (name: string, mimeType: string, size: number, extra: Partial<PickedImage> = {}) =>
    ({ uri: `file:///cache/${name}`, name, mimeType, size, ...extra }) as PickedImage;
  const HEIC = file('IMG_0001.heic', 'image/heic', 3_000_000);
  const JPG = file('IMG_0002.jpg', 'image/jpeg', 2_000_000);
  const MOV = file('IMG_0003.mov', 'video/quicktime', 9_000_000);
  const capability = (switches: { v2?: boolean; group?: boolean } = { v2: true }) =>
    fixedRcsCapabilitySource(
      ServerInfo.parse({
        version: '2.0.48-bbd',
        private_api: true,
        capabilities: {
          imessage: {
            helper: false,
            files: true,
            extended: (switches.v2 ?? false) || (switches.group ?? false),
          },
        },
      }),
    );
  const sendSeveral = (
    db: ReadDb,
    chatGuid: string,
    image: PickedImage,
    additionalImages: PickedImage[],
    upload: AttachmentUploader,
    options: {
      capability?: ReturnType<typeof capability>;
      text?: string;
      voice?: true;
      shareIntake?: ShareIntakeManifestIdentity;
      prepare?: AttachmentOwnershipPreparer;
    } = {},
  ) =>
    sendImageMessage(
      db,
      dummyHttp,
      {
        chatGuid,
        image,
        service: 'iMessage',
        additionalImages,
        ...(options.text === undefined ? {} : { text: options.text }),
        ...(options.voice ? { voice: true as const } : {}),
        ...(options.shareIntake ? { shareIntake: options.shareIntake } : {}),
      },
      upload,
      1_000,
      undefined,
      { failureNoticeMode: 'suppressed' },
      options.prepare,
      undefined,
      options.capability ?? capability(),
    );
  const count = (raw: Database.Database, table: string) =>
    (one(raw, `SELECT COUNT(*) c FROM ${table}`) as { c: number }).c;
  const attachmentNames = (raw: Database.Database) =>
    (
      raw.prepare('SELECT transfer_name AS name FROM attachments ORDER BY id').all() as {
        name: string;
      }[]
    ).map((row) => row.name);

  it('sends three files to a one-to-one chat as one message in one upload, caption included', async () => {
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const up = fakeUploader(async () => {
      // Admitted first: one message, every file in pick order, one one-shot queue row.
      expect(count(raw, 'messages')).toBe(1);
      expect(attachmentNames(raw)).toEqual(['IMG_0001.heic', 'IMG_0002.jpg', 'IMG_0003.mov']);
      expect(
        JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload)),
      ).toMatchObject({ imessageAttachmentV1: true });
      return { guid: 'several-guid', viaPrivateApi: true };
    });

    const { tempGuid } = await sendSeveral(db, ONE_TO_ONE, HEIC, [JPG, MOV], up.upload, {
      text: 'Trip',
    });

    expect(up.captured).toMatchObject({
      chatGuid: ONE_TO_ONE,
      service: 'iMessage',
      restored: true,
      text: 'Trip',
      name: 'IMG_0001.heic',
      attachmentGuid: `${tempGuid}-att`,
      totalBytes: 3_000_000,
    });
    expect(up.captured?.additionalFiles).toEqual([
      {
        attachmentGuid: `${tempGuid}-1-att`,
        name: 'IMG_0002.jpg',
        uri: 'file:///cache/IMG_0002.jpg',
        mimeType: 'image/jpeg',
        totalBytes: 2_000_000,
      },
      {
        attachmentGuid: `${tempGuid}-2-att`,
        name: 'IMG_0003.mov',
        uri: 'file:///cache/IMG_0003.mov',
        mimeType: 'video/quicktime',
        totalBytes: 9_000_000,
      },
    ]);
    expect(one(raw, 'SELECT guid, text, part_count AS parts FROM messages')).toEqual({
      guid: 'several-guid',
      text: 'Trip',
      parts: 4,
    });
    expect(count(raw, 'outgoing_queue')).toBe(0);
  });

  it('declines a batch over a server’s caps before anything moves, so it goes one file per message', async () => {
    // Three 90 MiB videos: each is within every cap, but together (270 MiB) they pass the app's
    // 1000 MB ceiling (the early check) and exceed the 200 MiB a server without advertised caps
    // takes. The batch must still go back to the per-file path before any file is moved.
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const big = (name: string) => file(name, 'video/quicktime', 90 * 1024 * 1024);
    const prepare = jest.fn();
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
    await expect(
      sendSeveral(db, ONE_TO_ONE, big('a.mov'), [big('b.mov'), big('c.mov')], up.upload, {
        prepare: prepare as unknown as AttachmentOwnershipPreparer,
      }),
    ).rejects.toBeInstanceOf(SeveralFilesUnavailableError);
    expect(prepare).not.toHaveBeenCalled();
    expect(up.captured).toBeUndefined();
    expect(count(raw, 'messages')).toBe(0);
    expect(count(raw, 'outgoing_queue')).toBe(0);
  });

  it('takes the restored route even when the first file could go the narrow way', async () => {
    const { db } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const up = fakeUploader(async () => ({ guid: 'jpg-first-guid', viaPrivateApi: true }));
    await sendSeveral(db, ONE_TO_ONE, JPG, [HEIC], up.upload);
    expect(up.captured?.restored).toBe(true);
    expect(up.captured?.additionalFiles).toHaveLength(1);
  });

  it('sends to a proven iMessage group when both group switches are on', async () => {
    const { db, raw } = await createTestDb();
    const participants = [
      { address: 'ann@example.com', service: 'iMessage' },
      { address: 'ben@example.com', service: 'iMessage' },
    ];
    const handles = await upsertHandles(db, participants);
    await upsertChats(db, [Chat.parse({ guid: GROUP, style: 43, participants })], handles);
    const up = fakeUploader(async () => ({ guid: 'group-several-guid', viaPrivateApi: true }));
    await sendSeveral(db, GROUP, HEIC, [JPG], up.upload, {
      capability: capability({ v2: true, group: true }),
    });
    expect(up.captured).toMatchObject({ chatGuid: GROUP, restored: true });
    expect(attachmentNames(raw)).toEqual(['IMG_0001.heic', 'IMG_0002.jpg']);
  });

  const big = (index: number) => file(`big${index}.mov`, 'video/quicktime', 70 * 1024 * 1024);
  it.each([
    ['the restored switch is off', ONE_TO_ONE, HEIC, [JPG], { capability: capability({}) }],
    ['a group lacks its switch', GROUP, HEIC, [JPG], { capability: capability({ v2: true }) }],
    ['a file the restored route refuses', ONE_TO_ONE, HEIC, [file('a.webp', 'image/webp', 9)], {}],
    ['the files pass 200 MiB together', ONE_TO_ONE, big(1), [big(2), big(3)], {}],
    ['a file name cannot be uploaded', ONE_TO_ONE, HEIC, [file('a"b.jpg', 'image/jpeg', 9)], {}],
    ['it is a voice note', ONE_TO_ONE, file('v.m4a', 'audio/mp4', 9), [JPG], { voice: true }],
    ['the chat is RCS', RCS_CHAT_GUID, HEIC, [JPG], {}],
    [
      'there are eleven files',
      ONE_TO_ONE,
      HEIC,
      Array.from({ length: 10 }, (_, i) => file(`p${i}.jpg`, 'image/jpeg', 9)),
      {},
    ],
  ] as const)(
    'declines before writing anything when %s',
    async (_label, chatGuid, image, additional, options) => {
      const { db, raw } = await createTestDb();
      await seedProvenImessageChat(db, ONE_TO_ONE);
      const participants = [
        { address: 'ann@example.com', service: 'iMessage' },
        { address: 'ben@example.com', service: 'iMessage' },
      ];
      const handles = await upsertHandles(db, participants);
      await upsertChats(db, [Chat.parse({ guid: GROUP, style: 43, participants })], handles);
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
      await expect(
        sendSeveral(db, chatGuid, image, [...additional], up.upload, options),
      ).rejects.toBeInstanceOf(SeveralFilesUnavailableError);
      expect(up.captured).toBeUndefined();
      expect(count(raw, 'messages')).toBe(0);
      expect(count(raw, 'attachments')).toBe(0);
      expect(count(raw, 'outgoing_queue')).toBe(0);
    },
  );

  function sharedFiles(raw: Database.Database) {
    const identity: ShareIntakeManifestIdentity = {
      batchId: '1700000000000-1-0000000000000007',
      nativeCreatedAtMs: 1_700_000_000_000,
      hasText: false,
      fileCount: 3,
    };
    const reservations: (AttachmentCacheReservation & { release: jest.Mock })[] = [];
    const prepare: AttachmentOwnershipPreparer = async ({ image }) => {
      const path = `file:///documents/attachments/media-temp/generation-7/${image.name}`;
      raw
        .prepare(
          "INSERT OR IGNORE INTO attachment_cache_entries(path, bytes, last_used_at, state, attempts, next_retry_at) VALUES (?, ?, 1, 'reserved', 0, 0)",
        )
        .run(path, image.size);
      const reservation = {
        path,
        maxBytes: image.size,
        generation: 7,
        beginProtectionHandoff: jest.fn(() => true),
        rollbackProtectionHandoff: jest.fn(() => true),
        release: jest.fn(async () => undefined),
      };
      reservations.push(reservation);
      return { image: { ...image, uri: path }, cacheReservation: reservation };
    };
    const images = [HEIC, JPG, MOV].map((image, index) =>
      file(image.name, image.mimeType, image.size, { origin: 'share', shareItemIndex: index }),
    );
    return { identity, reservations, prepare, images };
  }

  it('claims, promotes and releases every shared file for one message, and a replay is that message', async () => {
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const { identity, reservations, prepare, images } = sharedFiles(raw);
    const up = fakeUploader(async () => ({ guid: 'shared-several-guid', viaPrivateApi: true }));

    const first = await sendSeveral(db, ONE_TO_ONE, images[0]!, images.slice(1), up.upload, {
      shareIntake: identity,
      prepare,
    });

    expect(up.captured?.additionalFiles?.map((extra) => extra.uri)).toEqual([
      'file:///documents/attachments/media-temp/generation-7/IMG_0002.jpg',
      'file:///documents/attachments/media-temp/generation-7/IMG_0003.mov',
    ]);
    expect(raw.prepare('SELECT state FROM attachment_cache_entries').all()).toEqual([
      { state: 'active' },
      { state: 'active' },
      { state: 'active' },
    ]);
    // Each file's row keeps its own prepared copy, in pick order.
    expect(raw.prepare('SELECT local_path AS path FROM attachments ORDER BY id').all()).toEqual(
      ['IMG_0001.heic', 'IMG_0002.jpg', 'IMG_0003.mov'].map((name) => ({
        path: `file:///documents/attachments/media-temp/generation-7/${name}`,
      })),
    );
    for (const reservation of reservations) {
      expect(reservation.beginProtectionHandoff).toHaveBeenCalledTimes(1);
      expect(reservation.release).toHaveBeenCalledTimes(1);
    }

    // The same share delivered again belongs to that one message: nothing new is written.
    const replay = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
    await expect(
      sendSeveral(db, ONE_TO_ONE, images[0]!, images.slice(1), replay.upload, {
        shareIntake: identity,
        prepare,
      }),
    ).resolves.toEqual({ tempGuid: first.tempGuid });
    expect(replay.captured).toBeUndefined();
    expect(count(raw, 'messages')).toBe(1);
  });

  it.each([0, 1])(
    'declines and rolls back when item %i of a shared batch was claimed before',
    async (claimedIndex) => {
      const { db, raw } = await createTestDb();
      await seedProvenImessageChat(db, ONE_TO_ONE);
      const { identity, reservations, prepare, images } = sharedFiles(raw);
      await withDbTransaction(db, (db, context) =>
        claimShareIntakeFileWithinTransaction(context, {
          identity,
          chatGuid: ONE_TO_ONE,
          itemIndex: claimedIndex,
          ownerGuid: 'temp-older-single',
          appliedAtMs: 1,
        }),
      );
      const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

      await expect(
        sendSeveral(db, ONE_TO_ONE, images[0]!, images.slice(1), up.upload, {
          shareIntake: identity,
          prepare,
        }),
      ).rejects.toBeInstanceOf(SeveralFilesUnavailableError);

      expect(up.captured).toBeUndefined();
      expect(count(raw, 'messages')).toBe(0);
      for (const reservation of reservations) expect(reservation.release).toHaveBeenCalledTimes(1);
      // The other items were not left claimed: each one-file send can still claim its own.
      for (const itemIndex of [0, 1, 2].filter((index) => index !== claimedIndex)) {
        await expect(
          withDbTransaction(db, (db, context) =>
            claimShareIntakeFileWithinTransaction(context, {
              identity,
              chatGuid: ONE_TO_ONE,
              itemIndex,
              ownerGuid: `temp-probe-${itemIndex}`,
              appliedAtMs: 2,
            }),
          ),
        ).resolves.toEqual({ claimed: true, ownerGuid: `temp-probe-${itemIndex}` });
      }
    },
  );

  it('declines a partly sent shared batch before moving any staged file, so each file can still go alone', async () => {
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const { identity, prepare, images } = sharedFiles(raw);
    // Like the real share adoption, preparing a file moves its staged source away: preparing the
    // same file a second time finds nothing to move.
    const staged = new Set(images.map((image) => image.uri));
    const consuming: AttachmentOwnershipPreparer = async (input) => {
      if (!staged.delete(input.image.uri)) {
        throw new Error('Staged attachment is no longer available.');
      }
      return prepare(input);
    };
    // Item 0 already went out alone (an earlier attempt, or a crash partway through this share).
    await withDbTransaction(db, (db, context) =>
      claimShareIntakeFileWithinTransaction(context, {
        identity,
        chatGuid: ONE_TO_ONE,
        itemIndex: 0,
        ownerGuid: 'temp-older-single',
        appliedAtMs: 1,
      }),
    );
    const together = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendSeveral(db, ONE_TO_ONE, images[0]!, images.slice(1), together.upload, {
        shareIntake: identity,
        prepare: consuming,
      }),
    ).rejects.toBeInstanceOf(SeveralFilesUnavailableError);
    expect(together.captured).toBeUndefined();
    expect([...staged]).toEqual(images.map((image) => image.uri));

    // The one-file-per-message fallback still finds items 1 and 2 and sends each one.
    for (const image of images.slice(1)) {
      const alone = fakeUploader(async () => ({
        guid: `alone-${image.shareItemIndex}`,
        viaPrivateApi: true,
      }));
      await sendSeveral(db, ONE_TO_ONE, image, [], alone.upload, {
        shareIntake: identity,
        prepare: consuming,
      });
      expect(alone.captured?.name).toBe(image.name);
    }
    expect(staged).toEqual(new Set([images[0]!.uri]));
    expect(count(raw, 'messages')).toBe(2);
  });

  it('stops and releases what it protected when an extra file can no longer be protected', async () => {
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const released: string[] = [];
    jest
      .spyOn(attachmentCacheCoordinator, 'protect')
      .mockImplementation((uri: string) =>
        uri.endsWith('IMG_0003.mov') ? null : ({ release: () => released.push(uri) } as never),
      );
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(sendSeveral(db, ONE_TO_ONE, HEIC, [JPG, MOV], up.upload)).rejects.toThrow(
      'Attachment is no longer available for sending.',
    );

    expect(released.sort()).toEqual(['file:///cache/IMG_0001.heic', 'file:///cache/IMG_0002.jpg']);
    expect(count(raw, 'messages')).toBe(0);
    expect(up.captured).toBeUndefined();
  });

  it('releases every reservation already taken when a later file cannot be prepared', async () => {
    const { db, raw } = await createTestDb();
    await seedProvenImessageChat(db, ONE_TO_ONE);
    const { identity, reservations, prepare, images } = sharedFiles(raw);
    const failing: AttachmentOwnershipPreparer = async (input) => {
      if (input.image.name === 'IMG_0003.mov') throw new Error('share source vanished');
      return prepare(input);
    };
    const up = fakeUploader(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));

    await expect(
      sendSeveral(db, ONE_TO_ONE, images[0]!, images.slice(1), up.upload, {
        shareIntake: identity,
        prepare: failing,
      }),
    ).rejects.toThrow('share source vanished');

    expect(reservations).toHaveLength(2);
    for (const reservation of reservations) expect(reservation.release).toHaveBeenCalledTimes(1);
    expect(count(raw, 'messages')).toBe(0);
    expect(up.captured).toBeUndefined();
  });
});
