/**
 * AttachmentTray (src/ui/conversations/AttachmentTray.tsx): the inline strip of recent device
 * photos/videos + Camera + Files buttons shown under the composer. This suite locks in the
 * USER-OBSERVABLE behavior derived from the source:
 *   - the Camera + Files buttons always render (they're outside the permission branch);
 *   - Files fires onPickFiles;
 *   - on granted (or limited) media access it loads recent assets and renders a thumbnail per
 *     asset, with a distinct a11y label for photos vs videos;
 *   - tapping a thumbnail stages it via onPick using the resolved localUri + a MIME derived from
 *     the filename extension (mimeFromName), with a raw-uri fallback when getAssetInfoAsync throws;
 *   - undetermined access shows an in-app rationale before the Android prompt;
 *   - denied access and media-load errors keep Camera/Files usable and offer recovery;
 *   - Camera: a successful capture stages via onPick; denied or failed camera permission and a
 *     cancelled capture stage nothing; a video capture with missing fields derives capture.mp4 / video/mp4.
 *
 * In-file mocks: expo-media-library/legacy + expo-image-picker (native modules) are stubbed so the
 * permission/asset/camera flows can be driven deterministically; expo-image (thumbnail renderer)
 * is stubbed to a plain host View.
 */
import React from 'react';
import {
  AppState,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  type AppStateStatus,
} from 'react-native';
import { act, renderWithTheme, screen, fireEvent, waitFor } from '../support/renderWithTheme';
import { logger } from '@core/secure';
import { readableTextOn } from '@ui/theme';

let mockLeaseCurrent = true;
let mockGenerationInvalidation: (() => void) | undefined;
const mockUnsubscribeInvalidation = jest.fn();

jest.mock('@/services/realtime/deliveryCoordinator', () => ({
  captureRealtimeDeliveryLease: () => ({
    generation: 1,
    isCurrent: () => mockLeaseCurrent,
  }),
  subscribeRealtimeGenerationInvalidation: (_generation: number, listener: () => void) => {
    mockGenerationInvalidation = listener;
    return mockUnsubscribeInvalidation;
  },
}));

jest.mock('expo-image', () => {
  // Jest requires these imports inside the hoisted mock factory.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return { Image: (props: Record<string, unknown>) => React.createElement(View, props) };
});

jest.mock('expo-media-library/legacy', () => ({
  MediaType: { photo: 'photo', video: 'video' },
  SortBy: { creationTime: 'creationTime', modificationTime: 'modificationTime' },
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  getAssetsAsync: jest.fn(),
  getAssetInfoAsync: jest.fn(),
}));

jest.mock('expo-image-picker', () => ({
  requestCameraPermissionsAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
}));

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(),
}));

// The camera-owner record lives in the account database; record the calls in order instead.
const mockCameraEvents: string[] = [];
jest.mock('@/services/cameraCapture', () => ({
  saveCameraCaptureChat: jest.fn(async (chatGuid: string) => {
    mockCameraEvents.push(`record:${chatGuid}`);
  }),
}));

// eslint-disable-next-line import/first
import {
  AttachmentTray,
  forgetPhotoPromptDismissal,
  trayThumbnailUri,
} from '@ui/conversations/AttachmentTray';
// eslint-disable-next-line import/first
import { trayPreviewUri } from '@ui/conversations/trayPreview';
// eslint-disable-next-line import/first
import * as MediaLibrary from 'expo-media-library/legacy';
// eslint-disable-next-line import/first
import * as ImagePicker from 'expo-image-picker';
// eslint-disable-next-line import/first
import * as FileSystem from 'expo-file-system/legacy';

const getPerm = MediaLibrary.getPermissionsAsync as unknown as jest.Mock;
const requestPerm = MediaLibrary.requestPermissionsAsync as unknown as jest.Mock;
const getAssets = MediaLibrary.getAssetsAsync as unknown as jest.Mock;
const getAssetInfo = MediaLibrary.getAssetInfoAsync as unknown as jest.Mock;
const requestCamera = ImagePicker.requestCameraPermissionsAsync as unknown as jest.Mock;
const launchCamera = ImagePicker.launchCameraAsync as unknown as jest.Mock;
const getFileInfo = FileSystem.getInfoAsync as unknown as jest.Mock;

