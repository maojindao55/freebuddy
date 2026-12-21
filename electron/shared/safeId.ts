import { customAlphabet } from "nanoid";

const ALPHANUMERIC_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const generateAlphanumericId = customAlphabet(ALPHANUMERIC_ALPHABET, 21);

/**
 * Generates an alphanumeric URL-safe ID (125 bits of entropy at default length 21)
 * that never starts with `-` or `_`, satisfying both strict and relaxed RemoteId rules.
 */
export function createSafeId(size = 21): string {
  return size === 21
    ? generateAlphanumericId()
    : customAlphabet(ALPHANUMERIC_ALPHABET, size)();
}
