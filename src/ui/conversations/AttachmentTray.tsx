import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
// SDK 57's root expo-media-library is the class-based API (async getters, MediaType.VIDEO); the
// /legacy entry keeps the imperative getAssetsAsync + plain-property Assets we use here.
import * as MediaLibrary from 'expo-media-library/legacy';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { logger } from '@core/secure';
import { subscribeRealtimeGenerationInvalidation } from '@/services/realtime/deliveryCoordinator';
import { Icon } from '../primitives';
import { readableTextOn, useTheme } from '../theme';
import { showToast } from '../toast/toastStore';
import { useScreenAccountLease } from '@ui/hooks/useScreenAccountLease';
import { saveCameraCaptureChat } from '@/services/cameraCapture';
import { GATOR_ALBUM } from '@/services/media';
import { rememberTrayPreview } from './trayPreview';

/** A photo/video/file the composer has staged but not yet sent (shape sendImages accepts). */
export interface PendingAttachment {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  /** Preserved while a native-owned transient file moves into ordinary attachment storage. */
  origin?: 'paste' | 'share';
  /** Stable native-share manifest ordinal used only for crash-safe handoff receipts. */
  shareItemIndex?: number;
}

export const ATTACHMENT_TRAY_HEIGHT = 104;
const THUMB = 84;
const INITIAL_THUMBS = 8;
const TRAY_ASSETS = 40;
// A large auto-save backlog can hold hundreds of the newest files, so read well past it.
const TRAY_PAGE_SIZE = 120;
const TRAY_MAX_PAGES = 8;

function isGatorAlbumAsset(asset: MediaLibrary.Asset): boolean {
  let path = asset.uri;
  try {
    path = decodeURIComponent(asset.uri);
  } catch {
    // Keep the raw URI.
  }
  return path.includes(`/Pictures/${GATOR_ALBUM}/`);
}

/**
 * The tray thumbnail's source. On Android a numeric asset id is the MediaStore row, so the strip
 * loads `content://media/external/{images|video}/media/<id>`: Android serves it through its own
 * media permission and small cached thumbnails. The asset's file path left some tiles blank on the
 * owner's Samsung (the same tiles every time, across formats) while sending those photos worked.
 */
export function trayThumbnailUri(
  asset: Pick<MediaLibrary.Asset, 'id' | 'uri' | 'mediaType'>,
): string {
  if (Platform.OS !== 'android' || !/^\d+$/.test(asset.id)) return asset.uri;
  const kind = asset.mediaType === MediaLibrary.MediaType.video ? 'video' : 'images';
  return `content://media/external/${kind}/media/${asset.id}`;
}
type MediaPermissionState =
  'checking' | 'rationale' | 'requesting' | 'granted' | 'retry' | 'settings' | 'unavailable';

function hasMediaAccess(permission: {
  granted: boolean;
  accessPrivileges?: 'all' | 'limited' | 'none';
}): boolean {
  return permission.granted || permission.accessPrivileges === 'limited';
}

/** Best-effort MIME from a filename extension (MediaLibrary doesn't hand back a mimeType). */
function mimeFromName(name: string, isVideo: boolean): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    heic: 'image/heic',
    heif: 'image/heif',
    avif: 'image/avif',
    webp: 'image/webp',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    m4v: 'video/x-m4v',
  };
  return map[ext] ?? (isVideo ? 'video/mp4' : 'image/jpeg');
}

// "Not Now" on the first-run explanation lasts until the app restarts. Android hasn't asked yet, so
// its status stays undetermined; without this the explanation reopened on every tray open.
let photoPromptDismissed = false;

/** Test hook: start each test as if the app had just launched. */
export function forgetPhotoPromptDismissal(): void {
  photoPromptDismissed = false;
}

/** A picked file's byte size, or null (after saying so) when it cannot be read for sending. */
async function readableImageSize(uri: string, isCurrent: () => boolean): Promise<number | null> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!isCurrent()) return null;
    if (info.exists && Number.isSafeInteger(info.size) && info.size > 0) return info.size;
  } catch {
    // An inaccessible media-library URI is not eligible for a new one-shot send.
  }
  if (isCurrent()) showToast('Couldn’t read this photo for sending');
  return null;
}

/**
 * Turn a system-camera result into a composer attachment, or null when it can't be staged. Shared
 * by a live capture and a photo recovered after Android killed Gator behind the camera.
 */