afterEach(() => {
  mockLeaseCurrent = true;
  mockGenerationInvalidation = undefined;
  jest.restoreAllMocks();
});

/** A device photo asset as expo-media-library/legacy returns it. */
const PHOTO = {
  id: 'p1',
  uri: 'ph://p1',
  filename: 'IMG_1.jpg',
  mediaType: 'photo',
  width: 100,
  height: 80,
};
const VIDEO = {
  id: 'v1',
  uri: 'ph://v1',
  filename: 'clip.mov',
  mediaType: 'video',
  width: 640,
  height: 480,
};

function grantWith(assets: unknown[]): void {
  getPerm.mockResolvedValue({
    status: 'granted',
    granted: true,
    canAskAgain: true,
    accessPrivileges: 'all',
  });
  getAssets.mockResolvedValue({ assets });
}

/** After a denial the tray only shows its access tile; the user opens the explanation from it. */
async function openAccessReview(): Promise<void> {
  await fireEvent.press(
    await screen.findByRole('button', { name: 'Review photo and video access' }),
  );
}

async function waitForMediaCheckToSettle(): Promise<void> {
  await waitFor(() => expect(screen.queryByLabelText('Review photo and video access')).toBeNull());
}

beforeEach(() => {
  forgetPhotoPromptDismissal();
});

describe('AttachmentTray — always-visible controls', () => {
  it('renders the Camera and Files buttons regardless of permission', async () => {
    getPerm.mockResolvedValue({
      status: 'denied',
      granted: false,
      canAskAgain: false,
      accessPrivileges: 'none',
    });
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(screen.getByLabelText('Take a photo')).toBeTruthy();
    expect(screen.getByLabelText('Attach a file')).toBeTruthy();
    await openAccessReview();
    expect(await screen.findByLabelText('Open Settings')).toBeTruthy();
  });

  it('does not pop the access explanation up on every open after a denial', async () => {
    getPerm.mockResolvedValue({
      status: 'denied',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);

    expect(
      await screen.findByRole('button', { name: 'Review photo and video access' }),
    ).toBeTruthy();
    expect(screen.queryByText(/Gator can show recent photos and videos/)).toBeNull();
    expect(requestPerm).not.toHaveBeenCalled();
  });

  it('lists the newest files by modification time, so screenshots and downloads are included', async () => {
    grantWith([PHOTO]);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findByLabelText('Attach photo')).toBeTruthy();
    expect(getAssets).toHaveBeenCalledWith(
      expect.objectContaining({ sortBy: [['modificationTime', false]] }),
    );
  });

  it("leaves out Gator's auto-saved pictures and reads on to fill the tray with the user's own", async () => {
    getPerm.mockResolvedValue({ granted: true, canAskAgain: true, accessPrivileges: 'all' });
    const saved = (n: number): typeof PHOTO => ({
      ...PHOTO,
      id: `g${n}`,
      uri: `file:///storage/emulated/0/Pictures/Gator/g${n}.jpg`,
    });
    getAssets
      .mockResolvedValueOnce({ assets: [saved(1), saved(2)], hasNextPage: true, endCursor: 'c1' })
      .mockResolvedValueOnce({
        assets: [saved(3), { ...PHOTO, uri: 'file:///storage/emulated/0/DCIM/Screenshots/s.png' }],
        hasNextPage: false,
        endCursor: 'c2',
      });
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findAllByLabelText('Attach photo')).toHaveLength(1);
    expect(getAssets).toHaveBeenCalledTimes(2);
    expect(getAssets).toHaveBeenLastCalledWith(expect.objectContaining({ after: 'c1' }));
  });

  it('mounts only the first thumbnails until the row is scrolled', async () => {
    grantWith(Array.from({ length: 20 }, (_, i) => ({ ...PHOTO, id: `p${i}` })));
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await waitFor(() => expect(screen.getAllByLabelText('Attach photo')).toHaveLength(8));

    await fireEvent(screen.getByTestId('attachment-tray-row'), 'scrollBeginDrag');
    await waitFor(() => expect(screen.getAllByLabelText('Attach photo')).toHaveLength(20));
  });

  it('fires onPickFiles when Files is tapped', async () => {
    const onPickFiles = jest.fn();
    grantWith([]);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={onPickFiles} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Attach a file'));
    expect(onPickFiles).toHaveBeenCalledTimes(1);
  });
});

