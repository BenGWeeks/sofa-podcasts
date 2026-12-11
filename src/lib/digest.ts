import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/**
 * SHA-256 of `text`, in hex: what is saved in place of a feed's address (a private feed's holds
 * its subscriber's token) or an episode's guid (a guid-less one's is its audio address, which can
 * hold one too), where only "is it this one?" is asked of it. Sync, so it can be used as a read
 * completes.
 */
export const digest = (text: string): string => bytesToHex(sha256(utf8ToBytes(text)));
