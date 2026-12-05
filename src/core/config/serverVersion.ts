import { isAtLeast } from '@utils/version';

import { MIN_SERVER_VERSION } from './constants';

/**
 * App and server ship together: one version floor stands in for every "the server is new enough"
 * switch. A missing version reads as too old.
 */
export function serverIsCurrent(
  info:
    | { readonly server_version?: string | null; readonly version?: string | null }
    | null
    | undefined,
): boolean {
  const version = info?.server_version ?? info?.version;
  return typeof version === 'string' && isAtLeast(version, MIN_SERVER_VERSION);
}
