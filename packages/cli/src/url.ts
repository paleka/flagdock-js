export const DEFAULT_URL = 'https://app.flagdock.com';
export const VERSION = '0.4.0';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Checks where the key will be sent. It must be https, so an admin key never crosses the network in the
 * clear; plain http is accepted only for this machine. Returns the address without a trailing slash, or
 * undefined when it cannot be used.
 */
export function serverUrl(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOCAL.has(parsed.hostname))) return undefined;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}
