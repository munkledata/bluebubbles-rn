import { z } from 'zod/v4';
import { currentRcsProviderEpoch, isRcsProviderEpoch } from '../rcs/providerIdentity';

/** Hard client ceiling even if a malformed server advertises a larger caption allowance. */
export const MAX_SEND_ATTACHMENT_TEXT_BYTES = 65_536;
/** The narrow helper-backed attachment slice admits one JPEG, PNG, or PDF up to 10 MiB. */
export const MAX_IMESSAGE_ATTACHMENT_UPLOAD_BYTES = 10 * 1024 * 1024;
/** One recorded AAC/MPEG-4 voice note uses the same bounded file budget. */
export const MAX_IMESSAGE_VOICE_UPLOAD_BYTES = MAX_IMESSAGE_ATTACHMENT_UPLOAD_BYTES;
/** Existing scheduled-message JSON/store budget permits one smaller file. */
export const MAX_IMESSAGE_SCHEDULED_ATTACHMENT_BYTES = 512 * 1024;
/** A group photo is streamed once and capped to match the narrow server route. */
export const MAX_IMESSAGE_GROUP_PHOTO_BYTES = 20 * 1024 * 1024;
/** Google's RCS media limit; the server refuses a larger RCS upload (bbd RCS_MEDIA_MAX_BYTES). */
export const MAX_RCS_ATTACHMENT_UPLOAD_BYTES = 100 * 1024 * 1024;

export function isSupportedImessageAttachmentType(mimeType: string, name: string): boolean {
  return (
    (mimeType === 'image/jpeg' && /\.jpe?g$/i.test(name)) ||
    (mimeType === 'image/png' && /\.png$/i.test(name)) ||
    (mimeType === 'application/pdf' && /\.pdf$/i.test(name))
  );
}

export function isSupportedImessageVoiceType(mimeType: string, name: string): boolean {
  return mimeType === 'audio/mp4' && /\.m4a$/i.test(name);
}

export function isSupportedImessageGroupPhotoType(mimeType: string, name: string): boolean {
  return (
    (mimeType === 'image/jpeg' && /\.jpe?g$/i.test(name)) ||
    (mimeType === 'image/png' && /\.png$/i.test(name))
  );
}

const ServerCapabilities = z.object({
  imessage: z.object({
    /** The Mac's Messages helper is connected right now. */
    helper: z.boolean(),
    /** `helper`, and the server can stage files (attachment, voice, contact, location sends). */
    files: z.boolean(),
    /** `helper`, and the group, emoji and per-part commands are on (newer helper, owner setting). */
    extended: z.boolean(),
  }),
});

/**
 * Subset of GET /api/v1/server/info used for version gating and discovery.
 *
 * Wire-shape tolerance: the upstream app emits `server_version` (+ os_version,
 * private_api, proxy_service); the Gator fork's `coreOperations` emits only `{ version }`.
 * We accept either and coalesce into `server_version` so a Gator server parses (previously
 * the required `server_version` made `.parse` throw → connect failed). Fields the Gator
 * fork doesn't send stay nullish and degrade gracefully. Private API fields are accepted for
 * wire compatibility but normalized to the current release's permanent-retirement policy.
 */
