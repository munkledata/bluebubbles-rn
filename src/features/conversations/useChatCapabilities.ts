import { useMemo } from 'react';
import {
  canSendRestoredIMessageAttachments,
  canSendRestoredIMessageSubject,
  restoredGroupCommandsAcceptAnyPrefix,
} from '@core/models/imessageRestoredFeatures';
import {
  imessageExtendedLive,
  imessageFilesLive,
  imessageHelperLive,
} from '@core/models/serverInfo';
import { currentRcsProviderEpoch, isCurrentRcsChatGuid } from '@core/rcs/providerIdentity';
import type { ChatHeaderRow } from '@db/repositories';
import { useSendAttachmentTextSupported, useSessionStore } from '@state/sessionStore';
import {
  isProvenIMessageGroupChat,
  isProvenOneToOneIMessageChat,
  participantList,
  type resolveChatService,
} from '@utils';

export interface MentionParticipant {
  address: string;
  label: string;
}

export interface ChatCapabilities {
  /** The server's current RCS provider owns this chat. */
  rcsAvailable: boolean;
  /**
   * New Message can start a chat: the server's current RCS provider, or text-only iMessage new
   * chat. Forward opens New Message, so it follows the inbox's New message button
   * (`ConversationListScreen`); New Message itself enforces each service's file and text limits.
   */
  newChatAvailable: boolean;
  serverInfoLoaded: boolean;
  /** RCS-only interactive features (reactions, typing, voice, attachments) for an RCS chat. */
  rcsInteractiveFeaturesAvailable: boolean;
  /** Send Contact: RCS, or an iMessage one-to-one chat or proven group whose server can send cards. */
  contactCardAvailable: boolean;
  /** Send Current Location: an iMessage one-to-one chat or proven group whose server can send it. */
  currentLocationAvailable: boolean;
  supportsSendAttachmentText: boolean;
  imessageAttachmentFeaturesAvailable: boolean;
  /** The live-tested one-to-one route: one JPEG, PNG or PDF up to 10 MiB. */
  imessageNarrowAttachmentsAvailable: boolean;
  /** FP-006 restored upload: one file of the wider allowlist, one-to-one or in a proven group. */
  imessageRestoredAttachmentsAvailable: boolean;
  imessagePdfFeaturesAvailable: boolean;
  imessageScheduledAttachmentsAvailable: boolean;
  imessageCaptionFeaturesAvailable: boolean;
  imessageReactionsAvailable: boolean;
  /** FP-006: emoji tapbacks wherever iMessage tapbacks are offered and the emoji switch is on. */
  imessageEmojiReactionsAvailable: boolean;
  /** FP-006: a tapback may target the message's one remaining part when its index is above 0. */
  imessagePartReactionsAvailable: boolean;
  repliesAvailable: boolean;
  /** FP-006: a reply may target the message's one remaining part when its index is above 0. */
  imessagePartRepliesAvailable: boolean;
  imessageEditsAvailable: boolean;
  imessageUnsendsAvailable: boolean;
  remoteDeleteAvailable: boolean;
  imessageEffectsAvailable: boolean;
  imessageFormattedAvailable: boolean;
  /** FP-006: a subject line on plain text, one-to-one or in a proven all-iMessage group. */
  imessageSubjectAvailable: boolean;
  imessageMentionsAvailable: boolean;
  /** Group members a mention can name; empty unless every member has a unique, clean address. */
  mentionParticipants: MentionParticipant[];
  imessageVoiceAvailable: boolean;
  typingFeaturesAvailable: boolean;
  voiceFeaturesAvailable: boolean;
  attachmentFeaturesAvailable: boolean;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

/**
 * What the open chat can do right now: which composer, message-action and attachment features the
 * chat screen offers.
 *
 * A server flag alone is not enough for an iMessage feature. The chat's own header, loaded for this
 * exact chat, must also prove an iMessage chat of the right shape: one-to-one for most features, a
 * group for mentions, either for Mac remote delete. FP-006 adds group tapbacks, replies, edits,
 * unsends and effects in a proven iMessage group (`iMessage;+;` or `any;+;`), each behind its own
 * group switch, plus emoji and part > 0 targets on top of an available tapback or reply; other
 * restored switches are ignored until the app can send them. All are false on older servers. RCS
 * features need the server's current RCS provider to own this chat. Every value follows the live
 * session and header, so a capability lost while the chat is open turns its feature off at the next
 * render.
 */
export function useChatCapabilities(
  guid: string,
  header: ChatHeaderRow | null | undefined,
  chatService: ReturnType<typeof resolveChatService>,
): ChatCapabilities {
  const rcsAvailable = useSessionStore((s) => isCurrentRcsChatGuid(s.serverInfo, guid));
  const newChatAvailable = useSessionStore(
    (s) => currentRcsProviderEpoch(s.serverInfo) !== null || imessageHelperLive(s.serverInfo),
  );
  const serverInfoLoaded = useSessionStore((s) => s.serverInfo != null);
  // The three live facts every iMessage feature here depends on; the chat's shape decides the rest.
  const helper = useSessionStore((s) => imessageHelperLive(s.serverInfo));
  const files = useSessionStore((s) => imessageFilesLive(s.serverInfo));
  const extended = useSessionStore((s) => imessageExtendedLive(s.serverInfo));
  const subjectSupported = useSessionStore((s) =>
    canSendRestoredIMessageSubject(s.serverInfo, guid),
  );
  // FP-006 part 2: one restored file per send (HEIC, video, GIF, documents, group pictures).
  const restoredAttachmentsSupported = useSessionStore((s) =>
    canSendRestoredIMessageAttachments(s.serverInfo, guid),
  );
  const supportsSendAttachmentText = useSendAttachmentTextSupported(chatService);

  // The header must be this chat's own row, so a recycled screen never borrows another chat's proof.
  const exactIMessageHeader = chatService === 'iMessage' && header?.guid === guid;
  const oneToOne = exactIMessageHeader && isProvenOneToOneIMessageChat(header);
  const group = exactIMessageHeader && isProvenIMessageGroupChat(header);
  // FP-006 commands resolve `any;+;` groups too, so only a feature whose restored switch is on uses
  // this wider proof; the participant set must still be explicitly all iMessage.
  const restoredGroup =
    exactIMessageHeader && isProvenIMessageGroupChat(header, { allowAnyGroupPrefix: true });
  // The server also takes mentions and Delete from Mac in an `any;+;` group while extended is on.
  const anyGroupPrefixAccepted = useSessionStore((s) =>
    restoredGroupCommandsAcceptAnyPrefix(s.serverInfo),
  );
  const narrowGroupTarget = anyGroupPrefixAccepted ? restoredGroup : group;
  const imessageReactionsAvailable = helper && (oneToOne || (extended && restoredGroup));
  const rcsInteractiveFeaturesAvailable = rcsAvailable && chatService === 'RCS';
  // An RCS chat threads a text reply to one whole message; iMessage needs the helper.
  const repliesAvailable =
    rcsInteractiveFeaturesAvailable || (helper && (oneToOne || (extended && restoredGroup)));

  const imessageNarrowAttachmentsAvailable = files && oneToOne;
  const imessageRestoredAttachmentsAvailable =
    restoredAttachmentsSupported && (oneToOne || restoredGroup);
  const imessageAttachmentFeaturesAvailable =
    imessageNarrowAttachmentsAvailable || imessageRestoredAttachmentsAvailable;
  const imessageMentionsAvailable = helper && narrowGroupTarget;
  const mentionParticipants = useMemo((): MentionParticipant[] => {
    if (!imessageMentionsAvailable || !header) return [];
    const names = participantList(header.participantNames);
    const addresses = (header.participantAddresses ?? '').split('|||');
    if (addresses.length !== header.participantCount || names.length !== header.participantCount) {
      return [];
    }
    const participants = addresses.map((address, index) => {
      const rawName = names[index]?.trim() ?? '';
      const label = rawName && !CONTROL_CHARACTERS.test(rawName) ? rawName : address;
      return { address, label };
    });
    const hasUniqueAddresses =
      new Set(participants.map((participant) => participant.address)).size === participants.length;
    return hasUniqueAddresses &&
      participants.every(
        (participant) =>
          participant.address.length > 0 &&
          participant.address === participant.address.trim() &&
          !CONTROL_CHARACTERS.test(participant.address) &&
          participant.label.length > 0,
      )
      ? participants
      : [];
  }, [header, imessageMentionsAvailable]);
  const imessageVoiceAvailable = files && oneToOne;
  // Contact and location cards: one-to-one, or a proven group while the extended commands are on.
  const imessageCardsAvailable = files && (oneToOne || (extended && restoredGroup));

  return {
    rcsAvailable,
    newChatAvailable,
    serverInfoLoaded,
    rcsInteractiveFeaturesAvailable,
    contactCardAvailable: rcsInteractiveFeaturesAvailable || imessageCardsAvailable,
    currentLocationAvailable: imessageCardsAvailable,
    supportsSendAttachmentText,
    imessageAttachmentFeaturesAvailable,
    imessageNarrowAttachmentsAvailable,
    imessageRestoredAttachmentsAvailable,
    imessagePdfFeaturesAvailable: imessageAttachmentFeaturesAvailable,
    imessageScheduledAttachmentsAvailable: imessageNarrowAttachmentsAvailable,
    // The restored route always takes a caption.
    imessageCaptionFeaturesAvailable:
      (imessageNarrowAttachmentsAvailable && supportsSendAttachmentText) ||
      imessageRestoredAttachmentsAvailable,
    imessageReactionsAvailable,
    imessageEmojiReactionsAvailable: imessageReactionsAvailable && extended,
    imessagePartReactionsAvailable: imessageReactionsAvailable && extended,
    repliesAvailable,
    imessagePartRepliesAvailable: repliesAvailable && extended,
    imessageEditsAvailable: helper && (oneToOne || (extended && restoredGroup)),
    imessageUnsendsAvailable: helper && (oneToOne || (extended && restoredGroup)),
    // An RCS message is deleted on the paired phone; an iMessage on the Mac, through the helper.
    remoteDeleteAvailable:
      rcsInteractiveFeaturesAvailable || (helper && (oneToOne || narrowGroupTarget)),
    imessageEffectsAvailable:
      helper && ((oneToOne && header?.participantCount === 1) || (extended && restoredGroup)),
    imessageFormattedAvailable: helper && (oneToOne || (extended && restoredGroup)),
    imessageSubjectAvailable: subjectSupported && (oneToOne || restoredGroup),
    imessageMentionsAvailable,
    mentionParticipants,
    imessageVoiceAvailable,
    typingFeaturesAvailable: rcsInteractiveFeaturesAvailable || (helper && oneToOne),
    // A proven group has no voice command; its recording is sent as an ordinary audio file.
    voiceFeaturesAvailable:
      rcsInteractiveFeaturesAvailable ||
      imessageVoiceAvailable ||
      (imessageRestoredAttachmentsAvailable && restoredGroup),
    attachmentFeaturesAvailable:
      rcsInteractiveFeaturesAvailable || imessageAttachmentFeaturesAvailable,
  };
}
