/**
 * App-wide constants for the React-free core layer.
 */

/** REST API base path appended to the server origin. */
export const API_BASE_PATH = '/api/v1';

/**
 * Minimum Gator Server version required by this client.
 *
 * The rebuild moves the auth token out of the URL query string and into an
 * `Authorization` header / socket `auth` payload, and adopts AEAD payload
 * crypto. Both require server support, so setup gates on this version.
 */
export const MIN_SERVER_VERSION = '2.0.65';

/** Header used to carry the server password. */
export const AUTH_HEADER = 'Authorization';

/** Scheme prefix for the bearer-style auth header value. */
export const AUTH_SCHEME = 'Bearer';

/**
 * Headers that bypass tunnel interstitial warning pages. Ported from the
 * Flutter app (http_service.dart): ngrok + zrok skip headers.
 */
export const TUNNEL_SKIP_HEADERS: Readonly<Record<string, string>> = {
  'ngrok-skip-browser-warning': 'true',
  skip_zrok_interstitial: 'true',
};

/** Realtime event names emitted by the server (socket) and forwarded via FCM. */
export const SERVER_EVENTS = [
  'new-message',
  'updated-message',
  // A message entered macOS "Recently Deleted" — the server's deletion detector fires this (socket +
  // webhook + FCM). The app TOMBSTONES the local row (DbEventSink → markMessageDeleted) rather than
  // hard-deleting it, so the deletion survives the next sync (which still returns the row). Old
  // servers simply never emit it (see the `supports_message_deleted` capability).
  'message-deleted',
  'message-state-changed',
  'typing-indicator',
  'chat-read-status-changed',
  'group-name-change',
  'participant-added',
  'participant-removed',
  'participant-left',
  'ft-call-status-changed',
  'incoming-facetime',
  'imessage-aliases-removed',
  // Server forwards the helper's outgoing-send failure; surfaced as a message error in-app.
  'message-send-error',
  // Server's public URL rotated (zrok tunnel) — the app reconnects to the new origin.
  'new-server',
  // Gator RCS bridge (Google Messages) health alert — phone offline / browser inactive / cookies
  // expired. Surfaced on the Server Health screen; never touches the DB.
  'rcs-alert',
  // Server-fired high-priority push when the RCS bridge drops / auth expires — carries a
  // ready-made { title, body, reason } and posts a content-less status notification (no DB).
  'rcs-bridge-down',
  // The server's "Send Test Notification" probe — posts a status notification so the user can
  // confirm the whole server→FCM→device chain works. Must be listed here (and handled in the
  // router) or it is dropped as unrecognized and the test silently proves nothing.
  'test-notification',
] as const;

export type ServerEventName = (typeof SERVER_EVENTS)[number];

/**
 * Default page size for incremental sync. Smaller than the Flutter default (1000) on purpose: each
 * page is serialized synchronously by a single-threaded self-hosted server (better-sqlite3 +
 * per-message attachment hydration), so a 1000-row page can peg it at 100% CPU and leave it
 * unresponsive to everything else for many seconds. Smaller pages let the server breathe between
 * them, and the cursor advances per page so a slow/dropped page resumes instead of restarting.
 */
export const SYNC_BATCH_SIZE = 250;

/** Extra fields requested during sync (incremental_sync_manager.dart withQuery). */
export const SYNC_WITH_QUERY = [
  'chats',
  'chats.participants',
  // The message SENDER — without this the chat-open backfill stored a null handle, so group
  // sender avatars/names rendered as an unknown "?". The server hydrates it on both the
  // chat-message and message-query endpoints.
  'handle',
  'attachments',
  'attributedBody',
  'messageSummaryInfo',
  'payloadData',
] as const;

/**
 * From this moment phones that sign in with the shared server password get no background (FCM)
 * notifications; only a paired per-device credential keeps them. Settings warns ahead of it. The
 * push code enforces its own FCM_V2_COMPATIBILITY_CUTOFF_MS, and a test keeps the two equal.
 */
export const SHARED_PASSWORD_PUSH_CUTOFF_MS = 1_801_440_000_000; // 2027-02-01T00:00:00Z
