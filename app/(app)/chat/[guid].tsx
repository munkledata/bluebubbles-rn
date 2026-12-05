import { Image } from 'expo-image';
import {
  useLocalSearchParams,
  useNavigation,
  useRoute,
  useRouter,
  usePreventRemove,
} from 'expo-router';
import { isAggregateRetractionTombstone } from '@core/messages/retraction';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { showConfirm, showDialog } from '@ui/dialog/dialogStore';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  DRAFT_KV_PREFIX,
  DRAFT_REPLY_KV_PREFIX,
  kvGet,
  type MessagePreview,
  type MessageWindowAnchor,
} from '@db/repositories';
import { saveChatDraft, saveChatDraftReply, sendTyping } from '@/services';
import { parseDraftReplyTarget, serializeDraftReplyTarget } from '@utils/draftReply';
import { readMessagePreview } from '@/services/messagePreview';
import { getDatabase } from '@db/database';
import {
  captureRealtimeDeliveryLease,
  runTrackedRealtimeWork,
} from '@/services/realtime/deliveryCoordinator';
import { discardShareIntakeBatch, drainShareIntake } from '@/services/share/shareIntake';
import { hasLogicalSendCapacity } from '@/services/send';
import { logger } from '@core/secure';
import { useChatCapabilities } from '@features/conversations/useChatCapabilities';
import { useChatAttachmentSends } from '@features/conversations/useChatAttachmentSends';
import { useChatComposerSends } from '@features/conversations/useChatComposerSends';
import { usePickAndSendContact } from '@features/conversations/usePickAndSendContact';
import { useShareCurrentLocation } from '@features/conversations/useShareCurrentLocation';
import { useChatHeader } from '@features/conversations/useChatHeader';
import { useChatSearchSession } from '@features/conversations/useChatSearchSession';
import { useChatShareIntake } from '@features/conversations/useChatShareIntake';
import { useMessageActions } from '@features/conversations/useMessageActions';
import { directMessageServiceFor } from '@features/conversations/directMessagePlan';
import { useChatNavigator } from '@ui/useChatNavigator';
import { useMessages } from '@features/conversations/useMessages';
import { useNewScreenEffect } from '@features/conversations/useNewScreenEffect';
import {
  backfillChatUnlessDeleted,
  useChatReadLifecycle,
} from '@features/conversations/useChatReadLifecycle';
import { useChatScheduledCatchup } from '@features/conversations/useChatScheduledCatchup';
import { isDevServer } from '@utils/isDev';
import {
  Composer,
  ChatSearchBar,
  ConversationHeader,
  EditHistorySheet,
  MessageActionsOverlay,
  MessageDetailsSheet,
  SelectTextSheet,
  MessageList,
  Screen,
  ScreenEffectOverlay,
  showToast,
  ThreadSheet,
  TypingBubble,
  UploadStatusBar,
  useTheme,
  type ComposerRemovalState,
} from '@ui';
import { ChatThemeProvider, useChatBackgroundUri } from '@ui/theme/ChatThemeProvider';
import { readableTextOn } from '@ui/theme/adaptiveFromImage';
import { useKeyboardVisible } from '@ui/hooks/useKeyboardVisible';
import { useScreenReaderEnabled } from '@ui/hooks/useScreenReaderEnabled';
import { useFeatureSettingsStore } from '@state/featureSettingsStore';
import { LoadErrorBoundary } from '@ui/LoadErrorBoundary';
import { EdgeFade } from '@ui/conversations/EdgeFade';
import { useTypingStore } from '@state/typingStore';
import { isGroupRow, resolveChatDisplayService, resolveChatService } from '@utils';

// Lazy: expo-audio (native) is only pulled in when the user actually records a voice memo,
// so the chat opens fine on a build that hasn't linked the module yet.
const VoiceRecorder = lazy(() =>
  import('@ui/conversations/VoiceRecorder').then((m) => ({ default: m.VoiceRecorder })),
);

const INITIAL_MESSAGE_WINDOW = 80;
/**
 * Phase 4 conversation view: reactive message list + composer with optimistic send.
 * Wrapped in ChatThemeProvider so a per-chat theme (Phase 3.2) recolors the whole
 * conversation — every `useTheme()` below (including Screen) sees the chat override.
 */
export default function ChatScreen(): React.JSX.Element {
  // `focus`/`focusDate` arrive when opened from a search hit — scroll to + highlight that message.
  const { guid, focus, shareBatch } = useLocalSearchParams<{
    guid: string;
    focus?: string;
    focusDate?: string;
    shareBatch?: string;
  }>();
  const route = useRoute();
  // Remount the whole per-chat subtree when the chat (or its open mode) changes. The screen
  // instance is REUSED on a `router.replace` thread switch (notification tap while a chat is open),
  // and `useReactiveQuery` keeps the PREVIOUS deps' data until the new query resolves — without the
  // key, `messagesLoading` never gates, so the list mounted with the previous chat's rows, did its
  // one-shot bottom landing against the wrong content, and stranded the new thread mid-history.
  // Route identity changes on replace/push, but remains stable when this screen clears its own
  // focus params with setParams. That preserves the mounted Composer during local anchor exit while
  // still resetting pagination, jumps, reply/edit targets, and selection for a genuine navigation.
  // Keep the exact share claim as a reset boundary for same-thread Direct Share navigation.
  const screenKey = `${route.key}|${guid}|${shareBatch ?? ''}`;
  return (
    <ChatThemeProvider key={screenKey} guid={guid}>
      <ChatScreenInner guid={guid} focusGuid={focus} shareBatchId={shareBatch} />
    </ChatThemeProvider>
  );
}

