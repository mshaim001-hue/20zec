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
