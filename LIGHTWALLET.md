# Testnet lightwallet adapter (work in progress)

This branch contains the 20ZEC wallet-policy adapter and its local driver protocol.
It is not enabled in the HTTP server yet. The normal zecd adapter is unchanged.
No payment, anchor, or payout has been verified with a lightwallet.

The driver should be separately reviewed against the exact CLI build used by the
wallet owner. It must operate a separate **Testnet** wallet in its own environment.
The bridge accepts one JSON request on stdin and emits one JSON response on stdout:
request shape {"version":1,"method":"status","params":[]} and response shape
{"version":1,"ok":true,"result":…}. Exit non-zero on errors. Do not log wallet
data, credentials, or command arguments. Do not expose this bridge over HTTP.

| Method | Required result |
|---|---|
| status() | Actual network, synced state, scannedHeight and tipHeight from the wallet/indexer. Network is exactly testnet. |
| validateAddress(address) | The same address, decoded network, list of receiver types, and owned set only if the wallet derives or recognizes the receiver. |
| newOrchardAddress() | Wallet-owned Orchard-only unified Testnet address. |
| transfers({txid?}) | Wallet-decrypted outputs, exact address, amountZat, memo, pool, direction (send/receive), outputIndex, txid, status, blockHeight, blockHash, confirmations and explicit conflicted indicator. Return one record per output and direction. Pending entries must remain pending. Do not derive a payment from public txid or amount alone. |
| sendShielded({address,amountZat,memo}) | A single Testnet broadcast and its transaction ID. Only enable after verifying it uses no transparent inputs or outputs and there is no automatic retry. Keep the wallet's own durable send record for reconciliation. |

Use a new demo database and don't load the old vault or copy its paid receipts.
Tests in this branch use fixtures, not a real Testnet wallet. Enable an actual
CLI driver only after checking it can supply the required fields and proves
exact self-receipt and outgoing tracking.

## zcash-devtool 8bb1378 reader
The pinned reader uses the actual source layout in
[zcash-devtool at 8bb1378](https://github.com/zcash/zcash-devtool/tree/8bb1378341765f2f0c88499a0b35581f24c905c1)
and [zcash_client_sqlite 0.24.0](https://docs.rs/crate/zcash_client_sqlite/0.24.0).
It checks the indexer's Testnet status, full local scan coverage, and uses
parameterized read-only queries for 20ZEC wallet outputs. It rejects missing
scanned blocks as confirmation evidence. It does not scan, create addresses,
read the seed, or broadcast. The wallet operator must sync the wallet before
verification. It has not yet been tested against Lumi's disposable wallet.

## Local PCZT preflight and loopback demo
Only use the pinned CLI and a dedicated funded Testnet operator wallet. This
version's signer is restricted to Orchard inputs; an Ironwood output to an
Orchard unified receiver may still be normal. Don't use a mainnet wallet or
a shared human spending wallet. The local age identity must be an owner-only
file, and must never be copied into this repo or Slack.

Set these environment variables in the operator's local process, with real local
paths and the wallet-owned Orchard-only Testnet receiver:

- ZCASH_DEVTOOL_CLI, ZCASH_DEVTOOL_WALLET_DIR
- ZCASH_DEVTOOL_IDENTITY_FILE, ZCASH_DEVTOOL_JOURNAL (a separate owner-only dir)
- ZECD_ANCHOR_ADDRESS

After syncing, run **node tools/devtool-anchor-preflight.mjs**. It prepares,
proves, signs and checks the effects and txid of an exact 1,000-ZAT self-send.
It never invokes broadcast, and removes all scratch files. A successful
preflight does not prove on-chain acceptance.

For an explicitly approved local test only, use a fresh demo database and set
TWENTY_ZEC_WALLET=devtool, TWENTY_ZEC_DB=data/lightwallet-demo-unique.sqlite,
HOST=127.0.0.1, PORT=16321, ZECD_ANCHOR_ENABLED=1, ZECD_PAYOUT_ENABLED=1,
ZECD_MAX_PAYOUT_ZAT=6000000, ZCASH_DEVTOOL_BROADCAST_APPROVED=1,
ZCASH_DEVTOOL_AUTO_SYNC=1 and ZCASH_DEVTOOL_SCAN_LAG=2. Set the normal server-only
Overpay credentials, OVERPAY_MODEL=deepseek/deepseek-chat and OVERPAY_MAX_TOKENS=256;
optional OpenAI backup still uses its own flags and credentials.
Run npm ci, npm run build, then npm start. The devtool mode refuses PUBLIC_ORIGIN,
external bind, a zecd RPC URL, old database names and recovery configuration.

Use exactly one app instance and don't run other mutating commands on this demo
wallet while it is running. The 2-block display lag is bounded; confirmations
are calculated only from the **fully scanned local height**, never the newer tip.
On an ambiguous send, reconcile by the exact memo and recorded txid. Don't
delete the journal or resubmit. An isolated confirmed payment requires a
separate payer and the prize requires the winner's own Testnet destination.

### Ironwood-only test wallet
Set ZCASH_DEVTOOL_SEND_MODE=ironwood-wallet-send in both preflight and server.
With this mode the preflight runs wallet propose only: it checks a single
Ironwood-funded Testnet transfer, exact recipient/amount and fee cap. It does not
produce a signed transaction or a txid. When explicitly enabled, the server
records the intent and uses wallet send once with Ironwood inputs, no transparent
funding, and the exact memo. This built-in sender creates and stores the
transaction before submission; the app does not automatically repeat it.
Use the saved reference and wallet-decrypted outgoing memo to reconcile any
ambiguous result; don't clear the journal. Prepare-only success isn't a broadcast.

Compact scan alone does not guarantee decrypted incoming memos. In opted-in
auto-sync mode the server uses wallet sync --enhance; when history is queried
while already synced it also services any outstanding wallet enhance requests,
throttled to at most one refresh per 15 seconds. Any refresh failure leaves
payment uncredited and does not trigger another payment. This updates the
local wallet database only; it does not sign or send transactions.
