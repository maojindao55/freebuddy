# Pairing-cancel canonical payload (Ed25519)

This is the v1 signing contract for `POST /v1/pairings/cancel` `proof`. Implementations in Go and TypeScript must produce identical UTF-8 bytes.

`proof` proves possession of the host Ed25519 key that started the pairing, and binds `hostId`, `pairingId`, and `secretHash`. It is **not** a substitute for the pairing secret. The secret itself is never sent on cancel. A pairing-start `proof` must not verify over this payload.

Cancel applies only to an **unclaimed** pairing. After a successful claim, cancel must fail with `conflict`. Bound-host revocation is `POST /v1/hosts/revoke`, not this endpoint.

## Algorithm

- Signature scheme: **Ed25519**, using the same host key that signed pairing-start `proof` and will later sign `host.auth`
- Encoding: UTF-8
- Line ending: a single `\n` (U+000A)
- No extra whitespace, no trailing spaces, no `\r`
- Field order is fixed and must not be reordered
- The payload **always ends with a trailing newline**
- `publicKey` and `keyId` are **not** part of the canonical payload or JSON body. Relay verifies with the public key stored at start.

## Payload template

```text
freebuddy-remote-pairing-cancel-v1\n
hostId:<hostId>\n
pairingId:<pairingId>\n
secretHash:<secretHash>\n
```

Substitutions are literal. Do not quote values. Do not add spaces around `:`.

`secretHash` is the same base64url-without-padding SHA-256 commitment sent on start. See [`pairing-start.md`](./pairing-start.md).

## Relay verification and storage

1. Reject unknown JSON fields. Reject bodies that include `secret`, `publicKey`, `displayCode`, or `code`.
2. Look up the pairing row by `pairingId`. Missing rows, TTL-purged rows, and rows whose `expiresAt <= serverTime` (logically expired, including not-yet-GC) all return `not_found` with `retryable: false`. Do **not** return `request_expired` for pairing TTL.
3. Require `request.hostId` and `request.secretHash` to equal the stored row (constant-time compare). Mismatch returns `unauthorized` and must not reveal which field failed.
4. Rebuild the canonical string from the **stored** `hostId`, `pairingId`, and `secretHash`, not from attacker-chosen copies after the equality check.
5. Verify Ed25519 `proof` over those UTF-8 bytes using the **stored** `publicKey`. Invalid proof returns `unauthorized`.
6. If the pairing is already claimed, return `conflict`. Cancel cannot unbind a host.
7. If the pairing is already cancelled and the row is still retained with `expiresAt > serverTime`, return the same success body (`cancelled: true`). Replay of a valid cancel is idempotent.
8. Otherwise mark the pairing cancelled in the **same transaction** used for claim. Concurrent cancel and claim: exactly one succeeds.
9. Relay **must not** persist or log pairing secret plaintext (it is not in this request), `proof`, tokens, or AppSecret.

Default pairing TTL remains **5 minutes**. After `expiresAt <= serverTime` or after the row is purged, claim and cancel return `not_found`, even if a physical row is still present.

## Claim race

Cancel and claim serialize on the pairing row:

| Winner | Loser | Error |
| --- | --- | --- |
| cancel | later claim | `not_found` |
| claim | later cancel | `conflict` |
| cancel | replayed cancel (`expiresAt > serverTime`) | success, same body |
| TTL (`expiresAt <= serverTime`, row may still exist) | claim or cancel | `not_found` (never `request_expired`) |

Do not mint a new pairing-id-independent proof. `pairingId` in the canonical payload prevents a cancel signature from applying to a later pairing of the same host.

## Test keys

Keys under `fixtures/signing/` are **fixture-only**. They must never be used in production, CVM, or real host credentials.

Go and TypeScript must assert:

- identical canonical UTF-8 bytes (see fixture fields `canonicalUtf8` / `canonicalHex`)
- a valid cancel `proof` verifies with the fixture public key
- the pairing-start `proof` does **not** verify over the cancel canonical payload
- a tampered `pairingId` does not verify
