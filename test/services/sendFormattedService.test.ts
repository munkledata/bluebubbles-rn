import type Database from 'better-sqlite3';
import { ApiError } from '@core/api/errors';
import { ServerInfo, serverSendCapabilityKey } from '@core/models';
import {
  claimFailedOutgoingForRetry,
  insertOutgoingText,
  OUTGOING_MAX_ATTEMPTS,
} from '@db/repositories';
import type { TestDb } from '@db/types';
import { ClientErrorCode } from '@utils';
import { fixedRcsCapabilitySource } from '@/services/send/rcsAttemptCapability';
import { sendIMessageFormatted } from '@/services/send/sendFormattedService';
import { runOutgoingQueue } from '@/services/send/outgoingQueueService';
import { createTestDb } from '../support/testDb';
import { fakeHttpPost as fakeHttp } from '../support/fakeHttp';

const CHAT_GUID = 'iMessage;-;+15551234567';
const TEXT = 'Hello world';
const FORMATTING = [
  { start: 0, length: 5, styles: ['bold'] as 'bold'[] },
  { start: 6, length: 5, styles: ['italic', 'underline'] as ('italic' | 'underline')[] },
];

function seedOneToOne(raw: Database.Database): void {
  const chat = raw.prepare('INSERT INTO chats(guid, style) VALUES (?, 45)').run(CHAT_GUID);
  const handle = raw
    .prepare('INSERT INTO handles(address, service) VALUES (?, ?)')
    .run('+15551234567', 'iMessage');
  raw
    .prepare('INSERT INTO chat_handles(chat_id, handle_id) VALUES (?, ?)')
    .run(Number(chat.lastInsertRowid), Number(handle.lastInsertRowid));
}

