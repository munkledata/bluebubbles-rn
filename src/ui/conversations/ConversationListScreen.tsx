import { FlashList, type FlashListRef, type ViewToken } from '@shopify/flash-list';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { activeInboxFilterCount, DEFAULT_INBOX_FILTERS, type InboxFilters } from '@core/models';
import { currentRcsProviderEpoch } from '@core/rcs/providerIdentity';
import { showDialog } from '@ui/dialog/dialogStore';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { markAllChatsRead, movePinnedChat, refreshInbox } from '@/services';
import { captureRealtimeDeliveryLease } from '@/services/realtime/deliveryCoordinator';
import { refreshShareShortcuts } from '@/services/shortcuts/shareShortcuts';
import {
  useChats,
  type InboxQuerySource,
  type InboxQueryTiming,
} from '@features/conversations/useChats';
import type { InboxRow, PinnedOrderMoveDirection } from '@db/repositories';
import { useFeatureSettingsStore } from '@state/featureSettingsStore';
import { useLockStore } from '@state/lockStore';
import { useSessionStore } from '@state/sessionStore';
import { useKeyboardVisible } from '../hooks/useKeyboardVisible';
import { Icon, Screen, usePullToRefresh } from '../primitives';
import { readableTextOn, useTheme } from '../theme';
import { useChatNavigator } from '../useChatNavigator';
import { boundGlobalSearchInput } from '@features/search/query';
import { ChatActionsSheet, type ChatActionTarget, toChatActionTarget } from './ChatActionsSheet';
import { ConversationTile } from './ConversationTile';
import { InboxSeparator } from './FilteredChatListScreen';
import { InboxFiltersSheet } from './InboxFiltersSheet';
import { InboxFolderChips } from './InboxFolderChips';
import { PinnedGrid } from './PinnedGrid';
import { SearchResultsView } from './SearchResultsView';
import { textInputAccentProps } from '@ui/theme/controlColors';
import { imessageHelperLive } from '@core/models/serverInfo';

/** How long a corrective scroll-to-top stays armed after a message lands. Long enough to outlast
 * FlashList's deferred offset correction and any late row measurement, short enough that the list
 * can never be yanked long after the message that caused it — including for a user whose scrolls
 * (TalkBack, programmatic) emit no drag to disarm it. See the convergence loop below. */
const SCROLL_TO_TOP_WINDOW_MS = 1_000;
const INBOX_PAGE_SIZE = 50;
// The benchmark times first visibility itself. FlashList otherwise waits 250 ms before reporting it.
const BENCHMARK_VIEWABILITY_CONFIG = { minimumViewTime: 0 } as const;

/** Phase 3 inbox: a live (reactive) FlashList of iOS conversation tiles, with a BOTTOM search bar
 * that swaps the list for the unified search results (chats + message hits) the moment you type. */
export interface InboxBenchmarkProbe {
  source: InboxQuerySource;
  onQueryTiming: (timing: InboxQueryTiming) => void;
  onVisibleRows: (rows: readonly { guid: string; index: number | null }[]) => void;
  /** Reports the identity committed into the rendered row-0 cell, even when index 0 stayed visible. */
  onTopRowPublished: (guid: string) => void;
  /** A DEV-only imperative deep-scroll request; production has no such control. */
  scrollToIndex?: number;
  scrollRequest?: number;
  /** Confirms FlashList has finished its native offset-correction pause for this request. */
  onScrollSettled?: (request: number, succeeded: boolean) => void;
}

function BenchmarkRowPublication({
  guid,
  index,
  onPublished,
  children,
}: {
  guid: string;
  index: number;
  onPublished: (guid: string) => void;
  children: React.ReactNode;
}): React.JSX.Element {
  useLayoutEffect(() => {
    if (index === 0) onPublished(guid);
  }, [guid, index, onPublished]);
  return <>{children}</>;
}

