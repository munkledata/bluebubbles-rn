import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Share } from 'react-native';
import {
  IMESSAGE_UNSEND_WINDOW_MS,
  isAggregateRetractionTombstone,
  isExactMessagePartTopology,
} from '@core/messages/retraction';
import {
  parseMessagePartTopology,
  parseMessageSummaryInfo,
  type MessageSummaryInfo,
} from '@core/models';
import { parseReactionType, type ReactionBaseType } from '@core/reactions/reactionType';
import { parseRcsChatGuid, parseRcsMessageGuid } from '@core/rcs/providerIdentity';
import { bodyTextFromRuns, parseAttributedRuns } from '@core/richtext';
import { logger } from '@core/secure';
import { getDatabase } from '@db/database';
import { findChatsByParticipantAddresses, type MessagePreview } from '@db/repositories';
import type { NewChatService } from '@/services/chatActions';
import { saveAttachmentsToPhotos, shareAttachment } from '@/services/media';
import { attachmentCacheCoordinator } from '@/services/download/attachmentCacheCoordinator';
import { ReminderUnavailableError } from '@/services/notifications/reminderErrors';
import { scheduleMessageReminder } from '@/services/notifications/remindersService';
import { deleteMessageFromMac } from '@/services/remoteMessageDeleteUiService';
import {
  captureRealtimeDeliveryLease,
  type RealtimeDeliveryLease,
} from '@/services/realtime/deliveryCoordinator';
import { checkUnsend, discardMessage, react, unsend } from '@/services/send';
import { isPreDispatchOneShotRejection } from '@/services/send/sendOutcome';
import { useRcsMutationEnabled } from '@state/sessionStore';
import type { SelectedMessage } from '@ui';
import { pickReminderTime, reminderTimeLabel } from '@ui/conversations/pickReminderTime';
import {
  presentDiscardMessageFailure,
  presentDiscardMessageResult,
  presentSendIssue,
} from '@ui/conversations/sendNotices';
import { showDialog } from '@ui/dialog/dialogStore';
import { useTransportHealthStore } from '@state/transportHealthStore';
import { isDevServer } from '@utils/isDev';
import { isLocalFileUri, isRcsChatGuid, isUserFileAttachment, type BubbleRect } from '@utils';
import { devSendFakeReaction } from './devSeed';
import { stageForwardAttachmentHandoff } from './forwardAttachmentHandoff';
import { planDirectMessage } from './directMessagePlan';
import { buildForwardParams } from './forwardParams';
import {
  currentPartCount,
  imessageReactionPartIndex,
  pressedPartIndex,
  canTargetRcsReply,
  replyTargetPartIndex,
  type MessagePressTarget,
} from './messageActionEligibility';
import type { EnrichedMessage } from './useMessages';

function actionContentOf(msg: EnrichedMessage) {
  const bodyRuns = parseAttributedRuns(msg.attributedBody, msg.text);
  const bodyText = bodyTextFromRuns(bodyRuns);
  // Private Messages-extension payloads are not visible user attachments and therefore cannot own
  // a part in this aggregate action target. Keep exactly MessageBubble's filter, so every surface
  // targets the same parts.
  const visibleAttachments = (msg.attachments ?? []).filter(
    (attachment) =>
      !attachment.hideAttachment && isUserFileAttachment(attachment, msg.balloonBundleId),
  );
  const visibleAttachmentCount = visibleAttachments.length;
  return {
    bodyRuns,
    bodyText,
    visibleAttachments,
    visibleAttachmentCount,
  };
}

const IMESSAGE_EDIT_WINDOW_MS = 15 * 60_000;

function canEditExactPlainTextPartZero(msg: EnrichedMessage, now: number): boolean {
  const { bodyRuns, bodyText, visibleAttachmentCount } = actionContentOf(msg);
  const topology = parseMessagePartTopology(msg.messagePartTopology);
  const age = msg.dateCreated == null ? null : now - msg.dateCreated;
  return (
    msg.isFromMe === 1 &&
    msg.sendState === 'sent' &&
    !msg.guid.startsWith('temp-') &&
    !isAggregateRetractionTombstone(msg) &&
    msg.dateRetracted == null &&
    (msg.senderService == null || msg.senderService === 'iMessage') &&
    age != null &&
    age >= 0 &&
    age <= IMESSAGE_EDIT_WINDOW_MS &&
    bodyText.trim().length > 0 &&
    !bodyText.includes('\uFFFC') &&
    bodyRuns.every((run) => !run.attachment && !run.mention) &&
    !msg.subject?.trim() &&
    !msg.balloonBundleId &&
    // The Mac refuses to edit a message sent with an effect (device check, 0.1.75), as it does
    // for Unsend below; never offer an edit that can only come back "Edit Not Sent".
    !msg.expressiveSendStyleId &&
    visibleAttachmentCount === 0 &&
    msg.attachments.length === 0 &&
    !msg.hasAttachments &&
    isExactMessagePartTopology(topology) &&
    topology.currentParts.length === 1 &&
    topology.currentParts[0]?.index === 0 &&
    topology.currentParts[0]?.kind === 'text'
  );
}