describe('AttachmentTray — media library', () => {
  it('checks photo/video status without requesting the audio library or opening a prompt', async () => {
    grantWith([]);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await waitFor(() => expect(getPerm).toHaveBeenCalledWith(false, ['photo', 'video']));
    await waitForMediaCheckToSettle();
    expect(requestPerm).not.toHaveBeenCalled();
  });

  it('explains optional access before Continue launches Android photo/video permission', async () => {
    getPerm.mockResolvedValue({
      status: 'undetermined',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });
    requestPerm.mockResolvedValue({
      status: 'granted',
      granted: true,
      canAskAgain: true,
      accessPrivileges: 'all',
    });
    getAssets.mockResolvedValue({ assets: [] });

    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(
      await screen.findByText(
        'Gator can show recent photos and videos here for you to attach. Access is optional; Camera and Files still work without it.',
      ),
    ).toBeTruthy();
    expect(requestPerm).not.toHaveBeenCalled();
    const continueButton = StyleSheet.flatten(
      screen.getByRole('button', { name: 'Continue' }).props.style,
    ) as { backgroundColor?: string };
    const continueText = StyleSheet.flatten(screen.getByText('Continue').props.style) as {
      color?: string;
    };
    if (typeof continueButton.backgroundColor !== 'string') throw new Error('Expected a fill');
    expect(continueText.color).toBe(readableTextOn(continueButton.backgroundColor));

    await fireEvent.press(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(requestPerm).toHaveBeenCalledWith(false, ['photo', 'video']));
    await waitFor(() => expect(getAssets).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Photos and videos')).toBeNull());
  });

  it('does not reopen the first-run explanation after Not Now, but keeps it on the access tile', async () => {
    getPerm.mockResolvedValue({
      status: 'undetermined',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });
    const first = await renderWithTheme(
      <AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />,
    );
    await fireEvent.press(await screen.findByRole('button', { name: 'Not Now' }));
    await waitFor(() => expect(screen.queryByText('Photos and videos')).toBeNull());
    await first.unmount();

    // Opening the tray again: no pop-up, and Android's prompt is never launched on its own.
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await waitFor(() => expect(getPerm).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole('button', { name: 'Review photo and video access' }),
    ).toBeTruthy();
    expect(screen.queryByText('Photos and videos')).toBeNull();
    await openAccessReview();
    expect(await screen.findByText('Photos and videos')).toBeTruthy();
    expect(requestPerm).not.toHaveBeenCalled();
  });

  it('renders a thumbnail per asset with photo/video-specific labels', async () => {
    grantWith([PHOTO, VIDEO]);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findByLabelText('Attach photo')).toBeTruthy();
    expect(screen.getByLabelText('Attach video')).toBeTruthy();
  });

  it('loads assets under SDK 57 LIMITED access', async () => {
    getPerm.mockResolvedValue({
      status: 'granted',
      granted: true,
      canAskAgain: true,
      accessPrivileges: 'limited',
    });
    getAssets.mockResolvedValue({ assets: [PHOTO] });
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findByLabelText('Attach photo')).toBeTruthy();
  });

  it('stages a tapped photo via onPick with the resolved localUri and jpeg MIME', async () => {
    grantWith([PHOTO]);
    getAssetInfo.mockResolvedValue({ localUri: 'file://real/IMG_1.jpg' });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await fireEvent.press(await screen.findByLabelText('Attach photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith({
        uri: 'file://real/IMG_1.jpg',
        name: 'IMG_1.jpg',
        mimeType: 'image/jpeg',
        size: 0,
        width: 100,
        height: 80,
      }),
    );
  });

  it('stats a media-library photo before staging it for the narrow iMessage path', async () => {
    grantWith([PHOTO]);
    getAssetInfo.mockResolvedValue({ localUri: 'file://real/IMG_1.jpg' });
    getFileInfo.mockResolvedValue({ exists: true, size: 321 });
    const onPick = jest.fn();
    await renderWithTheme(
      <AttachmentTray onPick={onPick} onPickFiles={jest.fn()} imessageImageOnly />,
    );
    await fireEvent.press(await screen.findByLabelText('Attach photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ size: 321 })),
    );
    expect(getFileInfo).toHaveBeenCalledWith('file://real/IMG_1.jpg');
    expect(getAssets).toHaveBeenCalledWith(
      expect.objectContaining({ mediaType: [MediaLibrary.MediaType.photo] }),
    );
  });

  it('derives a quicktime MIME for a .mov video and stages it', async () => {
    grantWith([VIDEO]);
    getAssetInfo.mockResolvedValue({ localUri: 'file://real/clip.mov' });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await fireEvent.press(await screen.findByLabelText('Attach video'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'file://real/clip.mov', mimeType: 'video/quicktime' }),
      ),
    );
  });

  it.each([
    ['IMG_2.heif', 'image/heif'],
    ['IMG_3.avif', 'image/avif'],
  ])('labels a %s photo as %s instead of JPEG', async (filename, mimeType) => {
    grantWith([{ ...PHOTO, filename }]);
    getAssetInfo.mockResolvedValue({ localUri: `file://real/${filename}` });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await fireEvent.press(await screen.findByLabelText('Attach photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: filename, mimeType })),
    );
  });

  it('stages an Android file path at once, without the full-info lookup', async () => {
    const restore = jest.replaceProperty(Platform, 'OS', 'android');
    try {
      grantWith([
        {
          ...PHOTO,
          id: '42',
          uri: 'file:///storage/emulated/0/Pictures/Screenshots/s.png',
          filename: 's.png',
        },
      ]);
      const onPick = jest.fn();
      await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
      await fireEvent.press(await screen.findByLabelText('Attach photo'));
      await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
      expect(getAssetInfo).not.toHaveBeenCalled();
      // The staged chip reuses the tray's small thumbnail instead of decoding the original.
      expect(trayPreviewUri('file:///storage/emulated/0/Pictures/Screenshots/s.png')).toBe(
        'content://media/external/images/media/42',
      );
      expect(onPick.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ uri: 'file:///storage/emulated/0/Pictures/Screenshots/s.png' }),
      );
    } finally {
      restore.restore();
    }
  });

  it('falls back to the raw asset uri when getAssetInfoAsync throws', async () => {
    grantWith([PHOTO]);
    const error = new Error('scoped storage');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    getAssetInfo.mockRejectedValue(error);
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await fireEvent.press(await screen.findByLabelText('Attach photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ uri: 'ph://p1' })),
    );
    expect(warn).toHaveBeenCalledWith(
      '[attachment-tray] getAssetInfoAsync failed; staging raw asset uri',
      error,
    );
  });

  it('keeps Camera and Files usable and opens Settings after permanent denial', async () => {
    getPerm.mockResolvedValue({
      status: 'denied',
      granted: false,
      canAskAgain: false,
      accessPrivileges: 'none',
    });
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await openAccessReview();
    expect(await screen.findByText(/Android won't ask again/)).toBeTruthy();
    expect(screen.getByText(/Gator can show recent photos and videos/)).toBeTruthy();
    expect(screen.getByLabelText('Take a photo')).toBeTruthy();
    expect(screen.getByLabelText('Attach a file')).toBeTruthy();
    expect(screen.queryByLabelText('Attach photo')).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Open Settings' }));
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));
  });

  it('repeats the purpose and offers retry plus Settings after an ordinary denial', async () => {
    getPerm.mockResolvedValue({
      status: 'denied',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });
    requestPerm.mockResolvedValue({
      status: 'denied',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });

    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await openAccessReview();
    expect(await screen.findByText(/Gator can show recent photos and videos/)).toBeTruthy();
    expect(screen.getByText(/Android previously denied access/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Settings' })).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(requestPerm).toHaveBeenCalledWith(false, ['photo', 'video']));
    expect(screen.getByText(/Gator can show recent photos and videos/)).toBeTruthy();
  });

  it('rechecks status without another prompt after returning from Settings', async () => {
    let onAppStateChange: ((state: AppStateStatus) => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      onAppStateChange = listener;
      return { remove: jest.fn() };
    });
    getPerm
      .mockResolvedValueOnce({
        status: 'denied',
        granted: false,
        canAskAgain: false,
        accessPrivileges: 'none',
      })
      .mockResolvedValueOnce({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        accessPrivileges: 'all',
      });
    getAssets.mockResolvedValue({ assets: [] });
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);

    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await openAccessReview();
    await fireEvent.press(await screen.findByRole('button', { name: 'Open Settings' }));
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));
    await act(async () => {
      onAppStateChange?.('active');
    });

    await waitFor(() => expect(getPerm).toHaveBeenCalledTimes(2));
    await waitForMediaCheckToSettle();
    expect(requestPerm).not.toHaveBeenCalled();
  });

  it('dismisses a visible rationale as soon as its account generation retires', async () => {
    getPerm.mockResolvedValue({
      status: 'undetermined',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });

    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findByText('Photos and videos')).toBeTruthy();
    mockLeaseCurrent = false;
    await act(async () => {
      mockGenerationInvalidation?.();
    });

    expect(screen.queryByText('Photos and videos')).toBeNull();
  });

  it('does not publish a granted result after the captured account retires', async () => {
    let resolveRequest!: (permission: unknown) => void;
    const pendingRequest = new Promise<unknown>((resolve) => {
      resolveRequest = resolve;
    });
    getPerm.mockResolvedValue({
      status: 'undetermined',
      granted: false,
      canAskAgain: true,
      accessPrivileges: 'none',
    });
    requestPerm.mockReturnValue(pendingRequest);

    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(requestPerm).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Photos and videos')).toBeNull();
    mockLeaseCurrent = false;
    await act(async () => {
      resolveRequest({
        status: 'granted',
        granted: true,
        canAskAgain: true,
        accessPrivileges: 'all',
      });
      await pendingRequest;
    });

    expect(getAssets).not.toHaveBeenCalled();
  });

  it('shows non-blocking recovery when the media load throws', async () => {
    const error = new Error('boom');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    getPerm.mockResolvedValue({
      status: 'granted',
      granted: true,
      canAskAgain: true,
      accessPrivileges: 'all',
    });
    getAssets.mockRejectedValue(error);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    expect(await screen.findByText(/Gator couldn't check photo and video access/)).toBeTruthy();
    expect(warn).toHaveBeenCalledWith('[attachment-tray] could not load media library', error);
  });
});