export const ServerInfo = z
  .object({
    server_version: z.string().nullish(),
    /** Gator fork emits this instead of `server_version`. */
    version: z.string().nullish(),
    os_version: z.string().nullish(),
    private_api: z.boolean().nullish(),
    proxy_service: z.string().nullish(),
    /** Whether the server accepts header-based auth (rebuild requirement). */
    supports_header_auth: z.boolean().nullish(),
    /** Whether this server accepts per-device, scoped, independently revocable credentials. */
    supports_scoped_device_credentials: z.boolean().nullish(),
    /** Whether device registration accepts and acknowledges a random per-device FCM key. */
    supports_fcm_device_encryption: z.boolean().nullish(),
    /** Whether a scoped client can enroll the final identity-bound V3 push scheme. */
    supports_fcm_push_encryption_v3: z.boolean().nullish(),
    /** Whether V3 registration supports versioned, idempotent in-place push-key rotation. */
    supports_fcm_push_key_rotation: z.boolean().nullish(),
    /**
     * Whether RCS acknowledgements and success/error events carry one exact server-owned physical
     * attempt identity. Only this explicit capability enables client-side attempt-owner fencing;
     * older servers keep the legacy temp-guid/content reconciliation path.
     */
    supports_rcs_send_attempt_ownership: z.boolean().nullish(),
    /** Whether all app-facing RCS ids carry the current persisted Google pairing epoch. */
    supports_rcs_epoch_qualified_ids: z.boolean().nullish(),
    /** Whether POST /rcs/chat/find-or-create returns one one-to-one RCS chat without sending. */
    supports_rcs_find_or_create_chat: z.boolean().nullish(),
    /**
     * Opaque current Google pairing epoch; null while the RCS identity is unavailable. A malformed
     * value reads as null rather than rejecting the whole reply (that blocked connecting).
     */
    rcs_provider_epoch: z.string().refine(isRcsProviderEpoch).nullable().optional().catch(null),
    /**
     * How the server names RCS people. Absent or 1: by Google's display name, which no phone
     * contact can match. 2: by E.164 number (a business keeps its `.goog` id), with Google's name
     * as the handle's displayName. The first sync that sees a version this phone has not applied
     * re-reads every RCS conversation once, so stored messages move to the new handles. A
     * malformed value reads as absent rather than rejecting the whole reply.
     */
    rcs_identity_version: z.number().int().nonnegative().nullish().catch(null),
    /**
     * Whether the server can detect message deletions (macOS "Recently Deleted") and emit the
     * `message-deleted` event. Additive; absent/false on older servers, which simply never emit the
     * event. Reflects a LIVE capability (the table+column must exist on the Mac), so it can flip
     * across reconnects. No UI gates on it today — DbEventSink applies deletions unconditionally (an
     * old server just never sends one); the accessor/hook exist for future affordances.
     */
    supports_message_deleted: z.boolean().nullish(),
    /** Whether the server can hold one stable view across multi-request sync/repair crawls. */
    supports_repair_snapshot: z.boolean().nullish(),
    supports_message_state_sync: z.boolean().nullish(),
    message_state_sync_version: z.number().int().nullish(),
    /** Messages-database identity. Like rcs_provider_epoch, a malformed value reads as null. */
    imessage_provider_epoch: z.string().uuid().nullish().catch(null),
    supports_provider_repair_snapshot: z.boolean().nullish(),
    /** Typed batch presence that may prove a deletion of a message the phone already holds. */
    supports_message_state_presence: z.boolean().nullish(),
    /**
     * Whether `GET /attachment/:guid/poster?width=N` answers with a still JPEG taken from an
     * iMessage/SMS video (never the video bytes). Additive; absent/false on older servers, so Shared
     * Media keeps its blurhash/▶ tiles until support is explicit. RCS videos have no poster route.
     */
    supports_video_poster: z.boolean().nullish(),
    /**
     * Whether `GET /attachment/:guid/live` streams a Live Photo's motion clip (the still's guid)
     * and attachments carry `hasLivePhoto`. Additive; absent/false on older servers, so the viewer
     * offers no LIVE control until support is explicit. iMessage only: there is no RCS route.
     */
    supports_live_photo: z.boolean().nullish(),
    /**
     * The restored iMessage attachment route's size caps, in bytes: one file, and one send in all.
     * Additive; older servers omit them and enforce 100 MiB / 200 MiB, which is what the app then
     * assumes. The app clamps either one to its own 1000 MB ceiling. A malformed value reads as
     * absent rather than rejecting the reply.
     */
    imessage_restored_attachment_max_file_bytes: z.number().int().positive().nullish().catch(null),
    imessage_restored_attachment_max_total_bytes: z.number().int().positive().nullish().catch(null),
    /**
     * Whether the server exposes bounded text search over its live Messages database. Additive;
     * absent/false on older servers, so global search remains local-only until support is explicit.
     */
    supports_message_search: z.boolean().nullish(),
    /** Whether the RCS media route consumes body text in the same logical send. */
    supports_rcs_text_with_attachment: z.boolean().nullish(),
    /** Retired broad helper flag. Narrow one-file captions use their own capability below. */
    supports_imessage_text_with_attachment: z.boolean().nullish(),
    /** Create one plain Apple FaceTime bearer link through its dedicated narrow command. */
    supports_facetime_link_creation: z.boolean().nullish(),
    /** Start one audio/video FaceTime call to one canonical address. */
    supports_facetime_call_start: z.boolean().nullish(),
    /** Answer one exact incoming FaceTime call through its dedicated narrow command. */
    supports_facetime_call_answer: z.boolean().nullish(),
    /** Leave one exact FaceTime call through its dedicated narrow command. */
    supports_facetime_call_leave: z.boolean().nullish(),
    /**
     * The live state every iMessage feature depends on. App and server ship together, so there is
     * no flag per feature: a feature is offered when the fact it needs is true and the chat's own
     * shape allows it. Absent (an older server) or malformed reads as all false.
     */
    capabilities: ServerCapabilities.nullish().catch(null),
    /** Whether message payloads can carry bounded, exact Apple multipart topology. */
    supports_message_part_topology: z.boolean().nullish(),
    /** Retired broad iCloud account/alias-control flag; never enables the read-only status screen. */
    supports_icloud_account: z.boolean().nullish(),
    /**
     * Gator RCS bridge enabled (additive; absent/false on older servers). When true the server
     * serves RCS chats through the same v1 endpoints (`RCS;-;` guids, `service:"RCS"`). The app
     * needs no gate to RECEIVE them (they just appear in the list) — this flag lets RCS-specific
     * UI (e.g. an RCS option in new-chat, Prompt 8) show only when the bridge is live.
     */
    rcs: z.boolean().nullish(),
    /**
     * Whether the server accepts client error-report uploads (`POST /api/v1/error-reports`) and
     * writes categorized logs to disk. Reflects a LIVE capability — the server sets it to its
     * `errorLogIngestionEnabled` config, so it flips when the operator toggles ingestion. Additive;
     * absent/false on older servers. The app gates uploads on this so it never POSTs to a server
     * that would just drop them.
     */
    supports_error_log_upload: z.boolean().nullish(),
    /** Whether the server can retrieve bounded link text/images through its SSRF-safe proxy. */
    supports_url_preview_proxy: z.boolean().nullish(),
    /**
     * Whether the server emits Apple's Messages screening flags (`Chat.isFiltered`,
     * `Message.isSpam`; config `exposeAppleScreening`, off by default). False/absent means the
     * fields are never sent, so their absence must not be read as "not filtered".
     */
    supports_apple_screening: z.boolean().nullish(),
  })
  .transform((s) => ({
    ...s,
    server_version: s.server_version ?? s.version ?? undefined,
    private_api: false as boolean,
    supports_imessage_text_with_attachment: false as boolean,
    supports_icloud_account: false as boolean,
  }));
