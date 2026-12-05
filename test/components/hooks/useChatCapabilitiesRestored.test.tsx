import { ServerInfo } from '@core/models';
import type { ChatHeaderRow } from '@db/repositories';
import { useChatCapabilities } from '@features/conversations/useChatCapabilities';
import { useSessionStore } from '@state/sessionStore';
import { resolveChatService } from '@utils';
import { act, renderHook } from '../support/renderWithTheme';

const ONE_TO_ONE = 'iMessage;-;+15550001111';
const GROUP = 'iMessage;+;chat-1234';
const ANY_GROUP = 'any;+;chat-1234';

const caps = (extended: boolean) => ({
  capabilities: { imessage: { helper: true, files: true, extended } },
});
const EXTENDED_OFF = caps(false);
const EXTENDED_ON = caps(true);

async function serverInfo(fields: Record<string, unknown>): Promise<void> {
  // Hooks rendered earlier in the same test are still mounted, so publish inside act.
  await act(async () => {
    useSessionStore.setState({ serverInfo: ServerInfo.parse({ version: '2.0.15', ...fields }) });
  });
}

function header(overrides: Partial<ChatHeaderRow> = {}): ChatHeaderRow {
  return {
    id: 1,
    guid: ONE_TO_ONE,
    chatIdentifier: null,
    displayName: null,
    customName: null,
    customColor: null,
    muteType: null,
    style: 45,
    participantCount: 1,
    participantNames: '["Ann"]',
    participantAvatars: null,
    participantAddresses: '+15550001111',
    handleServices: 'iMessage',
    ...overrides,
  };
}

const GROUP_HEADER = header({
  guid: GROUP,
  style: 43,
  participantCount: 2,
  participantNames: '["Ann","Ben"]',
  participantAddresses: 'ann@example.com|||ben@example.com',
  handleServices: 'iMessage,iMessage',
});

async function capabilitiesFor(guid: string, row: ChatHeaderRow | null) {
  const { result } = await renderHook(() =>
    useChatCapabilities(guid, row, resolveChatService(guid, row?.handleServices)),
  );
  return result.current;
}

afterEach(() => {
  useSessionStore.setState({ serverInfo: null });
});

const ANY_GROUP_HEADER = { ...GROUP_HEADER, guid: ANY_GROUP };
const SMS_GROUP_HEADER = { ...ANY_GROUP_HEADER, handleServices: 'iMessage,SMS' };

/** The group features the extended commands open: tapbacks, replies, edits, unsends, effects. */
const EXTENDED_GROUP_KEYS = [
  'imessageReactionsAvailable',
  'imessageEmojiReactionsAvailable',
  'imessagePartReactionsAvailable',
  'repliesAvailable',
  'imessagePartRepliesAvailable',
  'imessageEditsAvailable',
  'imessageUnsendsAvailable',
  'imessageEffectsAvailable',
  'imessageFormattedAvailable',
] as const;

/** Group contact and location cards, which also need file staging. */
const GROUP_CARD_KEYS = ['contactCardAvailable', 'currentLocationAvailable'] as const;

const GROUP_KEYS = [...EXTENDED_GROUP_KEYS, ...GROUP_CARD_KEYS] as const;

const GROUPS = [
  [GROUP, GROUP_HEADER],
  [ANY_GROUP, ANY_GROUP_HEADER],
] as const;