describe('AttachmentTray — contact button (capability-gated)', () => {
  it('does NOT render the Contact button when no onPickContact is provided', async () => {
    grantWith([]);
    await renderWithTheme(<AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    expect(screen.queryByLabelText('Send a contact')).toBeNull();
  });

  it('renders the Contact button and fires onPickContact when the handler is supplied', async () => {
    grantWith([]);
    const onPickContact = jest.fn();
    await renderWithTheme(
      <AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} onPickContact={onPickContact} />,
    );
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Send a contact'));
    expect(onPickContact).toHaveBeenCalledTimes(1);
  });
});

describe('AttachmentTray — current location button (capability-gated)', () => {
  it('renders a location-only tray without inspecting media and invokes the supplied action', async () => {
    const onShareLocation = jest.fn();
    await renderWithTheme(
      <AttachmentTray
        onPick={jest.fn()}
        onPickFiles={jest.fn()}
        onShareLocation={onShareLocation}
        mediaEnabled={false}
      />,
    );

    expect(getPerm).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Take a photo')).toBeNull();
    expect(screen.queryByLabelText('Attach a file')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Send current location'));
    expect(onShareLocation).toHaveBeenCalledTimes(1);
  });
});

describe('AttachmentTray — subject button (FP-006, capability-gated)', () => {
  it('shows "Subject" only when offered and opens it without inspecting media', async () => {
    const onAddSubject = jest.fn();
    const view = await renderWithTheme(
      <AttachmentTray
        onPick={jest.fn()}
        onPickFiles={jest.fn()}
        onAddSubject={onAddSubject}
        mediaEnabled={false}
      />,
    );
    expect(getPerm).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Add subject'));
    expect(onAddSubject).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(
        <AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} mediaEnabled={false} />,
      );
    });
    expect(screen.queryByLabelText('Add subject')).toBeNull();
  });

  it('offers Format only when the composer passes it', async () => {
    const onFormat = jest.fn();
    const view = await renderWithTheme(
      <AttachmentTray
        onPick={jest.fn()}
        onPickFiles={jest.fn()}
        onFormat={onFormat}
        mediaEnabled={false}
      />,
    );
    await fireEvent.press(screen.getByLabelText('Text formatting'));
    expect(onFormat).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(
        <AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} mediaEnabled={false} />,
      );
    });
    expect(screen.queryByLabelText('Text formatting')).toBeNull();
  });
});