// Callers may still construct the tolerant wire shape (old servers omit most capability fields).
// `ServerInfo.parse(...)` returns the normalized output, while this public type deliberately keeps
// those incoming fields optional so task-local fixtures and partial capability snapshots stay valid.
export type ServerInfo = z.input<typeof ServerInfo>;

type CapabilitySource = Pick<ServerInfo, 'capabilities'> | null | undefined;

/** The Mac's Messages helper is connected: every iMessage action beyond reading needs it. */
export function imessageHelperLive(info: CapabilitySource): boolean {
  return info?.capabilities?.imessage.helper === true;
}

/** The server can also stage files: iMessage attachment, voice, contact and location sends. */
export function imessageFilesLive(info: CapabilitySource): boolean {
  return info?.capabilities?.imessage.files === true;
}

/** The group, emoji-tapback and per-part iMessage commands are on. */
export function imessageExtendedLive(info: CapabilitySource): boolean {
  return info?.capabilities?.imessage.extended === true;
}

/** Stable identity for only the server flags that can change outgoing-send safety or encoding. */
export function serverSendCapabilityKey(info: ServerInfo | null | undefined): string {
  if (!info) return 'unknown';
  const flags = [
    info.rcs === true,
    info.supports_rcs_send_attempt_ownership === true,
    info.supports_rcs_epoch_qualified_ids === true,
    info.supports_message_part_topology === true,
    info.supports_rcs_text_with_attachment === true,
    imessageHelperLive(info),
    imessageFilesLive(info),
    imessageExtendedLive(info),
    info.supports_facetime_link_creation === true,
    info.supports_facetime_call_start === true,
    info.supports_facetime_call_answer === true,
    info.supports_facetime_call_leave === true,
  ]
    .map(Number)
    .join('');
  return `${flags}|${currentRcsProviderEpoch(info) ?? ''}`;
}