function ChatScreenInner({
  guid,
  focusGuid,
  shareBatchId,
}: {
  guid: string;
  focusGuid?: string;
  shareBatchId?: string;
}): React.JSX.Element {
  // This lease belongs to THIS mounted chat. Dialogs, pickers and lazy callbacks can outlive the
  // account that rendered them; passing the mount lease prevents such an A callback from capturing
  // B merely because it is invoked after reconnect.
  const [accountLease] = useState(() => captureRealtimeDeliveryLease());
  const openChat = useChatNavigator();
  const header = useChatHeader(guid);
  const backgroundUri = useChatBackgroundUri(guid);
  const visibleBackgroundUri = accountLease.isCurrent() ? backgroundUri : null;
  const isGroup = header.data ? isGroupRow(header.data) : false;
  // The chat's service for send routing and capability gates. Resolved from the participant handle
  // service (not just the guid prefix) so an SMS-only thread reads SMS.
  const chatService = resolveChatService(guid, header.data?.handleServices);
  // What the badge, composer placeholder and bubble colours SHOW. Only an RCS chat relayed by the
  // Mac's Messages app differs: it shows RCS but keeps the Mac route (see resolveChatDisplayService).
  const displayService = resolveChatDisplayService(guid, header.data?.handleServices);
  const capabilities = useChatCapabilities(guid, header.data, chatService);
  const {
    newChatAvailable,
    serverInfoLoaded,
    rcsInteractiveFeaturesAvailable,
    contactCardAvailable,
    currentLocationAvailable,
    supportsSendAttachmentText,
    imessageAttachmentFeaturesAvailable,
    imessageRestoredAttachmentsAvailable,
    imessageScheduledAttachmentsAvailable,
    imessageReactionsAvailable,
    imessageEmojiReactionsAvailable,
    imessagePartReactionsAvailable,
    repliesAvailable,
    imessagePartRepliesAvailable,
    imessageEditsAvailable,
    imessageUnsendsAvailable,
    remoteDeleteAvailable,
    imessageEffectsAvailable,
    imessageFormattedAvailable,
    imessageSubjectAvailable,
    imessageMentionsAvailable,
    mentionParticipants,
    typingFeaturesAvailable,
    voiceFeaturesAvailable,
    attachmentFeaturesAvailable,
  } = capabilities;
  // Search hits, reminders, unread jumps, and thread jumps all use exact message identity. The DB
  // resolves that identity to a stable (date,id) window, so null/equal timestamps cannot strand the
  // requested bubble outside the loaded context.
  const [jump, setJump] = useState<MessageWindowAnchor | null>(null);
  const routeAnchor: MessageWindowAnchor | undefined = focusGuid ? { guid: focusGuid } : undefined;
  const anchor = jump ?? routeAnchor;
  const effFocusGuid = jump?.guid ?? focusGuid;
  // The message window grows as the user scrolls back through history (see onLoadOlder). It starts
  // at a few screens' worth, because every row in the window is read, enriched and compared again
  // on each database change, and grows by 200 at the top. In search-anchor mode the window is
  // centered on the hit instead (limit is ignored), so pagination is disabled there.
  const [limit, setLimit] = useState(INITIAL_MESSAGE_WINDOW);
  const {
    data: messagesData,
    error: messagesError,
    isCurrentWindow,
    refreshWindow,
  } = useMessages(guid, limit, anchor);
  const messages = useMemo(() => messagesData ?? [], [messagesData]);
  // Hold the list back until the FIRST DB read resolves, so FlashList mounts WITH data. Its
  // `startRenderingFromBottom` only anchors the newest message on the INITIAL render (verified
  // against flash-list 2.0.2) — mounting empty and populating later left chats opening mid-history.
  // An error still "resolves" the load (the banner explains it); only a genuine null is loading.
  const messagesLoading = messagesData == null && messagesError == null;
  // Load older history when the list reaches the top. Guarded so repeated onStartReached fires (and
  // the async reactive re-query) can't stack several page-grows at once: the ref is set on grow and
  // cleared when the message count actually changes (new page arrived). Growth stops once a load
  // returns fewer rows than requested — that means the start of history is reached.
  const loadingOlderRef = useRef(false);
  useEffect(() => {
    loadingOlderRef.current = false;
  }, [messages.length]);
  const onRefreshMessages = useCallback(
    () => backfillChatUnlessDeleted(guid, accountLease),
    [guid, accountLease],
  );
  const onLoadOlder = useCallback((): void => {
    if (anchor != null || loadingOlderRef.current) return;
    if (messages.length < limit) return;
    loadingOlderRef.current = true;
    setLimit((n) => n + 200);
  }, [anchor, messages.length, limit]);
  // The list's scroll-to-bottom button in an ANCHORED session (search hit / unread jump): exit the
  // anchor and return to the live newest window. Clearing route params keeps this route identity
  // and Composer mounted; the anchored→normal data swap converges through the list's pinned follow
  // loop. Search close separately keeps Composer hidden until that exact newest request settles.
  // '' (not undefined) is the strict-TS-safe way to drop a param — the existing focus-guid guard
  // treats it as absent (`findIndex('') === -1`). `focusDate` remains in old deep links only for
  // compatibility; exact message identity now owns the window lookup.
  const router = useRouter();
  const navigation = useNavigation();
  const exitAnchor = useCallback((): void => {
    // Advance the proof generation even if a prior newest result is still retained. Otherwise a
    // quick newest → pending anchor → newest bounce could mistake that older result for this exit.
    refreshWindow();
    setJump(null);
    router.setParams({ focus: '', focusDate: '' });
  }, [refreshWindow, router]);

  const isTyping = useTypingStore((s) => !!s.typing[guid]);
  const [recording, setRecording] = useState(false);
  const [replyTo, setReplyTo] = useState<MessagePreview | null>(null);
  const [editing, setEditing] = useState<{
    guid: string;
    text: string;
    partIndex: 0;
  } | null>(null);
  const cancelReply = useCallback((): void => setReplyTo(null), []);
  const cancelEdit = useCallback((): void => setEditing(null), []);
  const replyTargetGuid = replyTo?.guid ?? null;
  const replyTargetPartIndex = replyTo?.targetPartIndex ?? 0;
  const replyTargetRow = replyTargetGuid
    ? messages.find((message) => message.guid === replyTargetGuid)
    : undefined;
  const replyTargetProof = replyTargetRow
    ? JSON.stringify([
        replyTargetRow.guid,
        replyTargetRow.dateRetracted,
        replyTargetRow.retractionState,
        replyTargetRow.messagePartTopology,
      ])
    : null;
  if (
    replyTo !== null &&
    (!repliesAvailable || ((replyTo.targetPartIndex ?? 0) !== 0 && !imessagePartRepliesAvailable))
  ) {
    // A live capability/header change revokes the composer target immediately.
    setReplyTo(null);
  }
  useEffect(() => {
    if (!replyTargetGuid || !repliesAvailable) return;
    let alive = true;
    void runTrackedRealtimeWork(accountLease, async () => {
      const preview = await readMessagePreview(guid, replyTargetGuid, replyTargetPartIndex);
      if (!alive || !accountLease.isCurrent()) return;
      setReplyTo((current) => {
        if (current?.guid !== replyTargetGuid) return current;
        if ((current.targetPartIndex ?? 0) !== replyTargetPartIndex) return current;
        return preview ? { ...preview, targetPartIndex: replyTargetPartIndex } : null;
      });
    }).catch((error) => {
      if (alive && accountLease.isCurrent()) {
        logger.warn('[chat] could not refresh exact reply target', error);
      }
    });
    return () => {
      alive = false;
    };
  }, [
    accountLease,
    guid,
    repliesAvailable,
    replyTargetGuid,
    replyTargetPartIndex,
    replyTargetProof,
  ]);
  const editTargetGuid = editing?.guid ?? null;
  const editTargetRow = editTargetGuid
    ? messages.find((message) => message.guid === editTargetGuid)
    : undefined;
  if (editTargetRow && isAggregateRetractionTombstone(editTargetRow)) {
    setEditing(null);
  }
  // Missing from the loaded window is not the same as deleted: search, the unread chip and thread
  // jumps load a window around their own target that can leave out a newer message being edited.
  // Like the reply target, re-read it from the database whenever the window changes, and cancel
  // only when it is really gone or retracted, so a typed edit is never silently thrown away.
  const recheckEditTarget = editTargetGuid !== null && editTargetRow === undefined;
  useEffect(() => {
    if (!recheckEditTarget || editTargetGuid === null) return;
    let alive = true;
    void runTrackedRealtimeWork(accountLease, async () => {
      const preview = await readMessagePreview(guid, editTargetGuid, 0);
      if (!alive || !accountLease.isCurrent() || preview) return;
      setEditing((current) => (current?.guid === editTargetGuid ? null : current));
    }).catch((error) => {
      if (alive && accountLease.isCurrent()) {
        logger.warn('[chat] could not recheck the message being edited', error);
      }
    });
    return () => {
      alive = false;
    };
  }, [accountLease, editTargetGuid, guid, messages, recheckEditTarget]);
  if (recording && !voiceFeaturesAvailable) {
    setRecording(false);
  }

  const screenEffect = useNewScreenEffect(guid, messages);
  const { firstUnread, setFirstUnread, screenFocused } = useChatReadLifecycle({
    guid,
    messagesData,
    accountLease,
  });
  const isDev = isDevServer;
  useChatScheduledCatchup(accountLease);

  const {
    onSchedule,
    onScheduleAttachment,
    onSend,
    onSendEffect,
    onSendMention,
    onSendFormatted,
    onSendSubject,
  } = useChatComposerSends({
    guid,
    accountLease,
    capabilities,
    editing,
    setEditing,
    replyTo,
    setReplyTo,
  });

  // Long-press and multi-select handlers. Stable callbacks feed the memoized list/row chain.
  const {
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
    onDoubleTapMessage,
    textSelection,
    setTextSelection,
    onSelectTextSelected,
    onLongPressMessage,
    onSwipeReply,
    onReplyToSelected,
    onEditSelected,
    onUnsendSelected,
    onCheckUnsend,
    onRemoteDeleteSelected,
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
  } = useMessageActions({
    guid,
    messages,
    accountLease,
    imessageReactionsAvailable,
    imessageEmojiReactionsAvailable,
    imessagePartReactionsAvailable,
    repliesAvailable,
    imessagePartRepliesAvailable,
    imessageEditsAvailable,
    imessageUnsendsAvailable,
    remoteDeleteAvailable,
    setReplyTo,
    setEditing,
    refreshMessages: refreshWindow,
    openChat,
    directMessageService: directMessageServiceFor(chatService),
    newChatAvailable,
  });
  // Double-tap ♥ needs a chat that takes tapbacks. A screen reader's double-tap means "activate",
  // so TalkBack users keep the long-press menu's ♥ instead.
  const doubleTapToLove = useFeatureSettingsStore((s) => s.doubleTapToLove);
  const screenReaderEnabled = useScreenReaderEnabled();
  const doubleTapLoveAvailable =
    doubleTapToLove &&
    !screenReaderEnabled &&
    (rcsInteractiveFeaturesAvailable || imessageReactionsAvailable);
  const actionSelected = useMemo(() => {
    if (!selected) return null;
    return {
      ...selected,
      canReact:
        selected.canReact === true &&
        (rcsInteractiveFeaturesAvailable || imessageReactionsAvailable),
      replyPartIndex:
        repliesAvailable &&
        (selected.replyPartIndex === 0 ||
          (imessagePartRepliesAvailable && selected.replyPartIndex !== undefined))
          ? selected.replyPartIndex
          : undefined,
      editPartIndex:
        imessageEditsAvailable && selected.editPartIndex === 0 ? (0 as const) : undefined,
      unsendPartIndex:
        imessageUnsendsAvailable && selected.unsendPartIndex === 0 ? (0 as const) : undefined,
      canRemoteDeleteFromMac: remoteDeleteAvailable && selected.canRemoteDeleteFromMac === true,
    };
  }, [
    imessageReactionsAvailable,
    repliesAvailable,
    imessagePartRepliesAvailable,
    remoteDeleteAvailable,
    imessageEditsAvailable,
    imessageUnsendsAvailable,
    rcsInteractiveFeaturesAvailable,
    selected,
  ]);

  // Search and message actions are separate modes. Opening search dismisses action/select UI first,
  // while leaving composer draft/attachment/edit state mounted and intact below.
  const dismissMessageActions = useCallback((): void => {
    setSelected(null);
    setSelectedGuids(null);
  }, [setSelected, setSelectedGuids]);
  const {
    searchOpen,
    searchText,
    searchQuery,
    searchIndex,
    searchNavigating,
    returningToNewest,
    chatSearch,
    toggleSearch,
    closeSearch,
    exitSearchAnchor,
    onSearchTextChange,
    goToOlderSearchResult,
    goToNewerSearchResult,
  } = useChatSearchSession({
    guid,
    accountLease,
    setJump,
    exitAnchor,
    hasMessageAnchor: anchor != null,
    isCurrentWindow,
    onOpen: dismissMessageActions,
  });

  // Per-chat draft: restore on open, persist (debounced in the Composer) via kv `draft.<guid>`.
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void runTrackedRealtimeWork(accountLease, async () => {
      const value = await kvGet(getDatabase(), `${DRAFT_KV_PREFIX}${guid}`);
      if (alive && accountLease.isCurrent()) setDraft(value ?? '');
    }).catch(() => {
      if (alive && accountLease.isCurrent()) setDraft('');
    });
    return () => {
      alive = false;
    };
  }, [accountLease, guid]);
  const onDraftChange = useCallback(
    (text: string): void => {
      // Composer flushes once while unmounting. If Disconnect caused that unmount, its old closure
      // must not recreate the just-wiped A draft in B's fresh database.
      if (!accountLease.isCurrent()) return;
      // Keep the local `draft` state in lockstep with kv. The Composer reads `initialText={draft}`
      // only on mount, and it can remount inside this screen (a share intake's readiness flips).
      // Without this setDraft, `draft` stays frozen at the chat-open value, so a remounted Composer
      // comes up stale and its own unmount flush writes that back over the real kv draft. Its
      // unmount flush calls this first, so `draft` is fresh by the time it remounts. Multi-select
      // only hides the Composer; it stays mounted.
      setDraft(text);
      void saveChatDraft(guid, text, accountLease).catch(() => {
        // Best-effort while this account is live — losing a draft persist is not worth surfacing.
      });
    },
    [accountLease, guid],
  );

  // The draft's reply target ("replying to …") survives switching chats. It is restored once on
  // open, only if that message still exists in this chat (the exact-target refresh above keeps it
  // honest afterwards), and saved only when it actually changes, so opening a chat writes nothing.
  // `replyRestoredFor` is state, not a ref, so a target chosen before the restore finished is still
  // saved once it does.
  const savedReplyRef = useRef('');
  const [replyRestoredFor, setReplyRestoredFor] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void runTrackedRealtimeWork(accountLease, async () => {
      const raw = (await kvGet(getDatabase(), `${DRAFT_REPLY_KV_PREFIX}${guid}`)) ?? '';
      const target = parseDraftReplyTarget(raw);
      const preview = target ? await readMessagePreview(guid, target.guid, target.part) : null;
      if (!alive || !accountLease.isCurrent()) return;
      // Record what is stored. If nothing is restored, a stored value that is stale (its message is
      // gone) or malformed differs from '' and is cleared by the save below.
      savedReplyRef.current = raw;
      if (target && preview) {
        setReplyTo((current) => current ?? { ...preview, targetPartIndex: target.part });
      }
      setReplyRestoredFor(guid);
    }).catch(() => {
      if (!alive || !accountLease.isCurrent()) return;
      savedReplyRef.current = '';
      setReplyRestoredFor(guid);
    });
    return () => {
      alive = false;
    };
  }, [accountLease, guid]);
  useEffect(() => {
    if (replyRestoredFor !== guid || !accountLease.isCurrent()) return;
    const target = replyTargetGuid ? { guid: replyTargetGuid, part: replyTargetPartIndex } : null;
    const value = serializeDraftReplyTarget(target);
    if (value === savedReplyRef.current) return;
    savedReplyRef.current = value;
    void saveChatDraftReply(guid, target, accountLease).catch(() => {
      // Best-effort, like the draft text.
    });
  }, [accountLease, guid, replyRestoredFor, replyTargetGuid, replyTargetPartIndex]);

  const {
    ownedShareIdentity,
    ownedShareBatchId,
    shareBatchPending,
    setShareBatchPending,
    remainingSharedAttachments,
    shareReceiptLoaded,
    sharedTextReady,
    onShareAdmissionApplied,
    onRemoveSharedAttachment,
    bypassNextRemovalRef,
  } = useChatShareIntake({
    guid,
    shareBatchId,
    accountLease,
    router,
    draft,
    setDraft,
    attachmentFeaturesAvailable,
    serverInfoLoaded,
    headerGuid: header.data?.guid,
  });
  const composerInitialText = useMemo(
    () => (draft === null || !sharedTextReady ? undefined : draft || undefined),
    [draft, sharedTextReady],
  );

  const [composerRemovalState, setComposerRemovalState] = useState<ComposerRemovalState>({
    hasUnsavedDraftMetadata: false,
  });
  const backConfirmationPendingRef = useRef(false);
  const shouldHandleBack =
    searchOpen ||
    selectedGuids != null ||
    replyTo != null ||
    editing != null ||
    composerRemovalState.hasOpenAttachmentTray === true ||
    composerRemovalState.hasUnsavedEdit === true ||
    composerRemovalState.hasUnsavedDraftMetadata ||
    shareBatchPending;

  // Android/Header Back peels the active chat layer before removing the route. Ordinary body text
  // is not included: Composer already flushes it to the per-chat DB draft on route removal. Any
  // other removal (opening another chat from a notification or Direct Share, a reset) leaves at
  // once, asking first only when it would discard an unsaved edit, staged work or a pending share.
  usePreventRemove(shouldHandleBack, ({ data }) => {
    if (bypassNextRemovalRef.current) {
      bypassNextRemovalRef.current = false;
      navigation.dispatch(data.action);
      return;
    }
    const confirmDiscardEdit = (onDiscard: () => void): void => {
      backConfirmationPendingRef.current = true;
      showConfirm({
        title: 'Discard this edit?',
        message: 'Your edited text has not been sent.',
        confirmText: 'Discard Edit',
        destructive: true,
        onCancel: () => {
          backConfirmationPendingRef.current = false;
        },
        onConfirm: () => {
          backConfirmationPendingRef.current = false;
          onDiscard();
        },
      });
    };
    if (data.action.type === 'GO_BACK' || data.action.type === 'POP') {
      if (searchOpen) {
        closeSearch();
        return;
      }
      if (selectedGuids != null) {
        setSelectedGuids(null);
        return;
      }
      if (composerRemovalState.hasOpenAttachmentTray) {
        composerRemovalState.dismissAttachmentTray?.();
        return;
      }
      if (replyTo) {
        setReplyTo(null);
        return;
      }
      if (editing) {
        if (!composerRemovalState.hasUnsavedEdit || backConfirmationPendingRef.current) {
          if (!composerRemovalState.hasUnsavedEdit) setEditing(null);
          return;
        }
        confirmDiscardEdit(() => setEditing(null));
        return;
      }
    } else if (composerRemovalState.hasUnsavedEdit === true) {
      if (!backConfirmationPendingRef.current)
        confirmDiscardEdit(() => {
          setEditing(null);
          navigation.dispatch(data.action);
        });
      return;
    } else if (!composerRemovalState.hasUnsavedDraftMetadata && !shareBatchPending) {
      navigation.dispatch(data.action);
      return;
    }
    if (
      (!composerRemovalState.hasUnsavedDraftMetadata && !shareBatchPending) ||
      backConfirmationPendingRef.current
    )
      return;
    backConfirmationPendingRef.current = true;
    const discardsMentions = composerRemovalState.hasUnsavedMentionMetadata === true;
    const discardsFormatting = composerRemovalState.hasUnsavedFormattingMetadata === true;
    const discardsMessageDetails = discardsMentions || discardsFormatting;
    showConfirm({
      title: shareBatchPending
        ? 'Discard shared item?'
        : discardsMessageDetails
          ? 'Discard message details?'
          : 'Discard message attachments?',
      message: shareBatchPending
        ? 'The shared text and files that have not been saved or sent will be removed.'
        : discardsMentions && discardsFormatting
          ? 'Mention identities and text formatting are not part of the saved plain-text draft.'
          : discardsMentions
            ? 'Mention identities are not part of the saved plain-text draft.'
            : discardsFormatting
              ? 'Text formatting is not part of the saved plain-text draft.'
              : 'Attachments are not part of the saved text draft.',
      confirmText: 'Discard',
      destructive: true,
      onCancel: () => {
        backConfirmationPendingRef.current = false;
      },
      onConfirm: () => {
        if (!ownedShareBatchId || !shareBatchPending) {
          backConfirmationPendingRef.current = false;
          navigation.dispatch(data.action);
          return;
        }
        void discardShareIntakeBatch(ownedShareBatchId, {
          lease: accountLease,
          drainNext: false,
        })
          .then((discarded) => {
            backConfirmationPendingRef.current = false;
            if (!discarded || !accountLease.isCurrent()) return;
            setShareBatchPending(false);
            navigation.dispatch(data.action);
            void drainShareIntake();
          })
          .catch((error: unknown) => {
            backConfirmationPendingRef.current = false;
            if (!accountLease.isCurrent()) return;
            logger.warn('[chat] shared batch discard failed', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
            showToast('Gator could not discard the shared item. Try again.');
          });
      },
    });
  });

  const { pickFiles, onSendAttachments, onSendTextAttachment, onSendVoice } =
    useChatAttachmentSends({ guid, accountLease, chatService, capabilities, ownedShareIdentity });
  const onTyping = useCallback(
    (active: boolean): void => {
      // Composer debounce/unmount callbacks can run after Disconnect. The socket emit itself is
      // synchronous, so a lease check is the complete atomic boundary here.
      if (accountLease.isCurrent() && typingFeaturesAvailable) {
        void sendTyping(guid, active);
      }
    },
    [accountLease, guid, typingFeaturesAvailable],
  );
  const onStartVoice = useCallback((): void => {
    if (voiceFeaturesAvailable) setRecording(true);
  }, [voiceFeaturesAvailable]);

  const onPickContact = usePickAndSendContact(guid, accountLease, contactCardAvailable);

  const onShareCurrentLocation = useShareCurrentLocation(
    guid,
    accountLease,
    currentLocationAvailable,
  );

  // Only let the KeyboardAvoidingView pad WHILE the keyboard is up, so it can't leave a residual
  // gap under the composer after a show/hide cycle (Android edge-to-edge). Same fix as the inbox.
  // Also collapses the SELECTION bar's nav-bar reservation while the keyboard is up, for the same
  // union-not-sum reason as the Composer's (see Composer.tsx's paddingBottom).
  const kbVisible = useKeyboardVisible();

  // Wallpaper mode: the header/composer float transparent over the image and the list runs UNDER
  // them, with BAR_GAP-padded content insets so resting messages clear the bars, and EdgeFade veils
  // dissolve scrolled-past messages into the bar zones instead of hard-clipping them. Bar heights
  // are measured (onLayout) since both vary (insets, reply bar, typing bubble) — and the wrappers
  // are measured in BOTH modes, so real heights already exist by the time the (async, reactive)
  // wallpaper flag flips the styles. The estimates only cover the very first frames of a cold
  // mount.
  const hasWallpaper = !!visibleBackgroundUri;
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [headerH, setHeaderH] = useState(0);
  const [bottomBarH, setBottomBarH] = useState(0);
  // 94, not 74: the header gained a second line (the contact's number under their name), which
  // adds ~20dp for a 1:1 chat. Only governs the frames before onLayout lands on a cold mount.
  const topBar = headerH > 0 ? headerH : insets.top + 94;
  const bottomBar = searchOpen ? 0 : bottomBarH > 0 ? bottomBarH : insets.bottom + 54;

  const trimmedSearchText = searchText.trim();
  const searchWaiting =
    trimmedSearchText.length >= 3 &&
    (trimmedSearchText !== searchQuery || (chatSearch.isPending && !chatSearch.data));
  const searchLoading = searchWaiting || searchNavigating || chatSearch.isFetchingNextPage;
  // A failed older-results page must not discard results that are already on screen. Keep newer
  // navigation available and let the older button retry; show the error only when nothing loaded.
  const initialSearchFailed = chatSearch.isError && chatSearch.results.length === 0;
  const searchStatus =
    trimmedSearchText.length < 3
      ? 'Type at least 3 characters'
      : searchWaiting
        ? 'Searching…'
        : initialSearchFailed
          ? 'Couldn’t search messages'
          : chatSearch.totalCount === 0
            ? 'No results'
            : `Result ${Math.max(chatSearch.totalCount - searchIndex, 1)} of ${chatSearch.totalCount}`;
  const canGoOlder =
    !searchLoading && !initialSearchFailed && searchIndex + 1 < chatSearch.totalCount;
  const canGoNewer = !searchLoading && !initialSearchFailed && searchIndex > 0;

  const headerNode = (
    <ConversationHeader
      chatGuid={guid}
      data={header.data}
      translucent={hasWallpaper}
      onSearchPress={toggleSearch}
      searchActive={searchOpen}
    />
  );
  const searchNode = searchOpen ? (
    <ChatSearchBar
      value={searchText}
      onChangeText={onSearchTextChange}
      status={searchStatus}
      loading={searchLoading}
      canGoOlder={canGoOlder}
      canGoNewer={canGoNewer}
      onGoOlder={goToOlderSearchResult}
      onGoNewer={goToNewerSearchResult}
      translucent={hasWallpaper}
    />
  ) : null;
  const errorNode = messagesError ? (
    <Text style={styles.errorBanner}>Couldn’t load messages. Pull to refresh or reopen.</Text>
  ) : null;
  // "N unread — jump to first" chip under the header; tap anchors the list on the oldest unread.
  const unreadChipNode =
    !searchOpen && firstUnread && !jump ? (
      <Pressable
        onPress={() => {
          setJump({ guid: firstUnread.guid });
          setFirstUnread(null);
        }}
        style={[styles.unreadChip, { backgroundColor: theme.color.tint }]}
        accessibilityRole="button"
        accessibilityLabel={`Jump to the first of ${firstUnread.count} unread messages`}
      >
        <Text style={[styles.unreadChipText, { color: readableTextOn(theme.color.tint) }]}>
          ↑ {firstUnread.count} unread — jump to first
        </Text>
      </Pressable>
    ) : null;
  const listNode = messagesLoading ? (
    <View style={[styles.flex, styles.listLoading]}>
      <ActivityIndicator color={theme.color.tint} />
    </View>
  ) : (
    <MessageList
      chatGuid={guid}
      isGroup={isGroup}
      messages={messages}
      accentColor={header.data?.customColor}
      chatService={chatService}
      displayService={displayService}
      hasBackground={hasWallpaper}
      topInset={hasWallpaper ? topBar + BAR_GAP : 0}
      bottomInset={hasWallpaper ? bottomBar + BAR_GAP : 0}
      onLongPressMessage={searchOpen ? undefined : onLongPressMessage}
      onDoubleTapMessage={
        !searchOpen && doubleTapLoveAvailable && selectedGuids == null
          ? onDoubleTapMessage
          : undefined
      }
      onCheckUnsend={searchOpen ? undefined : onCheckUnsend}
      onSwipeReply={
        !searchOpen && repliesAvailable && selectedGuids == null ? onSwipeReply : undefined
      }
      onRefresh={onRefreshMessages}
      onLoadOlder={onLoadOlder}
      focusGuid={effFocusGuid}
      focusMessageId={jump?.id}
      selectedGuids={searchOpen ? null : selectedGuids}
      onToggleSelect={searchOpen ? undefined : onToggleSelect}
      onExitAnchor={anchor != null ? exitSearchAnchor : undefined}
      accountLease={accountLease}
    />
  );
  // Multi-select visually replaces the composer with a selection action bar. Keep Composer
  // MOUNTED (display:none below) so unmount/remount cannot destroy staged attachments.
  const selectionBar = selectedGuids ? (
    // Add the bottom safe-area inset (like the Composer this bar replaces) so Copy/Delete/Done
    // clear the Android system nav bar under edge-to-edge instead of hiding behind it.
    <View
      style={[
        styles.selectBar,
        {
          borderTopColor: theme.color.separator,
          paddingBottom: (kbVisible ? 0 : insets.bottom) + 14,
        },
      ]}
    >
      <Text style={[styles.selectCount, { color: theme.color.label }]}>
        {selectedGuids.size} selected
      </Text>
      <View style={styles.selectActions}>
        <Pressable onPress={onBulkCopy} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.selectAction, { color: theme.color.tint }]}>Copy</Text>
        </Pressable>
        <Pressable onPress={onBulkDelete} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.selectAction, { color: theme.color.destructive }]}>Delete</Text>
        </Pressable>
        <Pressable onPress={() => setSelectedGuids(null)} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.selectAction, { color: theme.color.tint }]}>Done</Text>
        </Pressable>
      </View>
    </View>
  ) : null;

  const composerHidden = selectedGuids != null || searchOpen || returningToNewest;
  const shareComposerReady = ownedShareBatchId === null || (shareReceiptLoaded && sharedTextReady);
  const composerStack = (
    <View
      style={composerHidden ? styles.hiddenComposer : null}
      pointerEvents={composerHidden ? 'none' : 'auto'}
      accessibilityElementsHidden={composerHidden}
      importantForAccessibility={composerHidden ? 'no-hide-descendants' : 'auto'}
    >
      {isTyping && typingFeaturesAvailable ? <TypingBubble /> : null}
      {/* Renders nothing unless this chat has an upload in flight. It lives INSIDE the measured
          bottom bar, so appearing/disappearing re-lands the message list through the wrapper's
          existing onLayout → pin convergence rather than stranding it behind the composer. */}
      <UploadStatusBar chatGuid={guid} translucent={hasWallpaper} />
      {shareComposerReady ? (
        <Composer
          placeholder={
            displayService === 'RCS'
              ? 'RCS Message'
              : displayService === 'SMS'
                ? 'Text Message'
                : 'iMessage'
          }
          onSend={onSend}
          onSendEffect={!replyTo && !editing && imessageEffectsAvailable ? onSendEffect : undefined}
          onSendMention={
            !replyTo && !editing && imessageMentionsAvailable && mentionParticipants.length >= 2
              ? onSendMention
              : undefined
          }
          onSendFormatted={
            !replyTo && !editing && imessageFormattedAvailable ? onSendFormatted : undefined
          }
          onSendSubject={
            !replyTo && !editing && imessageSubjectAvailable ? onSendSubject : undefined
          }
          mentionParticipants={mentionParticipants}
          {...(replyTo ? { replyTo, onCancelReply: cancelReply } : {})}
          {...(editing ? { editingText: editing.text, onCancelEdit: cancelEdit } : {})}
          onSendAttachments={
            !replyTo && !editing && attachmentFeaturesAvailable ? onSendAttachments : undefined
          }
          onSendTextAttachment={
            !replyTo &&
            !editing &&
            attachmentFeaturesAvailable &&
            (supportsSendAttachmentText || imessageRestoredAttachmentsAvailable)
              ? onSendTextAttachment
              : undefined
          }
          canSubmit={hasLogicalSendCapacity}
          isSubmitOwnerCurrent={accountLease.isCurrent}
          onPickFiles={!replyTo && !editing && attachmentFeaturesAvailable ? pickFiles : undefined}
          onRemoveAttachment={ownedShareBatchId ? onRemoveSharedAttachment : undefined}
          imessageImageOnly={imessageAttachmentFeaturesAvailable}
          imessageVideoAllowed={imessageRestoredAttachmentsAvailable}
          onPickContact={!replyTo && !editing && contactCardAvailable ? onPickContact : undefined}
          onShareLocation={
            !replyTo && !editing && currentLocationAvailable ? onShareCurrentLocation : undefined
          }
          onSchedule={replyTo || editing ? undefined : onSchedule}
          onScheduleAttachment={
            !replyTo && !editing && imessageScheduledAttachmentsAvailable
              ? onScheduleAttachment
              : undefined
          }
          onTyping={typingFeaturesAvailable ? onTyping : undefined}
          onStartVoice={
            replyTo || editing || isDev() || !voiceFeaturesAvailable ? undefined : onStartVoice
          }
          translucent={hasWallpaper}
          initialText={composerInitialText}
          onDraftChange={onDraftChange}
          cameraChatGuid={guid}
          initialAttachments={
            shareReceiptLoaded &&
            attachmentFeaturesAvailable &&
            remainingSharedAttachments.length > 0
              ? remainingSharedAttachments
              : undefined
          }
          active={!composerHidden && screenFocused}
          onRemovalStateChange={setComposerRemovalState}
          onAdmissionApplied={ownedShareBatchId ? onShareAdmissionApplied : undefined}
        />
      ) : (
        <View style={styles.sharePreparing} pointerEvents="none">
          <ActivityIndicator size="small" color={theme.color.tint} />
          <Text style={{ color: theme.color.secondaryLabel }}>Preparing shared item…</Text>
        </View>
      )}
    </View>
  );
  const bottomStack = (
    <>
      {selectionBar}
      {composerStack}
    </>
  );

  return (
    <Screen>
      {visibleBackgroundUri ? (
        <Image
          source={{ uri: visibleBackgroundUri }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          // Behind the message list; the list container is transparent so this shows
          // through. Bubbles stay readable because the (edited) tokens control contrast.
          pointerEvents="none"
          accessibilityIgnoresInvertColors
        />
      ) : null}
      {/* `padding` consumes the keyboard inset under Android edge-to-edge (RN 0.86 / Expo SDK 57
          default), keeping the composer above the keyboard.
          NO `keyboardVerticalOffset`: it used to be `-insets.bottom`, purely to cancel the
          nav-bar inset the Composer reserved unconditionally. That pair only balanced while the KAV
          was the thing doing the lifting — RN clamps the KAV's padding at 0 but nothing clamped the
          Composer's, so whenever the KAV contributed nothing the cancellation vanished and a full
          nav-bar-sized band opened up between the composer and the keyboard. The Composer now takes
          the union (max) of the keyboard and the nav bar instead of their sum, which is correct
          regardless of which layer absorbs the IME, so the counterweight is not just unneeded —
          keeping it would push the composer BEHIND the keyboard. See Composer.tsx's paddingBottom.
          Same fix on the inbox (ConversationListScreen). */}
      <KeyboardAvoidingView style={styles.flex} behavior="padding" enabled={kbVisible}>
        {/* ONE structural tree for both modes — the wallpaper flag only switches STYLES (bars go
            absolute, the list gains insets). The flag arrives ASYNC (reactive DB read, null on
            first render; a participant-set background can also land mid-chat), so branching element
            types here would remount the whole subtree on the flip — wiping the composer draft,
            staged attachments, and list scroll position.
            Stacking: the bars need zIndex 2 above the EdgeFade veils (zIndex 1), which sit above the
            in-flow list; the header wrapper precedes the list in flow order, so sibling order alone
            would z-bury it.
            The absolute bars hang off the unpadded stage view, so the keyboard inset (KAV
            padding) shrinks the stage and the composer rides up with it. */}
        <View style={styles.flex}>
          <View
            style={hasWallpaper ? styles.overlayTop : null}
            onLayout={(e) => setHeaderH(e.nativeEvent.layout.height)}
          >
            {headerNode}
            {searchNode}
            {errorNode}
            {unreadChipNode}
          </View>
          {listNode}
          {hasWallpaper ? (
            <>
              <EdgeFade
                edge="top"
                height={topBar + EDGE_FADE}
                holdHeight={topBar}
                color={theme.color.background}
              />
              <EdgeFade
                edge="bottom"
                height={bottomBar + EDGE_FADE}
                holdHeight={bottomBar}
                color={theme.color.background}
              />
            </>
          ) : null}
          <View
            style={hasWallpaper ? styles.overlayBottom : null}
            onLayout={(e) => setBottomBarH(e.nativeEvent.layout.height)}
          >
            {bottomStack}
          </View>
        </View>
      </KeyboardAvoidingView>
      {recording ? (
        <LoadErrorBoundary fallback={null} onError={() => setRecording(false)}>
          <Suspense fallback={null}>
            <VoiceRecorder
              onClose={() => setRecording(false)}
              onPermissionDenied={() =>
                showDialog(
                  'Microphone',
                  'Microphone access was denied. Enable it in system settings to record voice messages.',
                )
              }
              onPermissionError={() =>
                showDialog(
                  'Microphone',
                  'Microphone access is unavailable. Try again or enable it in system settings.',
                )
              }
              onStartError={() =>
                showDialog(
                  'Microphone',
                  'Recording couldn’t start. Another app may be using the microphone; try again.',
                )
              }
              onSend={onSendVoice}
            />
          </Suspense>
        </LoadErrorBoundary>
      ) : null}
      <MessageActionsOverlay
        selected={actionSelected}
        onClose={() => setSelected(null)}
        onReact={onReact}
        onRemindLater={onRemindLater}
        onCancelSend={onCancelSelected}
        onCopy={onCopySelected}
        onSelectText={onSelectTextSelected}
        {...(repliesAvailable ? { onReply: onReplyToSelected } : {})}
        {...(imessageEditsAvailable ? { onEdit: onEditSelected } : {})}
        {...(imessageUnsendsAvailable ? { onUnsend: onUnsendSelected } : {})}
        {...(remoteDeleteAvailable
          ? {
              onRemoteDeleteFromMac: onRemoteDeleteSelected,
              ...(chatService === 'RCS' ? { remoteDeleteLabel: 'Delete from Phone' } : {}),
            }
          : {})}
        onForward={newChatAvailable ? onForwardSelected : undefined}
        onMessageSender={isGroup ? onMessageSenderSelected : undefined}
        onSave={onSaveSelected}
        onShare={onShareSelected}
        onDelete={onDeleteSelected}
        onViewThread={onViewThreadSelected}
        onViewEditHistory={onViewEditHistorySelected}
        onDetails={onDetailsSelected}
        onSelect={onEnterSelect}
      />
      <ThreadSheet
        chatGuid={guid}
        originatorGuid={threadFor}
        onClose={() => setThreadFor(null)}
        onJump={(message) => setJump({ guid: message.guid })}
      />
      <EditHistorySheet data={editHistory} onClose={() => setEditHistory(null)} />
      <MessageDetailsSheet
        data={details}
        onClose={() => setDetails(null)}
        chatService={displayService}
      />
      <SelectTextSheet text={textSelection?.text ?? null} onClose={() => setTextSelection(null)} />
      {screenEffect.effect ? (
        <ScreenEffectOverlay effect={screenEffect.effect} onDone={screenEffect.clear} />
      ) : null}
    </Screen>
  );
}

