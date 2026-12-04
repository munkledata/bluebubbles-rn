import { imessageExtendedLive, type ServerInfo } from '@core/models';

/**
 * One line for Settings → About and Server Management: are the extended iMessage features (group
 * reactions, edits, effects and the rest) on? They stay off until they are turned on on the Mac.
 * "—" until the server's details have loaded.
 */
export function restoredIMessageFeaturesLabel(info: ServerInfo | null | undefined): string {
  if (!info) return '—';
  if (!info.capabilities) return 'Not on this server';
  return imessageExtendedLive(info) ? 'On' : 'Off';
}
