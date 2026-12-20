# 20ZEC

A logic game for Zcash Build Weekend Kazakhstan. Use five private yes/no clues and a final attempt to solve an AI vault. All payments and payouts are **public Zcash Testnet TAZ**: no real ZEC, currency conversion, or real-money balance.

## Run the isolated build

Requires Node.js 24+ (tested on 26). Install using the lockfile:

    npm ci
    npm test
    npm run build
    npm start

The app binds to 127.0.0.1:3000 by default. Without real integration settings it shows the interface in unavailable mode; it does **not** fabricate a vault, payment, inference, or payout. Server configuration is documented in .env.example. Supply it as process environment, or explicitly use Node's --env-file with an untracked local environment file. On a hosted demo, use the secret store, a single server instance with a persistent private SQLite volume, HTTPS, and the exact PUBLIC_ORIGIN. Do not mount the wallet RPC, seed, or database into the public frontend.

### Acceptance checklist

1. Create and fund **separate disposable** payer and recipient/payout wallet roles, Testnet only. Keep the receiving wallet private. The first Vault Bounty must be backed by the recipient/payout wallet, with additional spendable funds for fees and a confirming chain. Test the selected wallet and network before enabling payouts.
2. Use an expiring and spend-capped Overpay developer key funded by sponsor credits. Inference uses the official listing and merchant credits. Verify an actual delivered order and billed costs.
3. Open the app and record the initial commitment. Generate a ZIP-321 QR invoice for a Question Pack. Pay from the disposable payer, wait for confirmations, and verify it with the **receiving wallet** by address, amount and memo. A visible txid alone does not unlock a pack. The confirmed receipt may be consumed only once. Invoices target the current vault; do not pay a stale invoice after its vault closes. Late receipts require operator reconciliation.
4. Ask private questions, then solve the vault. Check the disclosed SHA-256 commitment of the exact UTF-8 string secret followed by a fixed 64-character lowercase hexadecimal salt, without whitespace or a separator. The commitment binds the selected secret; it is not a proof the AI judged every question fairly.
5. Confirm the shielded Testnet payout separately (broadcast is not confirmation), then the next vault opens using the 30% seed. A lost payout acknowledgment is recovered from the wallet note, not by sending twice. Operator reconciliation is required if the wallet cannot establish the outcome.

## Accounting

Every confirmed receipt allocates integer zatoshis 50% to Vault Bounty, 30% to Next Vault Seed, and 20% to operator allocation. The panel shows actual Overpay billed USD credits separately from testnet amounts. The projected margin applies the nominal $2 Question Pack scenario to the 20% allocation, minus actual billed credits; it is **not realized revenue or profit**. The first bounty is a separate configured seed.

## Project status

Unit and service tests use isolated fixtures to verify normal/exclusion paths. They are not live Overpay or Testnet receipts. Live acceptance and the event submission are separate gates. This is a new project, not a fork of Zcash Trust.

- [Overpay inference listing and billing](https://overpay.com/docs/services/inference)
- [ZIP-321 payment URI](https://zips.z.cash/zip-0321)
- [zecd Testnet wallet RPC](https://zecd.org/rpc/network.html)
