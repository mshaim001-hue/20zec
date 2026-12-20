# 20ZEC

A logic game for Zcash Build Weekend Kazakhstan. Use five private yes/no clues and a final attempt in an always-20-cell answer board to solve an AI vault. All payments and payouts are **public Zcash Testnet TAZ**: no real ZEC, currency conversion, or real-money balance.

## Run the isolated build

Requires Node.js 24+ (tested on 26). Install using the lockfile:

    npm ci
    npm test
    npm run build
    npm start

The app binds to 127.0.0.1:3000 by default. Without real integration settings it shows the interface in unavailable mode; it does **not** fabricate a vault, payment, inference, or payout. Server configuration is documented in .env.example. Supply it as process environment, or explicitly use Node's --env-file with an untracked local environment file. On a hosted demo, use the secret store, a single server instance with a persistent private SQLite volume, HTTPS, and the exact PUBLIC_ORIGIN. Do not mount the wallet RPC, seed, or database into the public frontend.

### Acceptance checklist

1. Create and fund **separate disposable** payer and recipient/payout wallet roles, Testnet only. Keep the receiving wallet private. The first Vault Bounty must be backed by the recipient/payout wallet, with additional spendable funds for fees and a confirming chain. Test the selected wallet and network before enabling payouts.
2. Configure a same-wallet Orchard-only Testnet receiver for the vault-open memo. Enable anchor and payout explicitly only after verifying the same-pool balance covers the seed, reward and ZIP-317 fees. Use an expiring, spend-capped Overpay developer key funded by sponsor credits. Inference uses the official listing and merchant credits. Verify an actual delivered order and billed costs.
3. Open the app and record the initial commitment and anchor transaction ID. The app does not open purchases until its recipient wallet verifies the exact anchor memo and required confirmations. Generate a ZIP-321 QR invoice for a Question Pack. Pay from the disposable payer, wait for confirmations, and verify it with the **receiving wallet** by address, amount and memo. A visible txid alone does not unlock a pack. The confirmed receipt may be consumed only once. Invoices target the current vault; do not pay a stale invoice after its vault closes. Late receipts require operator reconciliation.
4. Ask private questions; only YES, NO or INVALID can reach the browser. Then solve the vault. Check the disclosed SHA-256 commitment of the exact UTF-8 string secret followed by a fixed 64-character lowercase hexadecimal salt, without whitespace or a separator. The commitment binds the selected secret; it is not a proof the AI judged every question fairly.
5. Confirm the shielded Testnet payout separately (broadcast is not confirmation), then the next vault opens using the 30% seed. A lost payout acknowledgment is recovered from the wallet note, not by sending twice. Operator reconciliation is required if the wallet cannot establish the outcome.

## Threat model and verification

- Before a vault opens, a shielded self-transaction on **Zcash Testnet** carries the versioned vault ID and its SHA-256 commitment in a memo. The app checks a wallet-owned receiving output and the matching sent output, exact memo, transaction block and confirmation threshold. It never puts the secret or salt on-chain before reveal.
- An explorer can independently show that the transaction ID was mined. A public viewer can verify the revealed secret and salt against the commitment the app showed. The transaction ID alone cannot independently prove what the encrypted memo contains: the app's binding of memo to transaction is wallet-verified. This is not a publicly readable on-chain memo, a proof about the AI's inference, or trustless evidence against the server operator.
- The unrevealed secret and salt are held only in application process memory, not logged, persisted in application SQLite, returned by APIs, or exposed through an admin view. The inference provider handling a question or guess receives the secret as needed to answer, and a privileged host operator may still inspect processes. Do not enable sensitive request logging, profiler dumps, or swap in a hardened deployment. Public reveal is stored only once the correct guess is accepted.
- A process restart with an unrevealed vault changes it to **Recovery required** and blocks purchases and play. It does not silently recreate the secret or resubmit a payment. A narrow, offline operator carryover can reconcile one already-confirmed but unused receipt from an abandoned vault with no credited purchases or payout. It archives that vault, opens a separately anchored replacement, and grants the pack only after the wallet rechecks both the new anchor and the original receipt. There is no public carryover endpoint.
- A remotely attested environment (such as Intel TDX or AWS Nitro Enclaves) is a future engineering option for reducing trust in host operators. No enclave, attestation, or mainnet support is implemented here.

## Accounting

Overpay is the primary inference provider. For an isolated demo, set a server-side
`OPENAI_API_KEY_FILE` (or `OPENAI_API_KEY` via a secret manager), select a Responses API model
with Structured Outputs via `OPENAI_FALLBACK_MODEL`, and set `OPENAI_FALLBACK_ENABLED=1`.
The [direct OpenAI adapter](https://developers.openai.com/api/reference/resources/responses/methods/create)
activates only after Overpay definitively reports `upstream_unavailable`, refund complete,
and zero captured cost. It does not run on timeouts, ambiguous charges, paid invalid replies,
or payment errors. Dispatch is recorded before contacting OpenAI; a lost reply is not resent
automatically. Do not restart an open vault to enable this feature; unrevealed answers are held in RAM.

The puzzle discloses one broad category before the first question: Object, Place, Phenomenon, or
Creature. Legacy recovered puzzles can have no category. Player-visible labels show which provider
generated the puzzle, answered each clue, or checked the last guess. Direct OpenAI charges are not
included in the Overpay ledger, and the simulated margin is hidden after any direct request.
The server still accepts only the existing categorical clue and Boolean guess formats.

Every confirmed receipt allocates integer zatoshis 50% to Vault Bounty, 30% to Next Vault Seed, and 20% to operator allocation. The panel shows actual Overpay billed USD credits separately from testnet amounts. The projected margin applies the nominal $2 Question Pack scenario to the 20% allocation, minus actual billed credits; it is **not realized revenue or profit**. The first bounty is a separate configured seed.

## Project status

Unit and service tests use isolated fixtures to verify normal/exclusion paths. They are not live Overpay or Testnet receipts. Live acceptance and the event submission are separate gates. This is a new project, not a fork of Zcash Trust.

- [Overpay inference listing and billing](https://overpay.com/docs/services/inference)
- [ZIP-321 payment URI](https://zips.z.cash/zip-0321)
- [zecd Testnet wallet RPC](https://zecd.org/rpc/network.html)
