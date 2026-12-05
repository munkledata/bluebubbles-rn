import { getDatabase } from '@db/database';
import {
  runCapabilityGatedAccountAction,
  type ServerCapabilityCheck,
} from './capabilityGatedAction';
import { accountHttp } from './clients';
import {
  captureRealtimeDeliveryLease,
  type RealtimeDeliveryLease,
} from './realtime/deliveryCoordinator';
import {
  remoteDeleteExactIMessage,
  type RemoteDeleteMessageArgs,
  type RemoteDeleteMessageResult,
} from './remoteMessageDeleteService';
import { imessageHelperLive } from '@core/models/serverInfo';
import { isRcsChatGuid } from '@utils/chat';

/**
 * Account-scoped UI entry point for the dedicated whole-message remote-delete command: an iMessage
 * is deleted on the Mac, an RCS message on the paired phone.
 */
export async function deleteMessageFromMac(
  args: RemoteDeleteMessageArgs,
  accountLease: RealtimeDeliveryLease = captureRealtimeDeliveryLease(),
): Promise<RemoteDeleteMessageResult | null> {
  const snapshot = { ...args };
  const supported: ServerCapabilityCheck = (info) =>
    isRcsChatGuid(snapshot.chatGuid) ? info?.rcs === true : imessageHelperLive(info);
  return runCapabilityGatedAccountAction(accountLease, supported, (lease, capability) =>
    remoteDeleteExactIMessage(
      getDatabase(),
      accountHttp(lease),
      snapshot,
      Date.now(),
      () => lease.isCurrent(),
      capability,
    ),
  );
}