function capability(enabled = true) {
  return fixedRcsCapabilitySource(
    ServerInfo.parse({
      version: 'test',
      capabilities: { imessage: { helper: enabled, files: false, extended: false } },
    }),
  );
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function one(raw: Database.Database, sql: string): Record<string, unknown> {
  return raw.prepare(sql).get() as Record<string, unknown>;
}

describe('sendIMessageFormatted', () => {
  let db: TestDb;
  let raw: Database.Database;

  beforeEach(async () => {
    ({ db, raw } = await createTestDb());
    seedOneToOne(raw);
  });

  afterEach(() => raw.close());

  it('treats formatted-message support as a live send-capability revision', () => {
    const disabled = ServerInfo.parse({
      version: 'test',
      capabilities: { imessage: { helper: false, files: false, extended: false } },
    });
    const enabled = ServerInfo.parse({
      version: 'test',
      capabilities: { imessage: { helper: true, files: false, extended: false } },
    });
    expect(serverSendCapabilityKey(enabled)).not.toBe(serverSendCapabilityKey(disabled));
  });

  it('persists a marked optimistic body, sends once, and promotes the helper GUID', async () => {
    const response = deferred<unknown>();
    const started = deferred<void>();
    const transport = fakeHttp(async () => {
      started.resolve();
      return response.promise;
    });

    const send = sendIMessageFormatted(
      db,
      transport.http,
      { chatGuid: CHAT_GUID, text: TEXT, textFormatting: FORMATTING },
      10_000,
      undefined,
      capability(),
    );
    await started.promise;

    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.post.mock.calls[0]?.[0]).toBe('/message/formatted');
    const payload = JSON.parse(String(one(raw, 'SELECT payload FROM outgoing_queue').payload));
    expect(payload).toEqual({
      message: TEXT,
      imessageFormattedV1: true,
      textFormatting: FORMATTING,
    });
    response.resolve({ guid: 'real-formatted-guid', viaPrivateApi: true });
    await expect(send).resolves.toMatchObject({ status: 'accepted' });
    const message = one(
      raw,
      'SELECT guid, text, attributed_body AS attributedBody, send_state AS state FROM messages',
    );
    expect(message.guid).toBe('real-formatted-guid');
    expect(message.text).toBe(TEXT);
    expect(message.state).toBe('sent');
    expect(JSON.parse(String(message.attributedBody))[0].runs).toHaveLength(2);
  });

  it('sends to a proven iMessage group only while the extended commands are on', async () => {
    const groupGuid = 'any;+;chat-1234';
    const group = raw.prepare('INSERT INTO chats(guid, style) VALUES (?, 43)').run(groupGuid);
    for (const address of ['+15551230001', '+15551230002']) {
      const handle = raw
        .prepare('INSERT INTO handles(address, service) VALUES (?, ?)')
        .run(address, 'iMessage');
      raw
        .prepare('INSERT INTO chat_handles(chat_id, handle_id) VALUES (?, ?)')
        .run(Number(group.lastInsertRowid), Number(handle.lastInsertRowid));
    }
    const send = (extended: boolean, http: Parameters<typeof sendIMessageFormatted>[1]) =>
      sendIMessageFormatted(
        db,
        http,
        { chatGuid: groupGuid, text: TEXT, textFormatting: FORMATTING },
        10_000,
        undefined,
        fixedRcsCapabilitySource(
          ServerInfo.parse({
            version: 'test',
            capabilities: { imessage: { helper: true, files: false, extended } },
          }),
        ),
      );
    const transport = fakeHttp(async () => ({ guid: 'group-formatted-guid', viaPrivateApi: true }));

    await expect(send(false, transport.http)).resolves.toEqual({ status: 'rejected' });
    expect(transport.post).not.toHaveBeenCalled();

    await expect(send(true, transport.http)).resolves.toMatchObject({ status: 'accepted' });
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.post.mock.calls[0]?.[0]).toBe('/message/formatted');
    expect(one(raw, "SELECT guid FROM messages WHERE guid = 'group-formatted-guid'").guid).toBe(
      'group-formatted-guid',
    );
  });

  it('rejects a mixed group even while the extended commands are on', async () => {
    const groupGuid = 'any;+;chat-5678';
    const group = raw.prepare('INSERT INTO chats(guid, style) VALUES (?, 43)').run(groupGuid);
    for (const [address, service] of [
      ['+15551230003', 'iMessage'],
      ['+15551230004', 'SMS'],
    ]) {
      const handle = raw
        .prepare('INSERT INTO handles(address, service) VALUES (?, ?)')
        .run(address, service);
      raw
        .prepare('INSERT INTO chat_handles(chat_id, handle_id) VALUES (?, ?)')
        .run(Number(group.lastInsertRowid), Number(handle.lastInsertRowid));
    }
    const transport = fakeHttp(async () => ({ guid: 'never', viaPrivateApi: true }));
    await expect(
      sendIMessageFormatted(
        db,
        transport.http,
        { chatGuid: groupGuid, text: TEXT, textFormatting: FORMATTING },
        10_000,
        undefined,
        fixedRcsCapabilitySource(
          ServerInfo.parse({
            version: 'test',
            capabilities: { imessage: { helper: true, files: false, extended: true } },
          }),
        ),
      ),
    ).resolves.toEqual({ status: 'rejected' });
    expect(transport.post).not.toHaveBeenCalled();
  });

  it('fails closed without capability and permanently marks an ambiguous dispatch', async () => {
    const unavailable = fakeHttp(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
    await expect(
      sendIMessageFormatted(
        db,
        unavailable.http,
        { chatGuid: CHAT_GUID, text: TEXT, textFormatting: FORMATTING },
        10_000,
        undefined,
        capability(false),
      ),
    ).resolves.toEqual({ status: 'rejected' });
    expect(unavailable.post).not.toHaveBeenCalled();

    const uncertain = fakeHttp(async () => {
      throw new ApiError('no_connection', 'connection ended');
    });
    await expect(
      sendIMessageFormatted(
        db,
        uncertain.http,
        { chatGuid: CHAT_GUID, text: TEXT, textFormatting: FORMATTING },
        10_001,
        undefined,
        capability(),
      ),
    ).resolves.toMatchObject({ status: 'outcome-unknown' });
    expect(
      one(raw, 'SELECT send_state AS state, error FROM messages WHERE date_deleted IS NULL'),
    ).toEqual({ state: 'error', error: ClientErrorCode.formattedDeliveryUnconfirmed });
    const queued = one(raw, 'SELECT payload FROM outgoing_queue');
    expect(JSON.parse(String(queued.payload))).toMatchObject({
      imessageFormattedV1: true,
      textFormatting: FORMATTING,
    });
  });

  it('reports a connection change before dispatch as not sent, never "may have been delivered"', async () => {
    const transport = fakeHttp(async () => ({ guid: 'must-not-send', viaPrivateApi: true }));
    // The server connection changes after the optimistic row commits, before the network call.
    let connectionChanged = false;
    (transport.http as unknown as { isTransportCurrent: () => boolean }).isTransportCurrent =
      () => {
        if (raw.inTransaction) return true;
        const admitted =
          (raw.prepare('SELECT COUNT(*) AS c FROM outgoing_queue').get() as { c: number }).c > 0;
        if (admitted) connectionChanged = true;
        return !admitted;
      };

    await expect(
      sendIMessageFormatted(
        db,
        transport.http,
        { chatGuid: CHAT_GUID, text: TEXT, textFormatting: FORMATTING },
        10_000,
        undefined,
        capability(),
      ),
    ).resolves.toMatchObject({ status: 'rejected' });

    expect(connectionChanged).toBe(true);
    expect(transport.post).not.toHaveBeenCalled();
    expect(one(raw, 'SELECT COUNT(*) AS c FROM messages WHERE date_deleted IS NULL')).toEqual({
      c: 0,
    });
    expect(one(raw, 'SELECT COUNT(*) AS c FROM outgoing_queue')).toEqual({ c: 0 });
  });

  it('never manually or automatically replays a recovered formatted row as plain text', async () => {
    await insertOutgoingText(db, {
      tempGuid: 'temp-formatted-recovery',
      chatGuid: CHAT_GUID,
      text: TEXT,
      textFormatting: FORMATTING,
      oneShotFormatted: true,
      now: 1_000,
    });
    raw
      .prepare(
        `UPDATE messages SET send_state = 'error', error = ?
          WHERE guid = 'temp-formatted-recovery'`,
      )
      .run(ClientErrorCode.clientError);

    await expect(claimFailedOutgoingForRetry(db, 'temp-formatted-recovery')).resolves.toEqual({
      claim: 'unsendable',
    });

    raw
      .prepare(
        `UPDATE messages SET send_state = 'sending', error = 0
          WHERE guid = 'temp-formatted-recovery'`,
      )
      .run();
    raw
      .prepare(
        `UPDATE outgoing_queue SET created_at = 0, next_retry_at = 0
          WHERE temp_guid = 'temp-formatted-recovery'`,
      )
      .run();
    const transport = fakeHttp(async () => {
      throw new Error('a marked formatted message must never reach HTTP recovery');
    });
    await expect(
      runOutgoingQueue(
        db,
        transport.http,
        {
          fileExists: async () => false,
          upload: async () => {
            throw new Error('formatted recovery must never upload');
          },
        },
        2_000_000,
      ),
    ).resolves.toEqual({ eligible: 1, sent: 0 });

    expect(transport.post).not.toHaveBeenCalled();
    expect(one(raw, 'SELECT attempts FROM outgoing_queue').attempts).toBe(OUTGOING_MAX_ATTEMPTS);
    expect(
      one(
        raw,
        `SELECT send_state AS state, error, error_message AS detail
           FROM messages WHERE guid = 'temp-formatted-recovery'`,
      ),
    ).toEqual({
      state: 'error',
      error: ClientErrorCode.formattedDeliveryUnconfirmed,
      detail:
        'This formatted message may have been delivered. Check Messages before sending a new copy.',
    });
  });
});