function canUnsendExactPlainTextPartZero(msg: EnrichedMessage, now: number): boolean {
  const { bodyRuns, bodyText, visibleAttachmentCount } = actionContentOf(msg);
  const topology = parseMessagePartTopology(msg.messagePartTopology);
  const summary = parseMessageSummaryInfo(msg.messageSummaryInfo);
  const hasEditedPartHistory = Object.values(summary?.editedParts ?? {}).some(
    (revisions) => (revisions?.length ?? 0) > 0,
  );
  const age = msg.dateCreated == null ? null : now - msg.dateCreated;
  return (
    msg.isFromMe === 1 &&
    msg.sendState === 'sent' &&
    msg.isSent === 1 &&
    msg.error === 0 &&
    !msg.guid.startsWith('temp-') &&
    !isAggregateRetractionTombstone(msg) &&
    msg.dateRetracted == null &&
    msg.dateEdited == null &&
    !hasEditedPartHistory &&
    (msg.senderService == null || msg.senderService === 'iMessage') &&
    age != null &&
    age >= 0 &&
    age <= IMESSAGE_UNSEND_WINDOW_MS &&
    bodyText.trim().length > 0 &&
    !bodyText.includes('\uFFFC') &&
    bodyRuns.every((run) => !run.attachment && !run.mention) &&
    !msg.subject?.trim() &&
    !msg.balloonBundleId &&
    !msg.payloadData &&
    !msg.expressiveSendStyleId &&
    !msg.threadOriginatorGuid &&
    msg.threadOriginatorPart == null &&
    !msg.associatedMessageGuid &&
    !msg.associatedMessageType &&
    !msg.associatedMessageEmoji &&
    visibleAttachmentCount === 0 &&
    msg.attachments.length === 0 &&
    !msg.hasAttachments &&
    isExactMessagePartTopology(topology) &&
    topology.currentParts.length === 1 &&
    topology.currentParts[0]?.index === 0 &&
    topology.currentParts[0]?.kind === 'text'
  );
}

/** The words of the remote-delete confirmation and its outcomes, for the Mac and for the phone. */
const MAC_REMOTE_DELETE_COPY = {
  title: 'Delete from Mac?',
  body: 'Delete this whole message from Messages on your Mac? If Messages in iCloud is enabled, it may also be deleted from your other Apple devices. This does not unsend it for anyone else.',
  confirm: 'Delete from Mac',
  unavailable: 'This message can no longer be safely deleted from the Mac.',
  notDeletedTitle: 'Not Deleted from Mac',
  notDeleted: 'The message was not deleted from the Mac.',
  unknown:
    'Couldn’t confirm whether the message was deleted. Check Messages on your Mac before trying again.',
} as const;
const RCS_REMOTE_DELETE_COPY = {
  title: 'Delete from Phone?',
  body: 'Delete this whole message from Google Messages on your phone? This does not unsend it for anyone else.',
  confirm: 'Delete from Phone',
  unavailable: 'This message can no longer be safely deleted from the phone.',
  notDeletedTitle: 'Not Deleted from Phone',
  notDeleted: 'The message was not deleted from the phone.',
  unknown:
    'Couldn’t confirm whether the message was deleted. Check Google Messages on your phone before trying again.',
} as const;

/** Whole-message deletion needs stable server identity but deliberately does not inspect parts. */
function canRemoteDeleteWholeMessage(msg: EnrichedMessage): boolean {
  return (
    msg.guid.length > 0 &&
    msg.guid.trim() === msg.guid &&
    !msg.guid.startsWith('temp-') &&
    !isAggregateRetractionTombstone(msg) &&
    (msg.senderService == null || msg.senderService === 'iMessage')
  );
}

function replyPreviewOf(msg: EnrichedMessage, targetPartIndex: number): MessagePreview {
  const content = actionContentOf(msg);
  return {
    guid: msg.guid,
    text: content.bodyText || msg.text,
    subject: msg.subject,
    senderName: msg.senderName,
    isFromMe: msg.isFromMe,
    hasAttachments: msg.hasAttachments,
    attachmentDescription: msg.attachmentDescription,
    balloonBundleId: msg.balloonBundleId,
    partCount: msg.partCount,
    targetPartIndex,
    hasVisibleAttachments: content.visibleAttachmentCount > 0 ? 1 : 0,
    isRetracted: false,
  };
}

function retractionFingerprintOf(msg: EnrichedMessage): string {
  return JSON.stringify([
    msg.dateRetracted ?? null,
    msg.retractionState ?? null,
    msg.messagePartTopology ?? null,
    msg.messageSummaryInfo ?? null,
  ]);
}

export interface MessageActionsArgs {
  guid: string;
  /** The reactive message window — read through a ref by the stable callbacks. */
  messages: EnrichedMessage[];
  /** Account generation captured when the owning chat screen mounted. */
  accountLease?: RealtimeDeliveryLease;
  /** Proven existing one-to-one chat plus live narrow helper reaction capability. */
  imessageReactionsAvailable?: boolean;
  /** FP-006: emoji tapbacks in an iMessage chat whose tapbacks are available. */
  imessageEmojiReactionsAvailable?: boolean;
  /** FP-006: a tapback may target the message's one remaining part above part 0. */
  imessagePartReactionsAvailable?: boolean;
  /** Proven existing one-to-one chat plus live narrow helper reply capability. */
  repliesAvailable?: boolean;
  /** FP-006: a reply may target the message's one remaining part above part 0. */
  imessagePartRepliesAvailable?: boolean;
  /** Proven existing one-to-one chat plus live narrow helper edit capability. */
  imessageEditsAvailable?: boolean;
  /** Proven existing one-to-one chat plus live narrow helper unsend capability. */
  imessageUnsendsAvailable?: boolean;
  /** Proven existing one-to-one or group chat plus live whole-message remote-delete capability. */
  remoteDeleteAvailable?: boolean;
  /** Select one exact message-part-zero target for the composer. */
  setReplyTo?: (preview: MessagePreview | null) => void;
  /** Switch the existing composer into exact-part-zero edit mode. */
  setEditing?: (editing: { guid: string; text: string; partIndex: 0 } | null) => void;
  /** Re-read the loaded message window (e.g. after an unsend's result became unknown). */
  refreshMessages?: () => void;
  /** The screen's chat navigator, for "Message <name>" (never stacks one thread on another). */
  openChat?: (path: string) => void;
  /** "Message <name>": the group's service, pre-picked for a new one-to-one chat. */
  directMessageService?: NewChatService | null;
  /** The server can start a new chat (iMessage or RCS). */
  newChatAvailable?: boolean;
}

