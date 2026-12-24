/**
 * Meegle Client Factory
 *
 * Creates MeegleClient instances from stored credentials
 */

import { MeegleAuthenticationError, MeegleClient } from "../../adapters/meegle/meegle-client.js";
import type { MeegleTokenStore } from "../../adapters/meegle/token-store.js";
import { getSharedMeegleTokenStore } from "../../adapters/postgres/meegle-token-store.js";

export interface MeegleClientFactoryDeps {
  tokenStore?: MeegleTokenStore;
  timeoutMs?: number;
  maxRateLimitRetries?: number;
}

export interface MeegleClientConfig {
  masterUserId: string;
  meegleUserKey: string;
  baseUrl: string;
}

/**
 * Create a MeegleClient for the given user
 */
export async function createMeegleClient(
  config: MeegleClientConfig,
  deps: MeegleClientFactoryDeps = {},
): Promise<MeegleClient> {
  const tokenStore = deps.tokenStore ?? getSharedMeegleTokenStore();
  const { masterUserId, meegleUserKey, baseUrl } = config;

  const storedToken = await tokenStore.get({
    masterUserId,
    meegleUserKey,
    baseUrl,
  });

  if (!storedToken?.userToken) {
    throw new MeegleAuthenticationError(
      `No valid Meegle token found for user ${masterUserId} at ${baseUrl}`,
    );
  }

  return new MeegleClient({
    userToken: storedToken.userToken,
    userKey: storedToken.meegleUserKey,
    baseUrl: storedToken.baseUrl,
    timeout: deps.timeoutMs,
  }, { maxRateLimitRetries: deps.maxRateLimitRetries });
}

/**
 * Check if a user has valid Meegle credentials
 */
export async function hasValidMeegleToken(
  config: MeegleClientConfig,
  deps: MeegleClientFactoryDeps = {},
): Promise<boolean> {
  const tokenStore = deps.tokenStore ?? getSharedMeegleTokenStore();
  const storedToken = await tokenStore.get(config);
  return !!storedToken?.userToken;
}