// Extra breathing room between the newest resting message and the transparent bars floating over
// the wallpaper (added to the measured bar height for the list's content inset).
const BAR_GAP = 28;

// Height of the dissolve band the messages fade across, past the bar zone itself.
const EDGE_FADE = 28;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  hiddenComposer: { display: 'none' },
  sharePreparing: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  // Placeholder while the first message page loads, so the list mounts already-populated
  // (see messagesLoading) — occupies the list's slot so the layout doesn't jump on arrival.
  listLoading: { alignItems: 'center', justifyContent: 'center' },
  // Wallpaper mode: bars float over the full-height list instead of framing it. zIndex 2 keeps
  // the bar chrome above the EdgeFade veils (zIndex 1), which sit above the in-flow list (0).
  overlayTop: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2 },
  overlayBottom: { position: 'absolute', bottom: 0, left: 0, right: 0, zIndex: 2 },
  errorBanner: {
    textAlign: 'center',
    paddingVertical: 6,
    fontSize: 13,
    color: '#FF453A',
    backgroundColor: '#FF453A22',
  },
  // Multi-select action bar (replaces the composer while selecting).
  selectBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  selectCount: { fontSize: 15, fontWeight: '600' },
  selectActions: { flexDirection: 'row', gap: 24 },
  selectAction: { fontSize: 16, fontWeight: '600' },
  // "N unread — jump to first" pill under the header.
  unreadChip: {
    alignSelf: 'center',
    marginTop: 6,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 16,
  },
  unreadChipText: { fontSize: 13, fontWeight: '600' },
});