/**
 * The chat screen's message-action handlers: RCS reactions, local copy/share/save/forward/delete/
 * remind-later/details, and multi-select with its bulk actions.
 *
 * CONTRACT: `onLongPressMessage` and `onToggleSelect` are STABLE
 * (useCallback over refs/setters only) — they feed the memoized MessageList → MessageRow
 * chain, and a fresh closure per render would silently kill the row memoization.
 */
export function useMessageActions({
  guid,
  messages,
  accountLease,
  imessageReactionsAvailable = false,
  imessageEmojiReactionsAvailable = false,
  imessagePartReactionsAvailable = false,
  repliesAvailable = false,
  imessagePartRepliesAvailable = false,
  imessageEditsAvailable = false,
  imessageUnsendsAvailable = false,
  remoteDeleteAvailable = false,
  setReplyTo,
  setEditing,
  refreshMessages,
  openChat,
  directMessageService = null,
  newChatAvailable = false,
}: MessageActionsArgs) {
  const router = useRouter();
  const isDev = isDevServer;
  const rcsEnabled = useRcsMutationEnabled(guid);
  const [screenLease] = useState(() => accountLease ?? captureRealtimeDeliveryLease());
  const imessageReactionInFlight = useRef(false);
  const imessageUnsendInFlight = useRef(false);
  const imessageRemoteDeleteInFlight = useRef(false);
  const rcsProviderEpoch = parseRcsChatGuid(guid)?.providerEpoch ?? null;

  // Latest messages for the stable long-press callback (thread membership check).
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const [selected, setSelected] = useState<SelectedMessage | null>(null);

  const currentSelectedMessage = (): EnrichedMessage | null => {
    if (!selected) return null;
    const current = messagesRef.current.find((message) => message.guid === selected.guid);
    if (
      !current ||
      isAggregateRetractionTombstone(current) ||
      selected.sourceRetractionFingerprint !== retractionFingerprintOf(current)
    ) {
      return null;
    }
    return current;
  };

  // Whole-message remote delete: any confirmed message of the pairing in an RCS chat (deleted on the
  // phone), or a confirmed iMessage (deleted on the Mac).
  const canRemoteDelete = useCallback(
    (msg: EnrichedMessage): boolean =>
      isRcsChatGuid(guid)
        ? canTargetRcsReply(msg, rcsProviderEpoch)
        : canRemoteDeleteWholeMessage(msg),
    [guid, rcsProviderEpoch],
  );
  const remoteDeleteCopy = isRcsChatGuid(guid) ? RCS_REMOTE_DELETE_COPY : MAC_REMOTE_DELETE_COPY;

  // The part a reply to this message targets: part 0 of a whole RCS message, or the exact iMessage
  // part. Undefined when the message cannot be replied to.
  const replyPartOf = useCallback(
    (msg: EnrichedMessage, pressedPart?: number): number | undefined => {
      if (isRcsChatGuid(guid)) return canTargetRcsReply(msg, rcsProviderEpoch) ? 0 : undefined;
      return replyTargetPartIndex(msg, imessagePartRepliesAvailable, pressedPart);
    },
    [guid, imessagePartRepliesAvailable, rcsProviderEpoch],
  );

  // Long-press a bubble → open the local-action menu (plus RCS reactions). Stable so the
  // memoized message rows aren't re-rendered by a fresh closure each render.
  const onLongPressMessage = useCallback(
    (msg: EnrichedMessage, rect: BubbleRect, target?: MessagePressTarget): void => {
      if (isAggregateRetractionTombstone(msg)) return;
      const { bodyText, visibleAttachments, visibleAttachmentCount } = actionContentOf(msg);
      // The photo or text the press landed on, so a several-part message's tapback and reply go
      // to that exact part. Undefined keeps the whole-message rules.
      const pressedPart = pressedPartIndex(msg, target);
      const rcsReaction =
        rcsEnabled &&
        rcsProviderEpoch !== null &&
        parseRcsMessageGuid(msg.guid)?.providerEpoch === rcsProviderEpoch;
      const imessageReactionPart =
        imessageReactionsAvailable && !isRcsChatGuid(guid)
          ? imessageReactionPartIndex(msg, imessagePartReactionsAvailable, pressedPart)
          : undefined;
      const imessageReaction = imessageReactionPart !== undefined;
      const replyPartIndex = repliesAvailable ? replyPartOf(msg, pressedPart) : undefined;
      // On a message with several parts only this part's own tapbacks count as yours here, so
      // choosing one again removes it from the part that actually has it.
      const onTargetPart = (reaction: EnrichedMessage['reactions'][number]): boolean =>
        !imessageReaction ||
        currentPartCount(msg) <= 1 ||
        reaction.targetPart === imessageReactionPart;
      const imessageEdit = imessageEditsAvailable && canEditExactPlainTextPartZero(msg, Date.now());
      const imessageUnsend =
        imessageUnsendsAvailable && canUnsendExactPlainTextPartZero(msg, Date.now());
      const imessageRemoteDelete = remoteDeleteAvailable && canRemoteDelete(msg);
      const canReact = rcsReaction || imessageReaction;
      const mine = canReact
        ? msg.reactions
            .filter((r) => r.isFromMe && r.baseType !== 'emoji' && onTargetPart(r))
            .map((r) => r.baseType)
            .filter((t): t is ReactionBaseType => !!parseReactionType(t))
        : [];
      const emojiReactions = rcsReaction || (imessageReaction && imessageEmojiReactionsAvailable);
      const myEmojis = emojiReactions
        ? msg.reactions
            .filter((r) => r.isFromMe && r.baseType === 'emoji' && !!r.emoji && onTargetPart(r))
            .map((r) => r.emoji as string)
        : [];
      setSelected({
        guid: msg.guid,
        text: msg.text,
        bodyText,
        subject: msg.subject,
        balloonBundleId: msg.balloonBundleId,
        hasAttachments: msg.hasAttachments,
        // A balloon payload is private extension data even when a lean notification omitted the
        // attachment's hide flag; an iMessage app's real photos count like any other.
        hasVisibleAttachments: visibleAttachmentCount > 0 ? 1 : 0,
        attachmentDescription: msg.attachmentDescription,
        isFromMe: msg.isFromMe === 1,
        senderName: msg.senderName,
        senderAddress: msg.senderAddress,
        mine,
        myEmojis,
        canReact,
        canUseEmojiReactions: emojiReactions,
        replyPartIndex,
        pressedPartIndex: pressedPart,
        editPartIndex: imessageEdit ? 0 : undefined,
        unsendPartIndex: imessageUnsend ? 0 : undefined,
        canRemoteDeleteFromMac: imessageRemoteDelete,
        dateCreated: msg.dateCreated,
        // For the "Details" sheet: delivery/read/edit timestamps + this message's own service.
        dateDelivered: msg.dateDelivered,
        dateRead: msg.dateRead,
        dateEdited: msg.dateEdited,
        senderService: msg.senderService,
        isRetracted: isAggregateRetractionTombstone(msg),
        sourceRetractionFingerprint: retractionFingerprintOf(msg),
        // Read-only history remains useful independently of the narrow outgoing edit command.
        isEdited: !!msg.dateEdited,
        messageSummaryInfo: parseMessageSummaryInfo(msg.messageSummaryInfo),
        isTemp: msg.guid.startsWith('temp-'),
        sendState: msg.sendState,
        // Keep private Messages-extension payload blobs out of Share/Save/Forward as well as the
        // bubble. A lean notification can report hideAttachment=0, so on an iMessage app message
        // only real typed files (never Apple's payload file) are offered.
        attachments: visibleAttachments.map((a) => ({
          guid: a.guid,
          localPath: a.localPath,
          mimeType: a.mimeType,
        })),
        inThread:
          !!msg.threadOriginatorGuid ||
          messagesRef.current.some((candidate) => candidate.threadOriginatorGuid === msg.guid),
        threadOriginatorGuid: msg.threadOriginatorGuid,
        // The pressed bubble's on-screen rectangle → the overlay floats the tapback bar + menu
        // around it (iMessage-style). Absent → the overlay falls back to a centered sheet.
        anchorRect: rect,
      });
    },
    [
      canRemoteDelete,
      guid,
      imessageEditsAvailable,
      imessageEmojiReactionsAvailable,
      imessagePartReactionsAvailable,
      imessageReactionsAvailable,
      replyPartOf,
      repliesAvailable,
      remoteDeleteAvailable,
      imessageUnsendsAvailable,
      rcsEnabled,
      rcsProviderEpoch,
    ],
  );

  const onSwipeReply = useCallback(
    (msg: EnrichedMessage): void => {
      if (!repliesAvailable || !setReplyTo) return;
      const partIndex = replyPartOf(msg);
      if (partIndex === undefined) return;
      setReplyTo(replyPreviewOf(msg, partIndex));
    },
    [repliesAvailable, replyPartOf, setReplyTo],
  );

  const onReplyToSelected = (): void => {
    const current = currentSelectedMessage();
    if (
      !repliesAvailable ||
      !setReplyTo ||
      selected?.replyPartIndex === undefined ||
      !current ||
      replyPartOf(current, selected.pressedPartIndex) !== selected.replyPartIndex
    ) {
      return;
    }
    setReplyTo(replyPreviewOf(current, selected.replyPartIndex));
  };

  const onEditSelected = (): void => {
    const current = currentSelectedMessage();
    if (
      !imessageEditsAvailable ||
      !setEditing ||
      selected?.editPartIndex !== 0 ||
      !current ||
      !canEditExactPlainTextPartZero(current, Date.now())
    ) {
      return;
    }
    const bodyText = actionContentOf(current).bodyText;
    setReplyTo?.(null);
    setEditing({ guid: current.guid, text: bodyText, partIndex: 0 });
  };

  const onUnsendSelected = (): void => {
    const initial = currentSelectedMessage();
    if (
      !imessageUnsendsAvailable ||
      selected?.unsendPartIndex !== 0 ||
      !initial ||
      !canUnsendExactPlainTextPartZero(initial, Date.now())
    ) {
      return;
    }
    const targetGuid = initial.guid;
    // A request that can't leave the phone unsends nothing, yet afterwards it looks the same as a
    // lost answer and would leave the message hidden as "unsent" for good. Refuse it up front.
    if (useTransportHealthStore.getState().network === 'offline') {
      showDialog(
        'You’re Offline',
        'Unsending needs a connection to your Mac. Try again when you’re online.',
      );
      return;
    }
    showDialog(
      'Unsend message?',
      'This retracts the message for everyone. You can still delete your local copy separately.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unsend',
          style: 'destructive',
          onPress: () => {
            if (imessageUnsendInFlight.current) return;
            const current = messagesRef.current.find((message) => message.guid === targetGuid);
            if (
              !imessageUnsendsAvailable ||
              !current ||
              !canUnsendExactPlainTextPartZero(current, Date.now())
            ) {
              showDialog('Unsend Unavailable', 'This message can no longer be safely unsent.');
              return;
            }
            imessageUnsendInFlight.current = true;
            void unsend({ messageGuid: current.guid, chatGuid: guid, partIndex: 0 }, screenLease)
              .then((result) => {
                if (!screenLease.isCurrent()) return;
                if (result == null || result.status === 'rejected') {
                  showDialog('Unsend Not Sent', 'The message was not retracted.');
                } else if (result.status === 'outcome-unknown') {
                  // The "not confirmed" note lives outside the message row; re-read the window.
                  refreshMessages?.();
                  showDialog(
                    'Unsend Not Confirmed',
                    'It may have been retracted. Check the conversation before taking any further action.',
                  );
                }
              })
              .catch(() => {
                if (!screenLease.isCurrent()) return;
                refreshMessages?.();
                showDialog(
                  'Unsend Not Confirmed',
                  'Couldn’t confirm whether the message was retracted. Check the conversation before taking any further action.',
                );
              })
              .finally(() => {
                imessageUnsendInFlight.current = false;
              });
          },
        },
      ],
    );
  };

  // Tapping "Unsend not confirmed": ask the Mac and finish the unsend either way.
  const onCheckUnsend = useCallback(
    (msg: EnrichedMessage): void => {
      if (imessageUnsendInFlight.current || !screenLease.isCurrent()) return;
      if (useTransportHealthStore.getState().network === 'offline') {
        showDialog(
          'You’re Offline',
          'Checking an unsend needs a connection to your Mac. Try again when you’re online.',
        );
        return;
      }
      const stillUnconfirmed = (): void => {
        showDialog(
          'Still Not Confirmed',
          'Gator couldn’t confirm the unsend with your Mac yet. Try again later.',
        );
      };
      imessageUnsendInFlight.current = true;
      void checkUnsend({ messageGuid: msg.guid, chatGuid: guid }, screenLease)
        .then((result) => {
          if (!screenLease.isCurrent()) return;
          refreshMessages?.();
          if (result?.status === 'restored') {
            showDialog(
              'Message Not Unsent',
              'Your Mac never unsent this message and it can no longer be unsent, so it’s shown again.',
            );
          } else if (result == null || result.status === 'outcome-unknown') {
            stillUnconfirmed();
          }
        })
        .catch(() => {
          if (!screenLease.isCurrent()) return;
          refreshMessages?.();
          stillUnconfirmed();
        })
        .finally(() => {
          imessageUnsendInFlight.current = false;
        });
    },
    [guid, refreshMessages, screenLease],
  );

  const onRemoteDeleteSelected = (): void => {
    const initial = currentSelectedMessage();
    if (
      !remoteDeleteAvailable ||
      selected?.canRemoteDeleteFromMac !== true ||
      !initial ||
      !canRemoteDelete(initial)
    ) {
      return;
    }
    const targetGuid = initial.guid;
    showDialog(remoteDeleteCopy.title, remoteDeleteCopy.body, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: remoteDeleteCopy.confirm,
        style: 'destructive',
        onPress: () => {
          if (imessageRemoteDeleteInFlight.current) return;
          const current = messagesRef.current.find((message) => message.guid === targetGuid);
          if (!current || !canRemoteDelete(current)) {
            showDialog('Remote Delete Unavailable', remoteDeleteCopy.unavailable);
            return;
          }
          imessageRemoteDeleteInFlight.current = true;
          void deleteMessageFromMac({ messageGuid: current.guid, chatGuid: guid }, screenLease)
            .then((result) => {
              if (!screenLease.isCurrent()) return;
              if (result == null || result.status === 'rejected') {
                showDialog(remoteDeleteCopy.notDeletedTitle, remoteDeleteCopy.notDeleted);
              } else if (result.status === 'outcome-unknown') {
                showDialog('Deletion Not Confirmed', remoteDeleteCopy.unknown);
              }
            })
            .catch(() => {
              if (!screenLease.isCurrent()) return;
              showDialog('Deletion Not Confirmed', remoteDeleteCopy.unknown);
            })
            .finally(() => {
              imessageRemoteDeleteInFlight.current = false;
            });
        },
      },
    ]);
  };

  // Read-only received-message affordances do not depend on the retired helper send path.
  const [threadFor, setThreadFor] = useState<string | null>(null);
  const onViewThreadSelected = (): void => {
    if (!currentSelectedMessage() || !selected) return;
    setThreadFor(selected.threadOriginatorGuid ?? selected.guid);
  };

  const [editHistory, setEditHistory] = useState<{ info: MessageSummaryInfo | null } | null>(null);
  const onViewEditHistorySelected = (): void => {
    const current = currentSelectedMessage();
    if (!current) return;
    setEditHistory({ info: parseMessageSummaryInfo(current.messageSummaryInfo) });
  };

  // "Details": the read-only message-info sheet. Presence of `details` is the open signal (null =
  // closed); the value is the current selection, so no fetch is needed.
  const [details, setDetails] = useState<SelectedMessage | null>(null);
  const onDetailsSelected = (): void => {
    if (currentSelectedMessage() && selected) setDetails(selected);
  };

  // "Select Text": the message's text (the same text Copy takes) in a sheet where any part of it
  // can be selected. It keeps the message's retraction proof, so an unsend or edit arriving while
  // it is open closes it rather than leaving old text on screen.
  const [textSelection, setTextSelection] = useState<{
    guid: string;
    text: string;
    fingerprint: string;
  } | null>(null);
  const onSelectTextSelected = (): void => {
    const current = currentSelectedMessage();
    if (!current) return;
    const text = actionContentOf(current).bodyText || current.text;
    if (!text?.trim()) return;
    setTextSelection({ guid: current.guid, text, fingerprint: retractionFingerprintOf(current) });
  };
  useEffect(() => {
    if (!textSelection) return;
    const current = messages.find((message) => message.guid === textSelection.guid);
    if (
      current &&
      !isAggregateRetractionTombstone(current) &&
      retractionFingerprintOf(current) === textSelection.fingerprint
    ) {
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTextSelection(null);
  }, [messages, textSelection]);

  // Multi-select mode: null = off; a Set of selected guids while active. Entered from the
  // long-press menu's "Select" (seeded with that message); exited via Done or after a bulk action.
  const [selectedGuids, setSelectedGuids] = useState<Set<string> | null>(null);

  // A retraction can arrive while an action, history, or details sheet is open. Those surfaces
  // contain snapshots, so retire them as soon as the reactive DB row changes its retraction proof.
  useEffect(() => {
    if (!selected) return;
    const current = messages.find((message) => message.guid === selected.guid);
    if (
      current &&
      !isAggregateRetractionTombstone(current) &&
      selected.sourceRetractionFingerprint === retractionFingerprintOf(current)
    ) {
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelected(null);
    setEditHistory(null);
    setDetails(null);
  }, [messages, selected]);

  useEffect(() => {
    if (selectedGuids == null) return;
    const visibleGuids = new Set(
      messages
        .filter((message) => !isAggregateRetractionTombstone(message))
        .map((message) => message.guid),
    );
    const next = new Set([...selectedGuids].filter((messageGuid) => visibleGuids.has(messageGuid)));
    if (next.size === selectedGuids.size) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedGuids(next.size > 0 ? next : null);
  }, [messages, selectedGuids]);
  const onEnterSelect = (): void => {
    if (currentSelectedMessage() && selected) setSelectedGuids(new Set([selected.guid]));
  };
  const onToggleSelect = useCallback((msg: EnrichedMessage): void => {
    if (isAggregateRetractionTombstone(msg)) return;
    setSelectedGuids((cur) => {
      if (cur == null) return cur;
      const next = new Set(cur);
      if (next.has(msg.guid)) next.delete(msg.guid);
      else next.add(msg.guid);
      return next;
    });
  }, []);
  const onBulkCopy = (): void => {
    const set = selectedGuids;
    if (!set || set.size === 0) return;
    // Chronological order (messages is newest-first) so the copied text reads top-down.
    const texts = [...messagesRef.current]
      .reverse()
      .filter((m) => set.has(m.guid) && !isAggregateRetractionTombstone(m) && !!m.text?.trim())
      .map((m) => m.text!.trim());
    if (texts.length > 0) void Clipboard.setStringAsync(texts.join('\n'));
    setSelectedGuids(null);
  };
  const onBulkDelete = (): void => {
    const set = selectedGuids;
    if (!set || set.size === 0) return;
    showDialog(
      `Delete ${set.size} ${set.size === 1 ? 'message' : 'messages'}?`,
      'This removes them from this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            // One timestamp for the whole selection so a bulk delete tombstones as one act.
            const now = Date.now();
            // SEQUENTIALLY, and that await is load-bearing. `discardMessage` opens a write
            // TRANSACTION, and the transaction queue slot is claimed SYNCHRONOUSLY — so N
            // unawaited calls claim all N slots in loop order before any of them runs, and each
            // chain's later plain writes (the tombstone + the chat sort-key recompute) are then
            // issued while the NEXT message's transaction is open and silently join it. Every
            // tombstone but the last would be durable only because a sibling happened to commit,
            // and one rollback would take the previous message's deletion with it — invisibly,
            // since nothing awaits these. Awaiting means chain i is finished before chain i+1
            // even constructs its transaction.
            //
            // discardMessage, not the raw tombstone: a selection can include an optimistic row
            // whose POST is still in flight, and that one also has to take its retry ladder with
            // it or the queue re-POSTs the message the user just deleted.
            void (async () => {
              // One failure must not silently stop the rest; report every failure once at the end.
              let failed = 0;
              for (const g of set) {
                try {
                  const result = await discardMessage(g, now, screenLease);
                  if (screenLease.isCurrent()) presentDiscardMessageResult(result);
                } catch (error) {
                  failed += 1;
                  logger.warn('[chat] message delete failed', error);
                }
              }
              if (failed > 0 && screenLease.isCurrent()) presentDiscardMessageFailure(failed);
            })();
            setSelectedGuids(null);
          },
        },
      ],
    );
  };

  const onCancelSelected = (): void => {
    if (!selected) return;
    const g = selected.guid;
    const sending = selected.sendState === 'sending';
    showDialog(
      sending ? 'Cancel sending?' : 'Remove message?',
      sending
        ? 'Stop sending this message and remove it.'
        : 'Remove this unsent message from the conversation.',
      [
        { text: 'Keep', style: 'cancel' },
        {
          // discardMessage, NOT the optimistic-only cancel. `selected` is frozen at long-press and
          // never re-derived, so by the time the user has read the menu and confirmed the dialog
          // (seconds) the send may have completed — promoted to its real guid, or flipped to 'sent'
          // keeping the temp guid on the RCS/AppleScript paths. The optimistic-only write then
          // matches nothing, and its boolean is discarded: the dialog closes and the destructive
          // action the user asked for silently does nothing, with Delete deliberately hidden from
          // this menu as the alternative. discardMessage falls through to the tombstone for
          // anything its guarded first step does not own, so the message is removed either way.
          text: sending ? 'Cancel Sending' : 'Remove',
          style: 'destructive',
          onPress: () => {
            void discardMessage(g, Date.now(), screenLease).then(
              (result) => {
                if (screenLease.isCurrent()) presentDiscardMessageResult(result);
              },
              (error: unknown) => {
                if (!screenLease.isCurrent()) return;
                logger.warn('[chat] message remove failed', error);
                presentDiscardMessageFailure();
              },
            );
          },
        },
      ],
    );
  };

  // Send (or remove) a tapback on `current`, re-checking the pressed part against the live
  // message. Shared by the long-press menu and double-tap ♥.
  const sendReactionTo = (
    current: EnrichedMessage | null,
    pressedPart: number | undefined,
    reaction: string,
    emoji?: string,
  ): void => {
    const parsed = parseReactionType(reaction);
    const rcsReaction =
      rcsEnabled &&
      rcsProviderEpoch !== null &&
      parseRcsMessageGuid(current?.guid)?.providerEpoch === rcsProviderEpoch;
    // Re-check the part chosen at long-press against the live message: it may have changed since.
    const imessagePartIndex =
      current != null
        ? imessageReactionPartIndex(current, imessagePartReactionsAvailable, pressedPart)
        : undefined;
    // An emoji tapback is an iMessage option only while the restored emoji switch is on.
    const imessageEmoji = parsed?.baseType === 'emoji' || emoji !== undefined;
    const imessageReaction =
      imessageReactionsAvailable &&
      current != null &&
      !isRcsChatGuid(guid) &&
      imessagePartIndex !== undefined &&
      (imessageEmoji
        ? imessageEmojiReactionsAvailable && parsed?.baseType === 'emoji' && emoji !== undefined
        : emoji === undefined);
    if (!current || !parsed || (!rcsReaction && !imessageReaction)) {
      return;
    }
    if (imessageReaction && imessageReactionInFlight.current) return;
    const { bodyText } = actionContentOf(current);
    const partIndex = imessageReaction && imessagePartIndex !== undefined ? imessagePartIndex : 0;
    const args = {
      chatGuid: guid,
      targetGuid: current.guid,
      reaction,
      emoji,
      partIndex,
      selectedMessageText: bodyText || current.text || '',
    };
    if (isDev() && rcsReaction)
      void devSendFakeReaction(guid, current.guid, reaction, emoji, partIndex, screenLease);
    else {
      if (imessageReaction) imessageReactionInFlight.current = true;
      void react(args, screenLease, presentSendIssue)
        .catch((error: unknown) => {
          if (!screenLease.isCurrent()) return;
          // Only a typed server refusal proves nothing was sent; any other iMessage failure may
          // have reached Messages, so it is reported as unconfirmed and never sent again.
          if (imessageReaction && isPreDispatchOneShotRejection(error)) {
            showDialog('Reaction not sent', 'The server refused this reaction. It was not sent.');
            return;
          }
          showDialog(
            'Reaction not confirmed',
            imessageReaction
              ? 'It may have sent. Check the conversation before trying again.'
              : 'Couldn’t send this reaction.',
          );
        })
        .finally(() => {
          if (imessageReaction) imessageReactionInFlight.current = false;
        });
    }
  };

  const onReact = (reaction: string, emoji?: string): void =>
    sendReactionTo(currentSelectedMessage(), selected?.pressedPartIndex, reaction, emoji);

  // Double-tap ♥: love the tapped part, or take your ♥ back when it is already there. It reads the
  // live message, so the toggle follows what the chat shows now; a message that can't take a
  // tapback (still sending, unsent, another RCS provider) is left alone by sendReactionTo.
  const toggleLoveRef = useRef<(msg: EnrichedMessage, target: MessagePressTarget) => void>(
    () => undefined,
  );
  toggleLoveRef.current = (msg, target) => {
    const current = messagesRef.current.find((message) => message.guid === msg.guid);
    if (!current || isAggregateRetractionTombstone(current) || current.guid.startsWith('temp-')) {
      return;
    }
    const pressedPart = pressedPartIndex(current, target);
    const imessagePart =
      imessageReactionsAvailable && !isRcsChatGuid(guid)
        ? imessageReactionPartIndex(current, imessagePartReactionsAvailable, pressedPart)
        : undefined;
    // The same "is it yours on this part" rule the long-press menu uses for its toggles.
    const loved = current.reactions.some(
      (reaction) =>
        reaction.isFromMe &&
        reaction.baseType === 'love' &&
        (imessagePart === undefined ||
          currentPartCount(current) <= 1 ||
          reaction.targetPart === imessagePart),
    );
    sendReactionTo(current, pressedPart, loved ? '-love' : 'love');
  };
  // Stable for the memoized MessageList → MessageRow chain (the ref always holds the latest rules).
  const onDoubleTapMessage = useCallback(
    (msg: EnrichedMessage, target: MessagePressTarget): void => toggleLoveRef.current(msg, target),
    [],
  );

  const onCopySelected = (): void => {
    const current = currentSelectedMessage();
    if (!current) return;
    const text = actionContentOf(current).bodyText || current.text;
    if (text) void Clipboard.setStringAsync(text);
  };

  // Share a message to another app via the OS share sheet: prefer a downloaded attachment file
  // (expo-sharing), else the message text (RN Share). An undownloaded attachment prompts to open
  // it first (which triggers the download).
  const onShareSelected = (): void => {
    void (async () => {
      const current = currentSelectedMessage();
      if (!current || !screenLease.isCurrent()) return;
      const content = actionContentOf(current);
      const att = content.visibleAttachments.find((a) => isLocalFileUri(a.localPath));
      if (att?.localPath) {
        const res = await shareAttachment(att.localPath, att.mimeType, screenLease.isCurrent);
        if (!screenLease.isCurrent()) return;
        if (res.ok) return;
        // Report it and STOP. The two tempting fall-throughs are both wrong here: the notice below
        // blames a missing download (the file was there), and sharing `sel.text` would quietly send
        // a captioned photo's CAPTION to whichever app the user picked, when they asked to share
        // the picture. The text fallback stays for its original case — no downloaded attachment.
        showDialog(
          'Share',
          res.reason === 'unavailable'
            ? 'Sharing isn’t available on this device.'
            : 'Couldn’t open the share sheet for this attachment.',
        );
        return;
      }
      try {
        const text = content.bodyText || current.text;
        if (text) await Share.share({ message: text });
        else showDialog('Share', 'Open the attachment first to download it, then Share again.');
      } catch {
        // user cancelled the share sheet — no-op
      }
    })();
  };

  // Delete a message from the local device (parity with the old app's local Delete). The reactive
  // query drops it from the list. It is a TOMBSTONE, not a row removal (deleteMessageLocal): the
  // server still has the message, and ensureChatSynced re-pages this chat on every open — a hard
  // delete would be undone the very next time the thread is opened, not by some later full re-sync.
  const onDeleteSelected = (): void => {
    if (!selected) return;
    const g = selected.guid;
    showDialog('Delete message?', 'This removes it from this device.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void discardMessage(g, Date.now(), screenLease).then(
            (result) => {
              if (screenLease.isCurrent()) presentDiscardMessageResult(result);
            },
            (error: unknown) => {
              if (!screenLease.isCurrent()) return;
              logger.warn('[chat] message delete failed', error);
              presentDiscardMessageFailure();
            },
          );
        },
      },
    ]);
  };

  // Forward: open the new-message composer pre-filled with this message's text and/or its
  // DOWNLOADED attachments (staged behind a one-time nonce; no file path enters the public route).
  // An attachment-only message with nothing downloaded gets the existing-style "download first"
  // notice — forwarding never triggers a download.
  const onForwardSelected = (): void => {
    const current = currentSelectedMessage();
    if (!current) return;
    const content = actionContentOf(current);
    const plan = buildForwardParams(
      {
        text: content.bodyText || current.text,
        attachments: content.visibleAttachments.map((attachment) => ({
          guid: attachment.guid,
          localPath: attachment.localPath,
          mimeType: attachment.mimeType,
        })),
      },
      (attachments) =>
        stageForwardAttachmentHandoff({
          nonce: Crypto.randomUUID(),
          attachments,
          isCurrent: screenLease.isCurrent,
          protectPath: (path) => attachmentCacheCoordinator.protect(path),
        }),
    );
    if (plan.kind === 'notice') showDialog('Forward', plan.message);
    else if (plan.kind === 'navigate') router.push({ pathname: '/new-chat', params: plan.params });
  };

  // "Message <name>" on a group message. The sender's existing one-to-one iMessage chat opens
  // directly. Otherwise the new-message screen opens with the sender filled in and the group's
  // service pre-picked, and nothing is sent until the person taps Start. An RCS one-to-one is found
  // by the server when that first message starts the chat.
  const onMessageSenderSelected = (): void => {
    const current = currentSelectedMessage();
    const address = current && current.isFromMe !== 1 ? (current.senderAddress?.trim() ?? '') : '';
    if (!address || !screenLease.isCurrent()) return;
    void (async () => {
      let existingChatGuid: string | null = null;
      if (directMessageService === 'iMessage') {
        try {
          const matches = await findChatsByParticipantAddresses(
            getDatabase(),
            [address],
            'iMessage',
          );
          existingChatGuid = matches[0]?.guid ?? null;
        } catch {
          // Only a shortcut: the new-message screen finds the same chat itself. No address logged.
          logger.warn('message sender: looking up the one-to-one chat failed');
        }
      }
      if (!screenLease.isCurrent()) return;
      const plan = planDirectMessage({
        address,
        service: directMessageService,
        existingChatGuid,
        newChatAvailable,
      });
      if (plan.kind === 'open') openChat?.(plan.path);
      else if (plan.kind === 'compose') router.push({ pathname: '/new-chat', params: plan.params });
      else showDialog('Message', plan.message);
    })();
  };

  // Save the message's attachment(s) to the device gallery. Saves any already-downloaded local
  // file; if none is downloaded yet, tells the user to open it first (which triggers the download).
  const onSaveSelected = (): void => {
    const current = currentSelectedMessage();
    const atts = current ? actionContentOf(current).visibleAttachments : [];
    if (atts.length === 0 || !screenLease.isCurrent()) return;
    void (async () => {
      const res = await saveAttachmentsToPhotos(
        atts.map((a) => a.localPath),
        screenLease.isCurrent,
      );
      if (!screenLease.isCurrent()) return;
      if (res.status === 'denied') {
        showDialog('Save', 'Photos permission is required to save attachments.');
      } else if (res.status === 'error') {
        showDialog('Save', 'Couldn’t save the attachment.');
      } else {
        showDialog(
          'Save',
          res.status === 'saved'
            ? `Saved ${res.saved} ${res.saved === 1 ? 'item' : 'items'} to Photos.`
            : 'Open the attachment first to download it, then try Save again.',
        );
      }
    })();
  };

  const onRemindLater = (): void => {
    if (!currentSelectedMessage()) return;
    void (async () => {
      try {
        const when = await pickReminderTime();
        if (when == null || !screenLease.isCurrent()) return;
        const msg = currentSelectedMessage();
        if (!msg) return;
        await scheduleMessageReminder(
          {
            chatGuid: guid,
            messageGuid: msg.guid,
            scheduledFor: when,
            now: Date.now(),
          },
          screenLease,
        );
        if (screenLease.isCurrent()) {
          showDialog(
            'Reminder set',
            `You’ll be reminded about this message ${reminderTimeLabel(when)}.`,
          );
        }
      } catch (error) {
        if (!screenLease.isCurrent()) return;
        showDialog(
          'Reminder',
          error instanceof ReminderUnavailableError ? error.message : 'Couldn’t set the reminder.',
        );
      }
    })();
  };

  return {
    selected,
    setSelected,
    selectedGuids,
    setSelectedGuids,
    threadFor,
    setThreadFor,
    editHistory,
    setEditHistory,
    onViewEditHistorySelected,
    details,
    setDetails,
    onDetailsSelected,
    textSelection,
    setTextSelection,
    onSelectTextSelected,
    onLongPressMessage,
    onDoubleTapMessage,
    ...(repliesAvailable ? { onSwipeReply, onReplyToSelected } : {}),
    ...(imessageEditsAvailable ? { onEditSelected } : {}),
    ...(imessageUnsendsAvailable ? { onUnsendSelected, onCheckUnsend } : {}),
    ...(remoteDeleteAvailable ? { onRemoteDeleteSelected } : {}),
    onToggleSelect,
    onEnterSelect,
    onBulkCopy,
    onBulkDelete,
    onViewThreadSelected,
    onCancelSelected,
    onReact,
    onCopySelected,
    onShareSelected,
    onDeleteSelected,
    onForwardSelected,
    onMessageSenderSelected,
    onSaveSelected,
    onRemindLater,
  };
}