export async function pendingFromCameraAsset(
  a: ImagePicker.ImagePickerAsset,
  imessageImageOnly: boolean,
  isCurrent: () => boolean,
  /** The FP-006 restored iMessage route also takes a video (its bytes are still measured). */
  imessageVideoAllowed = false,
): Promise<PendingAttachment | null> {
  const isVideo = a.type === 'video';
  if (imessageImageOnly && !imessageVideoAllowed && isVideo) return null;
  const size =
    imessageImageOnly && !(a.fileSize && a.fileSize > 0)
      ? await readableImageSize(a.uri, isCurrent)
      : (a.fileSize ?? 0);
  if (size === null || !isCurrent()) return null;
  return {
    uri: a.uri,
    name: a.fileName ?? `capture.${isVideo ? 'mp4' : 'jpg'}`,
    mimeType: a.mimeType ?? mimeFromName(a.fileName ?? (isVideo ? '.mp4' : '.jpg'), isVideo),
    size,
    width: a.width,
    height: a.height,
  };
}

interface AttachmentTrayProps {
  /** Stage a selected device photo/video onto the composer's pending list. */
  onPick: (item: PendingAttachment) => void;
  /** Open the document picker for non-media files (PDFs, etc.). */
  onPickFiles: () => void;
  /** Pick a device contact and send it as a card. Omitted when the server can't build vCards, so
   *  the "Contact" button appears only when its RCS chat supports interactive attachments. */
  onPickContact?: () => void;
  /** Confirm and send one foreground-acquired current location. */
  onShareLocation?: () => void;
  /** FP-006: open the composer's subject line. Omitted where subjects are not offered. */
  onAddSubject?: () => void;
  /** Show or hide the composer's bold/italic/underline/strikethrough row. Omitted where
   *  formatted text is not offered. */
  onFormat?: () => void;
  /** False when the tray exists only for non-media actions such as Location. */
  mediaEnabled?: boolean;
  /** The first iMessage upload slice accepts a single bounded still image with known bytes. */
  imessageImageOnly?: boolean;
  /** With imessageImageOnly: the FP-006 restored route also takes a video with known bytes. */
  imessageVideoAllowed?: boolean;
  /** The chat this tray belongs to, recorded before the camera opens so a photo taken while
   *  Android killed Gator can be put back into this chat's composer (see pendingCameraCapture). */
  cameraChatGuid?: string;
}

/**
 * Inline attachment tray — a horizontal strip of the device's recent photos/videos plus a
 * "Files" button. Replaces the old Alert→system-picker popup: tapping a thumbnail stages it as
 * a pending preview in the composer (no modal). Reads media-library permission on first open,
 * explains the optional access in-app, and only launches Android's prompt after Continue.
 */