export function ConversationListScreen({
  benchmark,
}: {
  benchmark?: InboxBenchmarkProbe;
} = {}): React.JSX.Element {
  const fixtureMode = benchmark != null;
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  // The global confirmation dialog can retain its callback after this inbox/account unmounts.
  // Keep that callback bound to the account that rendered this screen instance.
  const [accountLease] = useState(() => captureRealtimeDeliveryLease());
  const [search, setSearch] = useState('');
  // Push the Unknown Senders split into SQL before pagination; filtering only the loaded page
  // would silently omit known conversations that happen to sort after unknown ones.
  const configuredFilterUnknown = useFeatureSettingsStore((s) => s.filterUnknownSenders);
  const configuredInboxFilters = useFeatureSettingsStore((s) => s.inboxFilters);
  const appLockEnabled = useLockStore((s) => s.enabled);
  const filterUnknown = fixtureMode ? false : configuredFilterUnknown;
  const inboxFilters = fixtureMode ? DEFAULT_INBOX_FILTERS : configuredInboxFilters;
  const setInboxFilters = useFeatureSettingsStore((s) => s.setInboxFilters);
  const newChatAvailable = useSessionStore(
    (s) => currentRcsProviderEpoch(s.serverInfo) !== null || imessageHelperLive(s.serverInfo),
  );
  const effectiveInboxFilters = useMemo<InboxFilters>(
    () => (filterUnknown ? { ...inboxFilters, sender: 'known' } : inboxFilters),
    [filterUnknown, inboxFilters],
  );
  // The legacy setting owns its known-sender split + notification policy. Do not count a saved
  // FEAT-01 sender choice while that stronger policy temporarily overrides it.
  const displayedInboxFilters = useMemo<InboxFilters>(
    () => (filterUnknown ? { ...inboxFilters, sender: 'any' } : inboxFilters),
    [filterUnknown, inboxFilters],
  );
  const activeFilterCount = activeInboxFilterCount(displayedInboxFilters);
  const [filtersVisible, setFiltersVisible] = useState(false);
  const listRef = useRef<FlashListRef<InboxRow>>(null);
  const [screenFocused, setScreenFocused] = useState(true);
  const {
    data,
    isLoading,
    error,
    hasMore = false,
    loadMore,
    unknownCount: queriedUnknownCount,
  } = useChats(false, {
    pageSize: INBOX_PAGE_SIZE,
    filters: effectiveInboxFilters,
    countUnknown: filterUnknown,
    source: benchmark?.source,
    onQueryTiming: benchmark?.onQueryTiming,
    // A chat or settings screen on top hides the inbox; it catches up once when uncovered.
    paused: !screenFocused,
  });
  const visibleProbeRef = useRef(benchmark?.onVisibleRows);
  visibleProbeRef.current = benchmark?.onVisibleRows;
  const topPublishedProbeRef = useRef(benchmark?.onTopRowPublished);
  topPublishedProbeRef.current = benchmark?.onTopRowPublished;
  const onTopRowPublished = useCallback((guid: string): void => {
    topPublishedProbeRef.current?.(guid);
  }, []);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<InboxRow>[] }): void => {
      visibleProbeRef.current?.(
        viewableItems.map((token) => ({ guid: token.item.guid, index: token.index })),
      );
    },
    [],
  );
  // Memoized so the `data ?? []` fallback isn't a fresh array each render (which would defeat the
  // pinned/listData useMemos below and re-run them + re-render tiles every tick).
  const rows = useMemo(() => data ?? [], [data]);
  useEffect(() => {
    if (fixtureMode || data == null || !accountLease.isCurrent()) return;
    void refreshShareShortcuts(appLockEnabled, accountLease);
  }, [accountLease, appLockEnabled, data, fixtureMode]);
  // Pull-to-refresh: incremental sync. The list sits below the fixed title → no offset.
  const { refreshControl } = usePullToRefresh(refreshInbox);

  // Only let the KeyboardAvoidingView add padding WHILE the keyboard is up. When it's down the KAV
  // is disabled (contributes 0), so it can't leave the nav-bar-sized residual gap under the bar that
  // Android edge-to-edge otherwise produces after a show/hide cycle.
  const kbVisible = useKeyboardVisible();

  // Stable so the memoized ConversationTile doesn't re-render every list update. Routes through
  // useChatNavigator so a thread never stacks on a thread (Back from a chat always → Messages).
  const openChatNav = useChatNavigator();
  const openChat = useCallback(
    (guid: string): void => {
      openChatNav(`/chat/${encodeURIComponent(guid)}`);
    },
    [openChatNav],
  );

  // Long-press a tile → pin/mute/archive/delete sheet. Stable so the memoized tiles hold.
  const [actionTarget, setActionTarget] = useState<ChatActionTarget | null>(null);
  const onLongPress = useCallback((row: InboxRow): void => {
    setActionTarget(toChatActionTarget(row));
  }, []);

  const renderInboxItem = useCallback(
    ({ item, index }: { item: InboxRow; index: number }): React.JSX.Element => {
      const tile = (
        <ConversationTile
          row={item}
          onPress={openChat}
          onLongPress={fixtureMode ? undefined : onLongPress}
          readOnly={fixtureMode}
        />
      );
      return fixtureMode ? (
        <BenchmarkRowPublication guid={item.guid} index={index} onPublished={onTopRowPublished}>
          {tile}
        </BenchmarkRowPublication>
      ) : (
        tile
      );
    },
    [fixtureMode, onLongPress, onTopRowPublished, openChat],
  );

  const onMarkAllRead = useCallback((): void => {
    showDialog('Mark All Read', 'Mark every conversation as read?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Mark All Read',
        onPress: () => void markAllChatsRead(accountLease),
      },
    ]);
  }, [accountLease]);

  // Typing in the bottom bar replaces the conversation list with the unified search results.
  const searching = search.trim().length > 0;
  // "Filter Unknown Senders": contact-less chats leave the main inbox for the Unknown Senders list.
  // Keep this defensive filter for lightweight test/legacy adapters that still return an
  // unfiltered array. Production has already filtered in SQL before applying the page limit.
  const visible = useMemo(
    () => (filterUnknown ? rows.filter((r) => r.hasKnownSender === 1) : rows),
    [rows, filterUnknown],
  );
  const unknownCount = filterUnknown ? (queriedUnknownCount ?? rows.length - visible.length) : 0;
  // Pinned chats render in a grid above the list (iOS).
  const pinSenderFilter = filterUnknown ? ('known' as const) : ('any' as const);
  const canReorderVisiblePins = activeFilterCount === 0;
  const pinned = useMemo(() => visible.filter((r) => r.isPinned), [visible]);
  const listData = useMemo(() => visible.filter((r) => !r.isPinned), [visible]);
  useEffect(() => {
    const index = benchmark?.scrollToIndex;
    const request = benchmark?.scrollRequest;
    const onScrollSettled = benchmark?.onScrollSettled;
    if (index == null || request == null || listData.length <= index) return;
    const frame = requestAnimationFrame(() => {
      const scroll = listRef.current?.scrollToIndex({ index, animated: false });
      if (scroll) {
        void scroll.then(
          () => onScrollSettled?.(request, true),
          () => onScrollSettled?.(request, false),
        );
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    benchmark?.onScrollSettled,
    benchmark?.scrollRequest,
    benchmark?.scrollToIndex,
    listData.length,
  ]);
  const onMovePinned = useCallback(
    (guid: string, adjacentGuid: string, direction: PinnedOrderMoveDirection): void => {
      void movePinnedChat(
        {
          chatGuid: guid,
          adjacentChatGuid: adjacentGuid,
          direction,
          sender: pinSenderFilter,
        },
        accountLease,
      );
    },
    [accountLease, pinSenderFilter],
  );
  const onPinnedLongPress = useCallback(
    (row: InboxRow): void => {
      const index = pinned.findIndex((candidate) => candidate.guid === row.guid);
      setActionTarget(
        toChatActionTarget(row, {
          earlierGuid: canReorderVisiblePins && index > 0 ? pinned[index - 1]?.guid : null,
          laterGuid: canReorderVisiblePins && index >= 0 ? pinned[index + 1]?.guid : null,
          sender: pinSenderFilter,
        }),
      );
    },
    [canReorderVisiblePins, pinSenderFilter, pinned],
  );

  const applyInboxFilters = useCallback(
    (next: InboxFilters): void => {
      void setInboxFilters(next);
      setFiltersVisible(false);
      // Applying a new bounded prefix is a user-requested view change. Start at its first row
      // instead of letting FlashList preserve a deep offset and immediately request another page.
      listRef.current?.scrollToTop({ animated: false });
    },
    [setInboxFilters],
  );

  // Reveal the bumped thread when ANY chat gets a NEWER message — yours or incoming — instead of
  // letting it land above a scrolled-down viewport (FlashList v2 anchors scroll position by
  // default). The trigger is the newest timestamp across ALL visible rows, PINNED INCLUDED:
  // keying off "the chat at row 0 changed identity" missed the single most common case in the
  // world — the conversation already at the top receiving another message — and for a pinned chat
  // the effect didn't even re-run (pinned rows are split out of listData into the header grid).
  // latest_message_date is MAX(date_created), so a delivery receipt / read marker / avatar or
  // localPath backfill leaves it unchanged and cannot fire this; only a real message raises it.
  // An OLDER chat surfacing (the top chat was archived or deleted) LOWERS it — also no scroll.
  // The inbox stays mounted under an open chat, so sending inside a thread reorders it here in the
  // background and it's already scrolled up by the time you return.
  const newestDate = useMemo(
    () => visible.reduce((m, r) => Math.max(m, r.latestMessageDate ?? 0), 0),
    [visible],
  );
  const prevNewestRef = useRef<number | null>(null);

  // THE CONVERGENCE LOOP — the same machine MessageList uses to stay at the newest message, minus
  // the parts the inbox doesn't need. A one-shot `scrollToTop({ animated: true })` from this
  // passive effect loses a race it cannot win: FlashList v2 defers its maintainVisibleContentPosition
  // offset correction by a commit, so it runs AFTER us and — through ReactScrollView's
  // scrollToPreservingMomentum → recreateFlingAnimation — CANCELS the in-flight animated scroll,
  // then scrolls to keep the OLD row 0 stationary, pushing the brand-new top chat above the fold
  // with no recovery. So a corrective scroll is `animated: false` and is RE-ISSUED until the user
  // takes over, from TWO triggers, because either one alone leaves a hole:
  //   - `onContentSizeChange` catches late row-height changes (a preview wrapping to two lines).
  //     It CANNOT catch a pure reorder: swapping two equal-height rows leaves the content height
  //     identical (FlashList's scroll anchor is absolutely positioned, so it adds nothing to it)
  //     and the event never fires — which is exactly the case this whole loop exists for.
  //   - one deferred re-issue a frame later, which lands AFTER FlashList's deferred correction
  //     commit and so undoes the "keep the old row 0 stationary" nudge for that reorder case.
  //     A frame is enough because the correction is committed from a child layout effect one
  //     commit behind us, not on a timer.
  // `animated: true` stays reserved for user-initiated scrolls.
  //
  // The loop is TIME-BOUNDED as well as drag-bounded, so "armed" is a DEADLINE, not a flag. A drag
  // is the only disarm a finger can produce, but plenty of scrolls never involve one — TalkBack's
  // swipe-to-next-item moves the list through ACTION_SCROLL_FORWARD, which emits no drag — so a
  // flag left true would keep yanking that reader back to row 0 on every later content-size change,
  // with no gesture available to stop it. Every legitimate re-land (the deferred correction, a late
  // row measurement, a two-line preview) happens within a frame or two of the message, so the
  // window keeps all of the convergence benefit and none of the long tail. A deadline rather than a
  // timer because there is then nothing pending to cancel — it simply stops being true.
  const armedUntilRef = useRef(0);
  const topRaf = useRef<number | null>(null);
  const requestScrollToTop = useCallback((): void => {
    armedUntilRef.current = Date.now() + SCROLL_TO_TOP_WINDOW_MS;
    listRef.current?.scrollToTop({ animated: false });
    if (topRaf.current != null) cancelAnimationFrame(topRaf.current);
    topRaf.current = requestAnimationFrame(() => {
      topRaf.current = null;
      if (Date.now() < armedUntilRef.current) listRef.current?.scrollToTop({ animated: false });
    });
  }, []);
  const onContentSizeChange = useCallback((): void => {
    if (Date.now() < armedUntilRef.current) listRef.current?.scrollToTop({ animated: false });
  }, []);
  // A finger-down drag is the one signal programmatic scrolls never emit, so it is the one thing
  // allowed to end the loop early — the user has taken over the list. Drop the pending frame with
  // it so nothing is left in flight to fight the drag.
  const onScrollBeginDrag = useCallback((): void => {
    armedUntilRef.current = 0;
    if (topRaf.current != null) cancelAnimationFrame(topRaf.current);
    topRaf.current = null;
  }, []);
  // Unmount: a late frame must not scroll a list that no longer exists.
  useEffect(
    () => () => {
      if (topRaf.current != null) cancelAnimationFrame(topRaf.current);
    },
    [],
  );

  // COMING BACK to the inbox re-lands it at the top, exactly as if it had just been opened. The
  // loop above only fires for a message it actually WATCHED arrive, and that is precisely the case
  // that fails here: the texts land while you are inside a chat or the app is backgrounded, the
  // list reorders under a viewport that is scrolled down, and by the time you look at it the arm
  // window closed long ago with nothing left to re-issue the scroll. Hanging a re-land off the
  // RETURN event instead makes it unconditional — you can't come back to a stale position, whether
  // or not the screen was awake to see the message that made it stale. Two triggers, because
  // neither implies the other:
  //   - FOCUS: back from a chat / settings / archived. The inbox stayed MOUNTED underneath and kept
  //     its scroll offset, so nothing else would ever move it.
  //   - AppState 'active': the app was backgrounded with the inbox already on screen, so focus was
  //     never lost and useFocusEffect does not re-fire at all.
  // Both go through requestScrollToTop, so they inherit its convergence + drag-disarm behavior; a
  // drag still hands the list straight back to the user. While searching the FlashList isn't
  // rendered at all and `listRef.current` is null, so both are no-ops there.
  //
  // The screen also "gains focus" on MOUNT, and that one focus is not a return: the list is already
  // at the top and the first data burst is still landing, so arming the loop over it would only
  // fight the initial load. Skipped by a ref rather than by not registering, because every LATER
  // focus on the same mounted screen is exactly the case this exists for.
  const focusedOnceRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      setScreenFocused(true);
      if (!focusedOnceRef.current) {
        focusedOnceRef.current = true;
      } else {
        requestScrollToTop();
      }
      return () => setScreenFocused(false);
    }, [requestScrollToTop]),
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s: AppStateStatus) => {
      if (s === 'active') requestScrollToTop();
    });
    return () => sub.remove();
  }, [requestScrollToTop]);

  useEffect(() => {
    const prev = prevNewestRef.current;
    // The baseline is a monotonic HIGH-WATER MARK — never null, never lower than it has been.
    // Never null: `useReactiveQuery` sets `data: null` on ANY query error and the screen maps that
    // to an empty list, so a single failed re-query would reset the baseline and make the next
    // successful pass merely re-seed — swallowing a genuine bump. Never lower: `newestDate` is a
    // max over the CURRENTLY VISIBLE rows, and that SET changes for reasons that are not messages
    // — toggling "Filter Unknown Senders", a background contacts sync flipping a chat's
    // hasKnownSender 0→1, un-archiving an old thread. Each of those shrinks then re-grows the max,
    // and a non-monotonic baseline reads the re-grow as a brand-new message and yanks the list.
    if (newestDate > 0) prevNewestRef.current = Math.max(prev ?? 0, newestDate);
    // First pass seeds only. The baseline keeps advancing while searching (the list is swapped for
    // SearchResultsView then), so leaving search can never fire a stale scroll.
    if (searching || newestDate === 0 || prev == null) return;
    if (newestDate > prev) requestScrollToTop();
  }, [newestDate, searching, requestScrollToTop]);

  // The large title + actions stay PINNED at the top.
  const titleRow = (
    <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
      <View style={styles.titleRow}>
        <Text style={[styles.largeTitle, { color: theme.color.label }]}>Messages</Text>
        {!fixtureMode ? (
          <View style={styles.headerActions}>
            <Pressable
              onPress={onMarkAllRead}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Mark all read"
            >
              <Icon
                name="checkmark-done-outline"
                size={24}
                color={theme.color.tint}
                style={styles.headerIcon}
              />
            </Pressable>
            {newChatAvailable ? (
              <Pressable
                onPress={() => router.push('/new-chat')}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="New message"
              >
                <Icon
                  name="create-outline"
                  size={24}
                  color={theme.color.tint}
                  style={styles.headerIcon}
                />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => router.push('/settings')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Settings"
            >
              <Icon
                name="settings-outline"
                size={24}
                color={theme.color.tint}
                style={styles.headerIcon}
              />
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );

  // The pinned-chats grid scrolls WITH the list (it's content, like iOS).
  const listHeader =
    !fixtureMode && pinned.length > 0 ? (
      <View style={styles.pinnedWrap}>
        <PinnedGrid
          rows={pinned}
          onPress={openChat}
          onLongPress={onPinnedLongPress}
          onMove={canReorderVisiblePins ? onMovePinned : undefined}
        />
      </View>
    ) : null;

  const ListFooter = (
    <>
      {unknownCount > 0 ? (
        <Pressable
          onPress={() => router.push('/unknown-senders')}
          style={styles.archivedRow}
          accessibilityRole="button"
          accessibilityLabel={`Unknown senders, ${unknownCount} conversations`}
        >
          <View style={styles.archivedInner}>
            <Icon name="help-circle-outline" size={16} color={theme.color.secondaryLabel} />
            <Text style={[styles.archivedText, { color: theme.color.secondaryLabel }]}>
              Unknown Senders ({unknownCount})
            </Text>
          </View>
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => router.push('/archived')}
        style={styles.archivedRow}
        accessibilityRole="button"
        accessibilityLabel="Archived conversations"
      >
        <View style={styles.archivedInner}>
          <Icon name="archive-outline" size={16} color={theme.color.secondaryLabel} />
          <Text style={[styles.archivedText, { color: theme.color.secondaryLabel }]}>Archived</Text>
        </View>
      </Pressable>
    </>
  );

  // The search bar lives at the BOTTOM, inside the KeyboardAvoidingView below — its `padding`
  // behavior lifts the bar above the keyboard. The bottom reservation is the UNION of the keyboard
  // and the nav bar, never their sum: the keyboard's inset already spans the nav-bar strip, so
  // reserving `insets.bottom` on top of whatever lifted the bar double-counts it and leaves an
  // empty band above the keyboard. Same rule (and the same removed `keyboardVerticalOffset`
  // counterweight) as the chat composer — see Composer.tsx's paddingBottom for the full story.
  // The keyboard-up value is 0, not the composer's 8, ON PURPOSE: it is what the old
  // offset/reservation pair already worked out to here, so the bar looks exactly as it does today
  // and this stays a pure bug fix for a screen nobody reported a problem with.
  const searchBar = (
    <View
      style={[
        styles.searchBar,
        {
          paddingBottom: kbVisible ? 0 : Math.max(insets.bottom, 10),
          borderTopColor: theme.color.separator,
          backgroundColor: theme.color.background,
        },
      ]}
    >
      <View style={styles.searchRow}>
        <View style={styles.searchWrap}>
          <TextInput
            {...textInputAccentProps(theme)}
            placeholder="Search messages & chats"
            placeholderTextColor={theme.color.tertiaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            value={search}
            maxLength={256}
            onChangeText={(value) => setSearch(boundGlobalSearchInput(value))}
            style={[
              styles.searchInput,
              { color: theme.color.label, backgroundColor: theme.color.secondaryBackground },
            ]}
          />
          {search.length > 0 ? (
            <Pressable
              onPress={() => setSearch('')}
              hitSlop={10}
              style={styles.clearButton}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
            >
              <Icon name="close" size={16} color={theme.color.tertiaryLabel} />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          onPress={() => setFiltersVisible(true)}
          style={[
            styles.filterButton,
            {
              backgroundColor:
                activeFilterCount > 0 ? `${theme.color.tint}22` : theme.color.secondaryBackground,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={
            activeFilterCount > 0
              ? `Conversation filters, ${activeFilterCount} active`
              : 'Conversation filters'
          }
          accessibilityHint="Filters the conversation list; search results are unchanged"
        >
          <Icon
            name={activeFilterCount > 0 ? 'funnel' : 'funnel-outline'}
            size={19}
            color={activeFilterCount > 0 ? theme.color.tint : theme.color.secondaryLabel}
          />
          {activeFilterCount > 0 ? (
            <View style={[styles.filterBadge, { backgroundColor: theme.color.tint }]}>
              <Text style={[styles.filterBadgeText, { color: readableTextOn(theme.color.tint) }]}>
                {activeFilterCount}
              </Text>
            </View>
          ) : null}
        </Pressable>
      </View>
    </View>
  );

  return (
    <Screen>
      <KeyboardAvoidingView style={styles.flex} behavior="padding" enabled={kbVisible}>
        {titleRow}
        {!fixtureMode && !searching ? <InboxFolderChips /> : null}
        <View style={styles.list}>
          {searching ? (
            <SearchResultsView query={search} accountLease={accountLease} />
          ) : (
            <FlashList
              ref={listRef}
              data={listData}
              keyExtractor={(r: InboxRow) => r.guid}
              refreshControl={fixtureMode ? undefined : refreshControl}
              renderItem={renderInboxItem}
              ListHeaderComponent={listHeader}
              // Shown even when the visible list is empty: with every chat archived or from an
              // unknown sender, these links are the only way to reach them.
              ListFooterComponent={!fixtureMode && !isLoading ? ListFooter : null}
              ItemSeparatorComponent={InboxSeparator}
              // The convergence loop (see requestScrollToTop): re-issue the corrective scroll on
              // every content-size change until a drag — or the arm window closing — hands the
              // list back to the user.
              onContentSizeChange={onContentSizeChange}
              onScrollBeginDrag={onScrollBeginDrag}
              onViewableItemsChanged={fixtureMode ? onViewableItemsChanged : undefined}
              viewabilityConfig={fixtureMode ? BENCHMARK_VIEWABILITY_CONFIG : undefined}
              onEndReached={hasMore ? loadMore : undefined}
              onEndReachedThreshold={0.5}
              ListEmptyComponent={
                pinned.length > 0 ? null : isLoading ? (
                  <View style={styles.center}>
                    <ActivityIndicator color={theme.color.tint} />
                  </View>
                ) : (
                  <View style={styles.center}>
                    <Text style={[styles.emptyText, { color: theme.color.secondaryLabel }]}>
                      {error
                        ? `Couldn’t load conversations`
                        : activeFilterCount > 0
                          ? 'No conversations match these filters'
                          : 'No Conversations'}
                    </Text>
                  </View>
                )
              }
              contentContainerStyle={styles.listContent}
            />
          )}
        </View>
        {fixtureMode ? null : searchBar}
      </KeyboardAvoidingView>
      {fixtureMode ? null : (
        <ChatActionsSheet target={actionTarget} onClose={() => setActionTarget(null)} />
      )}
      {!fixtureMode && filtersVisible ? (
        <InboxFiltersSheet
          filters={inboxFilters}
          senderLocked={filterUnknown}
          onApply={applyInboxFilters}
          onClose={() => setFiltersVisible(false)}
        />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { paddingHorizontal: 16, paddingBottom: 8 },
  list: { flex: 1 },
  pinnedWrap: { paddingHorizontal: 16 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  largeTitle: { fontSize: 34, fontWeight: '700', marginBottom: 10 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  headerIcon: { marginBottom: 10 },
  // Bottom search bar. Relative wrapper so the clear ✕ can overlay the field's right edge;
  // paddingRight on the input keeps typed text from running under it.
  searchBar: { paddingHorizontal: 12, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchWrap: { flex: 1, justifyContent: 'center' },
  searchInput: {
    // `minHeight` + explicit vertical padding, NEVER a fixed `height`: system font scaling
    // multiplies the 16pt text but cannot shrink a hard 38dp box, so at Android's larger
    // accessibility sizes the placeholder/typed text was clipped top AND bottom (verified on
    // device at font_scale 1.5 — "Search messages & chats" lost the tops and tails of its
    // glyphs). The composer's own input already grows this way, which is why it scaled fine.
    // At normal scales the text is ~21dp + 12dp padding < 38, so minHeight still wins and the
    // field looks exactly as before.
    minHeight: 38,
    paddingVertical: 6,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingRight: 38,
    fontSize: 16,
  },
  clearButton: {
    position: 'absolute',
    right: 10,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  filterButton: {
    width: 44,
    minHeight: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBadge: {
    position: 'absolute',
    right: 3,
    top: 3,
    minWidth: 16,
    minHeight: 16,
    paddingHorizontal: 3,
    paddingVertical: 1,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBadgeText: { fontSize: 10, fontWeight: '700', fontVariant: ['tabular-nums'] },
  listContent: { paddingBottom: 24 },
  center: { paddingTop: 80, alignItems: 'center' },
  emptyText: { fontSize: 16 },
  archivedRow: { alignItems: 'center', paddingVertical: 16 },
  archivedInner: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  archivedText: { fontSize: 15, fontWeight: '500' },
});