describe('useChatCapabilities extended iMessage commands', () => {
  it('keeps every group feature off while the extended commands are off', async () => {
    await serverInfo(EXTENDED_OFF);
    for (const [guid, row] of GROUPS) {
      const result = await capabilitiesFor(guid, row);
      for (const key of GROUP_KEYS) expect([key, result[key]]).toEqual([key, false]);
      // Without the extended commands the server takes group commands for iMessage;+; only.
      expect(result.imessageMentionsAvailable).toBe(guid === GROUP);
    }
  });

  it('opens the sendable group features in an iMessage;+; and any;+; group', async () => {
    await serverInfo(EXTENDED_ON);
    for (const [guid, row] of GROUPS) {
      const result = await capabilitiesFor(guid, row);
      for (const key of EXTENDED_GROUP_KEYS) expect([key, result[key]]).toEqual([key, true]);
      for (const key of GROUP_CARD_KEYS) expect([key, result[key]]).toEqual([key, true]);
      expect(result.imessageMentionsAvailable).toBe(true);
    }
  });

  it('keeps group contact and location cards off without file staging or in a mixed group', async () => {
    await serverInfo({
      capabilities: { imessage: { helper: true, files: false, extended: true } },
    });
    const noFiles = await capabilitiesFor(ANY_GROUP, ANY_GROUP_HEADER);
    for (const key of GROUP_CARD_KEYS) expect([key, noFiles[key]]).toEqual([key, false]);
    await serverInfo(EXTENDED_ON);
    const mixed = await capabilitiesFor(ANY_GROUP, SMS_GROUP_HEADER);
    for (const key of GROUP_CARD_KEYS) expect([key, mixed[key]]).toEqual([key, false]);
  });

  it('opens the wide file route one-to-one and in a proven group', async () => {
    const keys = [
      'imessageRestoredAttachmentsAvailable',
      'imessageAttachmentFeaturesAvailable',
      'attachmentFeaturesAvailable',
      'imessageCaptionFeaturesAvailable',
    ] as const;
    await serverInfo({
      capabilities: { imessage: { helper: true, files: false, extended: true } },
    });
    const cases: [string, ChatHeaderRow, boolean][] = [
      [ONE_TO_ONE, header(), true],
      [ANY_GROUP, ANY_GROUP_HEADER, true],
      [ANY_GROUP, SMS_GROUP_HEADER, false],
    ];
    for (const [guid, row, expected] of cases) {
      const result = await capabilitiesFor(guid, row);
      for (const key of keys) expect([guid, key, result[key]]).toEqual([guid, key, expected]);
      // The narrow route and scheduled files need usable file staging.
      expect(result.imessageNarrowAttachmentsAvailable).toBe(false);
      expect(result.imessageScheduledAttachmentsAvailable).toBe(false);
    }
  });

  it('offers recording in a proven group only while the wide file route is on', async () => {
    await serverInfo(EXTENDED_ON);
    expect((await capabilitiesFor(ANY_GROUP, ANY_GROUP_HEADER)).voiceFeaturesAvailable).toBe(true);
    expect((await capabilitiesFor(ANY_GROUP, SMS_GROUP_HEADER)).voiceFeaturesAvailable).toBe(false);
    await serverInfo(EXTENDED_OFF);
    const off = await capabilitiesFor(ANY_GROUP, ANY_GROUP_HEADER);
    expect(off.voiceFeaturesAvailable).toBe(false);
    expect(off.imessageVoiceAvailable).toBe(false);
  });

  it('never proves an any;+; group whose members are not all iMessage', async () => {
    await serverInfo(EXTENDED_ON);
    const result = await capabilitiesFor(ANY_GROUP, SMS_GROUP_HEADER);
    for (const key of GROUP_KEYS) expect([key, result[key]]).toEqual([key, false]);
    expect(result.imessageMentionsAvailable).toBe(false);
  });

  it('adds emoji and part tapbacks and part replies one-to-one', async () => {
    await serverInfo(EXTENDED_OFF);
    let result = await capabilitiesFor(ONE_TO_ONE, header());
    expect(result.imessageReactionsAvailable).toBe(true);
    expect(result.imessageEmojiReactionsAvailable).toBe(false);
    expect(result.imessagePartRepliesAvailable).toBe(false);
    await serverInfo(EXTENDED_ON);
    result = await capabilitiesFor(ONE_TO_ONE, header());
    expect(result.imessageEmojiReactionsAvailable).toBe(true);
    expect(result.imessagePartReactionsAvailable).toBe(true);
    expect(result.imessagePartRepliesAvailable).toBe(true);
  });

  it('offers nothing while the helper is disconnected or the server reports no capabilities', async () => {
    for (const fields of [
      {},
      { capabilities: { imessage: { helper: false, files: false, extended: false } } },
    ]) {
      await serverInfo(fields);
      for (const [guid, row] of [[ONE_TO_ONE, header()], ...GROUPS] as const) {
        const result = await capabilitiesFor(guid, row);
        for (const key of GROUP_KEYS) expect([key, result[key]]).toEqual([key, false]);
        expect(result.imessageAttachmentFeaturesAvailable).toBe(false);
        expect(result.typingFeaturesAvailable).toBe(false);
        expect(result.newChatAvailable).toBe(false);
      }
    }
  });
});

describe('useChatCapabilities subject line', () => {
  it.each([
    ['a one-to-one chat with the extended commands on', ONE_TO_ONE, header(), true, true],
    ['an any;+; all-iMessage group', ANY_GROUP, ANY_GROUP_HEADER, true, true],
    ['a group with an SMS member', ANY_GROUP, SMS_GROUP_HEADER, true, false],
    ['a one-to-one chat with the extended commands off', ONE_TO_ONE, header(), false, false],
  ])('offers a subject only where allowed: %s', async (_label, guid, row, on, expected) => {
    await serverInfo(on ? EXTENDED_ON : EXTENDED_OFF);
    const result = await capabilitiesFor(guid, row);
    expect(result.imessageSubjectAvailable).toBe(expected);
  });
});