export function AttachmentTray({
  onPick,
  onPickFiles,
  onPickContact,
  onShareLocation,
  onAddSubject,
  onFormat,
  mediaEnabled = true,
  imessageImageOnly = false,
  imessageVideoAllowed = false,
  cameraChatGuid,
}: AttachmentTrayProps): React.JSX.Element {
  const theme = useTheme();
  const accountLease = useScreenAccountLease();
  const mountedRef = useRef(true);
  const awaitingSettingsRef = useRef(false);
  const mediaRequestInFlightRef = useRef(false);
  const [assets, setAssets] = useState<MediaLibrary.Asset[]>([]);
  // Only the first few thumbnails fit on screen beside the buttons. The rest are mounted (and
  // decoded) once the row is scrolled, so opening the tray does not decode 40 pictures at once.
  const [showAllAssets, setShowAllAssets] = useState(false);
  const [mediaPermission, setMediaPermission] = useState<MediaPermissionState>('checking');
  const [permissionDialogVisible, setPermissionDialogVisible] = useState(false);
  const [cameraPermissionIssue, setCameraPermissionIssue] = useState<
    'denied' | 'unavailable' | null
  >(null);
  const isCurrent = useCallback(
    () => mountedRef.current && accountLease.isCurrent(),
    [accountLease],
  );

  const loadAssets = useCallback(async (): Promise<void> => {
    if (!isCurrent()) return;
    try {
      const mediaType =
        imessageImageOnly && !imessageVideoAllowed
          ? [MediaLibrary.MediaType.photo]
          : [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video];
      // Pictures Gator auto-saved from chats are left out: they are received, not the user's own,
      // and a busy chat otherwise fills the whole tray with them. The library cannot exclude an
      // album, so read a few pages and drop them here.
      const own: MediaLibrary.Asset[] = [];
      let after: string | undefined;
      for (let page = 0; page < TRAY_MAX_PAGES && own.length < TRAY_ASSETS; page += 1) {
        const result = await MediaLibrary.getAssetsAsync({
          first: TRAY_PAGE_SIZE,
          after,
          mediaType,
          // Newest first by when the file last changed, which Android always records. "Date
          // taken" is empty for many screenshots, downloads and saved pictures, and sorting by it
          // put those after every camera photo, so they never made it into the tray.
          sortBy: [[MediaLibrary.SortBy.modificationTime, false]],
        });
        if (!isCurrent()) return;
        own.push(...result.assets.filter((asset) => !isGatorAlbumAsset(asset)));
        if (!result.hasNextPage) break;
        after = result.endCursor;
      }
      if (!isCurrent()) return;
      setAssets(own.slice(0, TRAY_ASSETS));
      setMediaPermission('granted');
      setPermissionDialogVisible(false);
    } catch (error) {
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] could not load media library', error);
      setMediaPermission('unavailable');
      setPermissionDialogVisible(true);
    }
  }, [imessageImageOnly, imessageVideoAllowed, isCurrent]);

  const inspectMediaPermission = useCallback(async (): Promise<void> => {
    if (!isCurrent()) return;
    try {
      // This is status-only. Android's prompt is owned exclusively by requestMediaPermission below.
      const permission = await MediaLibrary.getPermissionsAsync(false, ['photo', 'video']);
      if (!isCurrent()) return;
      if (hasMediaAccess(permission)) {
        await loadAssets();
        return;
      }
      const nextState =
        permission.status === 'undetermined'
          ? 'rationale'
          : permission.canAskAgain
            ? 'retry'
            : 'settings';
      setMediaPermission(nextState);
      // Explain once, before Android has asked. After the user said no, the access tile offers the
      // same explanation; opening it on every tray open would nag about optional access.
      if (nextState === 'rationale' && !photoPromptDismissed) setPermissionDialogVisible(true);
    } catch (error) {
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] could not check media-library permission', error);
      setMediaPermission('unavailable');
      setPermissionDialogVisible(true);
    }
  }, [isCurrent, loadAssets]);

  useEffect(() => {
    mountedRef.current = true;
    if (!mediaEnabled) {
      let cancelled = false;
      // Capability loss must clear any prior media result without synchronously cascading a render
      // from this effect. The local fence prevents this cleanup from racing a later re-enable.
      void Promise.resolve().then(() => {
        if (cancelled || !mountedRef.current) return;
        setAssets([]);
        setPermissionDialogVisible(false);
      });
      return () => {
        cancelled = true;
        mountedRef.current = false;
      };
    }
    const unsubscribeInvalidation = subscribeRealtimeGenerationInvalidation(
      accountLease.generation,
      () => {
        awaitingSettingsRef.current = false;
        mediaRequestInFlightRef.current = false;
        setAssets([]);
        setMediaPermission('checking');
        setPermissionDialogVisible(false);
      },
    );
    void (async () => {
      await inspectMediaPermission();
    })();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || !awaitingSettingsRef.current) return;
      awaitingSettingsRef.current = false;
      void inspectMediaPermission();
    });
    return () => {
      mountedRef.current = false;
      unsubscribeInvalidation();
      subscription.remove();
    };
  }, [accountLease.generation, inspectMediaPermission, mediaEnabled]);

  const requestMediaPermission = async (): Promise<void> => {
    if (!isCurrent() || mediaRequestInFlightRef.current) return;
    mediaRequestInFlightRef.current = true;
    // The purpose was already shown. Let Android own the foreground while its native prompt is
    // open so an interrupted native promise can never trap the user behind our local dialog.
    setPermissionDialogVisible(false);
    setMediaPermission('requesting');
    try {
      // Ask only for the two categories this tray renders. The SDK default also requests
      // READ_MEDIA_AUDIO, which has no matching user flow in Gator.
      const permission = await MediaLibrary.requestPermissionsAsync(false, ['photo', 'video']);
      if (!isCurrent()) return;
      if (hasMediaAccess(permission)) {
        await loadAssets();
        return;
      }
      setMediaPermission(permission.canAskAgain ? 'retry' : 'settings');
      setPermissionDialogVisible(true);
    } catch (error) {
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] could not request media-library permission', error);
      setMediaPermission('unavailable');
      setPermissionDialogVisible(true);
    } finally {
      mediaRequestInFlightRef.current = false;
    }
  };

  const openMediaSettings = async (): Promise<void> => {
    if (!isCurrent()) return;
    awaitingSettingsRef.current = true;
    setPermissionDialogVisible(false);
    try {
      await Linking.openSettings();
    } catch (error) {
      awaitingSettingsRef.current = false;
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] could not open app settings', error);
      setMediaPermission('unavailable');
      setPermissionDialogVisible(true);
    }
  };

  // Capture a fresh photo with the system camera and stage it (parity with the old composer's
  // camera button). CAMERA is already declared by the expo-camera plugin, so no rebuild is needed.
  const capture = async (): Promise<void> => {
    if (!isCurrent()) return;
    let permission: Awaited<ReturnType<typeof ImagePicker.requestCameraPermissionsAsync>>;
    try {
      permission = await ImagePicker.requestCameraPermissionsAsync();
    } catch (error) {
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] camera permission request failed', error);
      setCameraPermissionIssue('unavailable');
      return;
    }
    if (!isCurrent()) return;
    if (!permission.granted) {
      setCameraPermissionIssue('denied');
      return;
    }
    if (cameraPermissionIssue) setCameraPermissionIssue(null);
    if (cameraChatGuid) {
      // Android may kill Gator while the camera app is in front. Record the chat first, so the
      // restarted app knows whose composer the recovered photo belongs to.
      try {
        await saveCameraCaptureChat(cameraChatGuid, accountLease);
      } catch (e) {
        logger.warn('[attachment-tray] could not record the camera chat', e);
      }
      if (!isCurrent()) return;
    }
    try {
      // quality 1 keeps the camera's own file; anything lower decodes and re-encodes the whole
      // photo before the chip appears.
      const res = await ImagePicker.launchCameraAsync({ quality: 1 });
      if (!isCurrent()) return;
      const a = res.assets?.[0];
      if (res.canceled || !a) return;
      const item = await pendingFromCameraAsset(
        a,
        imessageImageOnly,
        isCurrent,
        imessageVideoAllowed,
      );
      if (item) onPick(item);
    } catch (e) {
      if (!isCurrent()) return;
      logger.warn('[attachment-tray] camera capture failed', e);
    } finally {
      // The camera answered in this process, so nothing is left to recover.
      if (cameraChatGuid) {
        void saveCameraCaptureChat('', accountLease).catch(() => {
          // Best-effort: a leftover record only makes a later chat open look for a result again.
        });
      }
    }
  };

  const pick = async (asset: MediaLibrary.Asset): Promise<void> => {
    if (!isCurrent()) return;
    const isVideo = asset.mediaType === MediaLibrary.MediaType.video;
    if (imessageImageOnly && !imessageVideoAllowed && isVideo) return;
    // getAssetInfoAsync resolves a readable file:// localUri (the raw asset uri can be a
    // non-readable content/ph reference). It can THROW under Android scoped storage / limited
    // photo access — if it does, fall back to the asset's own uri so the pick STILL stages
    // instead of silently vanishing (which reads to the user as "tapping does nothing").
    let uri = asset.uri;
    // On Android the listed uri is already the readable file path, and the full-info call re-reads
    // the media index and the file's EXIF before the chip can appear. Skip it there.
    if (!(Platform.OS === 'android' && uri.startsWith('file://'))) {
      try {
        const info = await MediaLibrary.getAssetInfoAsync(asset);
        if (!isCurrent()) return;
        if (info.localUri) uri = info.localUri;
      } catch (e) {
        if (!isCurrent()) return;
        logger.warn('[attachment-tray] getAssetInfoAsync failed; staging raw asset uri', e);
      }
    }
    if (!isCurrent()) return;
    const size = imessageImageOnly ? await readableImageSize(uri, isCurrent) : 0;
    if (size === null || !isCurrent()) return;
    if (!isVideo) rememberTrayPreview(uri, trayThumbnailUri(asset));
    onPick({
      uri,
      name: asset.filename,
      mimeType: mimeFromName(asset.filename, isVideo),
      size,
      width: asset.width,
      height: asset.height,
    });
  };

  const permissionPurpose =
    'Gator can show recent photos and videos here for you to attach. Access is optional; Camera and Files still work without it.';
  const permissionDetail =
    mediaPermission === 'retry'
      ? "Android previously denied access. Try again or open Gator's app settings."
      : mediaPermission === 'settings'
        ? "Android won't ask again. Open Gator's app settings to allow photos and videos."
        : mediaPermission === 'unavailable'
          ? "Gator couldn't check photo and video access. Check again or open Gator's app settings."
          : mediaPermission === 'requesting'
            ? "Waiting for Android's photo and video choice…"
            : null;
  const permissionRequestAction =
    mediaPermission === 'rationale'
      ? 'Continue'
      : mediaPermission === 'retry'
        ? 'Try Again'
        : mediaPermission === 'unavailable'
          ? 'Check Again'
          : null;
  const canOpenMediaSettings =
    mediaPermission === 'retry' ||
    mediaPermission === 'settings' ||
    mediaPermission === 'unavailable';

  const runPermissionRequestAction = (): void => {
    if (mediaPermission === 'unavailable') {
      setMediaPermission('checking');
      void inspectMediaPermission();
      return;
    }
    void requestMediaPermission();
  };

  return (
    <View style={[styles.wrap, { borderTopColor: theme.color.separator }]}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
        keyboardShouldPersistTaps="handled"
        testID="attachment-tray-row"
        onScrollBeginDrag={() => setShowAllAssets(true)}
      >
        {mediaEnabled ? (
          <>
            <Pressable
              onPress={() => void capture()}
              style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
              accessibilityRole="button"
              accessibilityLabel="Take a photo"
            >
              <Icon name="camera-outline" size={26} color={theme.color.tint} />
              <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Camera</Text>
            </Pressable>

            <Pressable
              onPress={() => {
                if (isCurrent()) onPickFiles();
              }}
              style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
              accessibilityRole="button"
              accessibilityLabel="Attach a file"
            >
              <Icon name="document-outline" size={26} color={theme.color.tint} />
              <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Files</Text>
            </Pressable>
          </>
        ) : null}

        {onShareLocation ? (
          <Pressable
            onPress={() => {
              if (isCurrent()) onShareLocation();
            }}
            style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
            accessibilityRole="button"
            accessibilityLabel="Send current location"
          >
            <Icon name="location-outline" size={26} color={theme.color.tint} />
            <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Location</Text>
          </Pressable>
        ) : null}

        {onAddSubject ? (
          <Pressable
            onPress={() => {
              if (isCurrent()) onAddSubject();
            }}
            style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
            accessibilityRole="button"
            accessibilityLabel="Add subject"
          >
            <Icon name="text-outline" size={26} color={theme.color.tint} />
            <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Subject</Text>
          </Pressable>
        ) : null}

        {onFormat ? (
          <Pressable
            onPress={() => {
              if (isCurrent()) onFormat();
            }}
            style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
            accessibilityRole="button"
            accessibilityLabel="Text formatting"
          >
            <Icon name="text" size={26} color={theme.color.tint} />
            <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Format</Text>
          </Pressable>
        ) : null}

        {onPickContact ? (
          <Pressable
            onPress={() => {
              if (isCurrent()) onPickContact();
            }}
            style={[styles.files, { backgroundColor: theme.color.secondaryBackground }]}
            accessibilityRole="button"
            accessibilityLabel="Send a contact"
          >
            <Icon name="person-outline" size={26} color={theme.color.tint} />
            <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Contact</Text>
          </Pressable>
        ) : null}

        {mediaEnabled && cameraPermissionIssue ? (
          <View style={styles.msg}>
            <Text style={[styles.msgText, { color: theme.color.secondaryLabel }]}>
              {cameraPermissionIssue === 'denied'
                ? 'Camera access was denied. Enable it in system settings to take a photo.'
                : "Gator couldn't request camera access. Try Camera again or check Gator's permission in system settings."}
            </Text>
          </View>
        ) : null}

        {mediaEnabled && mediaPermission === 'granted' ? (
          (showAllAssets ? assets : assets.slice(0, INITIAL_THUMBS)).map((a) => (
            <Pressable
              key={a.id}
              onPress={() => void pick(a)}
              style={styles.thumbWrap}
              accessibilityRole="button"
              accessibilityLabel={
                a.mediaType === MediaLibrary.MediaType.video ? 'Attach video' : 'Attach photo'
              }
            >
              <Image
                source={{ uri: trayThumbnailUri(a) }}
                style={styles.thumb}
                contentFit="cover"
                cachePolicy="memory-disk"
                recyclingKey={a.id}
              />
              {a.mediaType === MediaLibrary.MediaType.video ? (
                <View style={styles.videoBadge}>
                  <Icon name="videocam" size={12} color="#fff" />
                </View>
              ) : null}
            </Pressable>
          ))
        ) : mediaEnabled ? (
          <Pressable
            onPress={() => setPermissionDialogVisible(true)}
            disabled={mediaPermission === 'checking' || mediaPermission === 'requesting'}
            style={[
              styles.files,
              {
                backgroundColor: theme.color.secondaryBackground,
                opacity:
                  mediaPermission === 'checking' || mediaPermission === 'requesting' ? 0.55 : 1,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Review photo and video access"
            accessibilityState={{
              disabled: mediaPermission === 'checking' || mediaPermission === 'requesting',
            }}
          >
            <Icon name="images-outline" size={24} color={theme.color.tint} />
            <Text style={[styles.filesText, { color: theme.color.secondaryLabel }]}>Photos</Text>
          </Pressable>
        ) : null}
      </ScrollView>

      <Modal
        visible={
          mediaEnabled &&
          permissionDialogVisible &&
          mediaPermission !== 'checking' &&
          mediaPermission !== 'granted'
        }
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (mediaPermission !== 'requesting') setPermissionDialogVisible(false);
        }}
      >
        <View style={styles.dialogBackdrop}>
          <View
            style={[styles.dialog, { backgroundColor: theme.color.background }]}
            accessibilityViewIsModal
          >
            <Text style={[styles.dialogTitle, { color: theme.color.label }]}>
              Photos and videos
            </Text>
            <Text style={[styles.dialogMessage, { color: theme.color.secondaryLabel }]}>
              {permissionPurpose}
              {permissionDetail ? ` ${permissionDetail}` : ''}
            </Text>
            <View style={styles.dialogActions}>
              {mediaPermission !== 'requesting' ? (
                <Pressable
                  onPress={() => {
                    if (mediaPermission === 'rationale') photoPromptDismissed = true;
                    setPermissionDialogVisible(false);
                  }}
                  style={[
                    styles.dialogButton,
                    { backgroundColor: theme.color.secondaryBackground },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Not Now"
                >
                  <Text style={[styles.dialogButtonText, { color: theme.color.label }]}>
                    Not Now
                  </Text>
                </Pressable>
              ) : null}
              {canOpenMediaSettings ? (
                <Pressable
                  onPress={() => void openMediaSettings()}
                  style={[
                    styles.dialogButton,
                    { backgroundColor: theme.color.secondaryBackground },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Open Settings"
                >
                  <Text style={[styles.dialogButtonText, { color: theme.color.tint }]}>
                    Open Settings
                  </Text>
                </Pressable>
              ) : null}
              {permissionRequestAction ? (
                <Pressable
                  onPress={runPermissionRequestAction}
                  style={[styles.dialogButton, { backgroundColor: theme.color.tint }]}
                  accessibilityRole="button"
                  accessibilityLabel={permissionRequestAction}
                >
                  <Text
                    style={[styles.dialogButtonText, { color: readableTextOn(theme.color.tint) }]}
                  >
                    {permissionRequestAction}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { height: ATTACHMENT_TRAY_HEIGHT, borderTopWidth: StyleSheet.hairlineWidth },
  row: { alignItems: 'center', paddingHorizontal: 10, gap: 8 },
  files: {
    width: THUMB,
    height: THUMB,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  filesText: { fontSize: 12, fontWeight: '600' },
  thumbWrap: { width: THUMB, height: THUMB, borderRadius: 10, overflow: 'hidden' },
  thumb: { width: THUMB, height: THUMB },
  videoBadge: {
    position: 'absolute',
    bottom: 4,
    left: 4,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 8,
    padding: 2,
  },
  msg: { height: THUMB, justifyContent: 'center', paddingHorizontal: 12, maxWidth: 240 },
  msgText: { fontSize: 13 },
  dialogBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  dialog: { width: '100%', maxWidth: 420, borderRadius: 18, padding: 20, gap: 16 },
  dialogTitle: { fontSize: 20, fontWeight: '700' },
  dialogMessage: { fontSize: 16, lineHeight: 23 },
  dialogActions: { gap: 10 },
  dialogButton: {
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
    alignItems: 'center',
  },
  dialogButtonText: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
});