describe('AttachmentTray — camera capture', () => {
  it('stages a captured photo via onPick', async () => {
    grantWith([]);
    requestCamera.mockResolvedValue({ granted: true });
    launchCamera.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file://cap.jpg',
          fileName: 'cap.jpg',
          mimeType: 'image/jpeg',
          type: 'image',
          fileSize: 123,
          width: 10,
          height: 20,
        },
      ],
    });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith({
        uri: 'file://cap.jpg',
        name: 'cap.jpg',
        mimeType: 'image/jpeg',
        size: 123,
        width: 10,
        height: 20,
      }),
    );
  });

  it('records the chat before opening the camera and clears it once the camera answers', async () => {
    mockCameraEvents.length = 0;
    grantWith([]);
    requestCamera.mockResolvedValue({ granted: true });
    launchCamera.mockImplementation(async () => {
      mockCameraEvents.push('launch');
      return { canceled: true, assets: null };
    });
    await renderWithTheme(
      <AttachmentTray onPick={jest.fn()} onPickFiles={jest.fn()} cameraChatGuid="chat-A" />,
    );
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    // If Android kills Gator behind the camera, the record written first names the chat.
    await waitFor(() => expect(mockCameraEvents).toEqual(['record:chat-A', 'launch', 'record:']));
  });

  it('derives capture.mp4 / video/mp4 for a video capture with missing fields', async () => {
    grantWith([]);
    requestCamera.mockResolvedValue({ granted: true });
    launchCamera.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file://v', type: 'video', width: 5, height: 6 }],
    });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith({
        uri: 'file://v',
        name: 'capture.mp4',
        mimeType: 'video/mp4',
        size: 0,
        width: 5,
        height: 6,
      }),
    );
  });

  it('stages nothing and explains recovery when camera permission is denied', async () => {
    grantWith([]);
    requestCamera.mockResolvedValue({ granted: false });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    expect(requestCamera).toHaveBeenCalled();
    expect(launchCamera).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'Camera access was denied. Enable it in system settings to take a photo.',
      ),
    ).toBeTruthy();
  });

  it('stages nothing and explains recovery when the camera permission request fails', async () => {
    grantWith([]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    requestCamera.mockRejectedValue(new Error('Native camera permission request failed'));
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    expect(requestCamera).toHaveBeenCalled();
    expect(launchCamera).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[attachment-tray] camera permission request failed',
      expect.any(Error),
    );
    expect(
      await screen.findByText(
        "Gator couldn't request camera access. Try Camera again or check Gator's permission in system settings.",
      ),
    ).toBeTruthy();
  });

  it('stages nothing when the capture is cancelled', async () => {
    grantWith([]);
    requestCamera.mockResolvedValue({ granted: true });
    launchCamera.mockResolvedValue({ canceled: true, assets: [] });
    const onPick = jest.fn();
    await renderWithTheme(<AttachmentTray onPick={onPick} onPickFiles={jest.fn()} />);
    await waitForMediaCheckToSettle();
    await fireEvent.press(screen.getByLabelText('Take a photo'));
    await waitFor(() => expect(launchCamera).toHaveBeenCalled());
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe('trayThumbnailUri', () => {
  const asAndroid = (os: 'android' | 'ios') => jest.replaceProperty(Platform, 'OS', os);

  it('loads an Android media-library asset from its MediaStore row, not its file path', () => {
    asAndroid('android');
    const photo = {
      id: '1000008315',
      uri: 'file:///storage/emulated/0/DCIM/a.heic',
      mediaType: 'photo',
    };
    const video = { id: '42', uri: 'file:///storage/emulated/0/DCIM/b.mp4', mediaType: 'video' };
    expect(trayThumbnailUri(photo as never)).toBe(
      'content://media/external/images/media/1000008315',
    );
    expect(trayThumbnailUri(video as never)).toBe('content://media/external/video/media/42');
  });

  it('keeps the asset uri for a non-numeric id or another platform', () => {
    asAndroid('android');
    expect(trayThumbnailUri({ id: 'ph://abc', uri: 'ph://abc', mediaType: 'photo' } as never)).toBe(
      'ph://abc',
    );
    asAndroid('ios');
    expect(trayThumbnailUri({ id: '7', uri: 'file:///x.jpg', mediaType: 'photo' } as never)).toBe(
      'file:///x.jpg',
    );
  });
});
