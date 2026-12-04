import { ServerInfo } from '@core/models';
import type { ChatHeaderRow } from '@db/repositories';
import { useChatCapabilities } from '@features/conversations/useChatCapabilities';
import { useSessionStore } from '@state/sessionStore';
import { resolveChatService } from '@utils';
import { act, renderHook } from '../support/renderWithTheme';

const GROUP = 'iMessage;+;chat-1234';
/** How macOS 26+ stores the same group. */
const ANY_GROUP = 'any;+;chat-1234';

const caps = (helper: boolean, extended: boolean) => ({
  capabilities: { imessage: { helper, files: false, extended } },
});
const HELPER_ONLY = caps(true, false);
/** The extended commands also make the server take group commands for any;+; groups. */
const EXTENDED = caps(true, true);

function groupHeader(overrides: Partial<ChatHeaderRow> = {}): ChatHeaderRow {
  return {
    id: 1,
    guid: ANY_GROUP,
    chatIdentifier: null,
    displayName: null,
    customName: null,
    customColor: null,
    muteType: null,
    style: 43,
    participantCount: 2,
    participantNames: '["Ann","Ben"]',
    participantAvatars: null,
    participantAddresses: 'ann@example.com|||ben@example.com',
    handleServices: 'iMessage,iMessage',
    ...overrides,
  };
}

async function capabilitiesFor(fields: Record<string, unknown>, row: ChatHeaderRow) {
  // Hooks rendered earlier in the same test are still mounted, so publish inside act.
  await act(async () => {
    useSessionStore.setState({ serverInfo: ServerInfo.parse({ version: '2.0.15', ...fields }) });
  });
  const { result } = await renderHook(() =>
    useChatCapabilities(row.guid, row, resolveChatService(row.guid, row.handleServices)),
  );
  return result.current;
}

afterEach(() => {
  useSessionStore.setState({ serverInfo: null });
});

describe('useChatCapabilities: @mentions and Delete from Mac in any;+; groups', () => {
  it('offers both in an any;+; group only while the extended commands are on', async () => {
    let result = await capabilitiesFor(HELPER_ONLY, groupHeader());
    expect(result.imessageMentionsAvailable).toBe(false);
    expect(result.mentionParticipants).toEqual([]);
    expect(result.imessageRemoteDeleteAvailable).toBe(false);

    result = await capabilitiesFor(EXTENDED, groupHeader());
    expect(result.imessageMentionsAvailable).toBe(true);
    expect(result.mentionParticipants).toEqual([
      { address: 'ann@example.com', label: 'Ann' },
      { address: 'ben@example.com', label: 'Ben' },
    ]);
    expect(result.imessageRemoteDeleteAvailable).toBe(true);
  });

  it('offers both in an iMessage;+; group whether or not the extended commands are on', async () => {
    for (const fields of [HELPER_ONLY, EXTENDED]) {
      const result = await capabilitiesFor(fields, groupHeader({ guid: GROUP }));
      expect(result.imessageMentionsAvailable).toBe(true);
      expect(result.imessageRemoteDeleteAvailable).toBe(true);
    }
  });

  it('still needs a connected helper and an all-iMessage member list', async () => {
    let result = await capabilitiesFor(caps(false, false), groupHeader({ guid: GROUP }));
    expect(result.imessageMentionsAvailable).toBe(false);
    expect(result.imessageRemoteDeleteAvailable).toBe(false);

    result = await capabilitiesFor(EXTENDED, groupHeader({ handleServices: 'iMessage,SMS' }));
    expect(result.imessageMentionsAvailable).toBe(false);
    expect(result.mentionParticipants).toEqual([]);
    expect(result.imessageRemoteDeleteAvailable).toBe(false);
  });
});
