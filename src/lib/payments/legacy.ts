/**
 * Earlier versions kept payment settings, and could keep a wallet connection, in the browser.
 * Now the server keeps them all, so whatever an earlier version saved here is deleted.
 */
export const STORAGE_KEY = 'sofa-podcasts:payments';

export function forgetBrowserPayments(storage: Pick<Storage, 'getItem' | 'removeItem'>, key = STORAGE_KEY): void {
  if (storage.getItem(key) !== null) storage.removeItem(key);
}
