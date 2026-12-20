# 20ZEC: The Vault

**Zcash Build Weekend Kazakhstan · Games & Entertainment · Zcash Testnet only**

20ZEC is an AI deduction game. The Keeper picks a hidden answer and discloses a broad category. A Question Pack gives a player five private clues and one final guess on a 20-cell board. Zcash is used for three jobs: funding a pack with a shielded payment, anchoring the puzzle commitment before play, and settling an earned Testnet bounty. There is no real-money balance or Mainnet mode.

## 1. Team and provenance

- Maxat Shaimardinov: project lead, game design and playtesting.
- Aiman (@zhumzhumay): product feedback and playtestung.
- Luna and Lumi are AI assistants used for implementation, testing and operations, not registered human participants.

20ZEC was built as a separate project during Build Weekend, not as a fork or continuation of Zcash Trust. AI assistance was used substantially for the UI, server, wallet integration, tests, documentation and draft demo assets. The project integrates React/Vite, Node.js and SQLite, QR generation, Zcash tooling, Overpay, and an optional server-side OpenAI adapter. See the lockfile for JavaScript dependencies and [LIGHTWALLET.md](LIGHTWALLET.md) for the wallet version and integration.

## 2. Project and player flow

1. The Keeper generates a short answer and an Object, Place, Phenomenon or Creature category. A shielded wallet self-transaction anchors the commitment before the vault opens.
2. Open a private browser session and generate a ZIP-321 invoice/QR. Pay 0.01 test TAZ from a separate Testnet wallet. The receiving wallet checks the exact amount, address, encrypted memo and confirmations before the app grants the pack once.
3. Ask up to five questions. The server only accepts categorical replies: YES, NO or INVALID. The clue notebook belongs to the player's browser session.
4. A correct final attempt triggers public reveal and a shielded test bounty to the player's Testnet receiving address. The browser can verify the reveal against the earlier commitment; the server tracks broadcast and confirmation separately. The following vault uses the prior seed. See limitations below for which steps were verified live.

A confirmed 0.01 TAZ pack allocates 0.005 to the Vault Bounty, 0.003 to the Next Vault Seed and 0.002 to the operator allocation. The ledger shows actual settled Overpay cost separately from test tokens. The USD margin line is a nominal scenario, not realized revenue, and is hidden when direct OpenAI usage is not included.

## 3. Zcash integration and privacy boundary

- The Node.js HTTP service handles the shared round and private cookie-based player sessions; the local application SQLite database tracks invoice claims, inference receipts and outgoing transaction intents. React presents the game and verifies the reveal with browser Web Crypto.
- The prototype uses shielded Testnet transfers, [ZIP-321](https://zips.z.cash/zip-0321) and a local wallet backend: either [zecd](https://zecd.org/rpc/network.html), or a pinned Zcash lightwallet client documented in [LIGHTWALLET.md](LIGHTWALLET.md). The latter was used for the recorded live transaction evidence below.
- The vault commitment is SHA-256 of **the UTF-8 answer followed immediately by the 64 lowercase hexadecimal salt characters**. The salt is generated from 32 random bytes. The wallet verifies the exact shielded anchor memo and matching sent and received output with at least two confirmations before play. An explorer can show transaction inclusion but cannot expose the shielded memo. This is not a public proof of the memo or of AI judgment.
- Zcash protects the on-chain payment/memo details from the public. The relevant wallets can decrypt their own records. Browser clues are private from other players by application access control, not from the host operator. The inference provider receives the answer and the relevant question or guess; the host can inspect its own process. The app does not persist the unrevealed answer or salt. They only become publicly available on a successful game reveal.
- Overpay is primary. If a configurable OpenAI backup is enabled, it can run only after Overpay definitively reports an upstream failure with a full refund and zero capture. Ambiguous, charged, malformed or timed-out primary requests do not trigger backup. Provider labels report which service handled each successful action.

## 4. Installation

Node.js 24 or later and npm are required. From a clean checkout:

    npm ci
    npm test
    npm run build

No API keys, network transactions, or wallet files are required to run the automated tests.

## 5. Running the project

    npm start

Open http://127.0.0.1:3000. Without configured services, the UI shows dependencies unavailable and cannot sell packs or fabricate a vault. An actual round requires a confirming Testnet wallet, disposable Testnet funds, and a capped server-side Overpay key. Use [.env.example](.env.example) and [LIGHTWALLET.md](LIGHTWALLET.md), with a separate payer wallet and a new app database. Keep the API keys and wallet signing material in local owner-only files or a secret store. Never point a demo at Mainnet.

The tested lightwallet implementation is explicitly loopback-only. Use it on a private machine with one game server using its wallet. Do not expose wallet RPC, signer files or SQLite. If the unrevealed process stops, the vault enters Recovery required. Do not restart the live demonstration merely to apply a patch.

## 6. Testing and Testnet evidence

- Run npm test for isolated fixtures covering invoices and replay protection, wallet/output checks, routing, self-anchor verification, reveal and payout recovery. Fixture tests do not send funds or turn a payout into a live result.
- On the local Testnet demo, the team verified the complete **open vault → buy pack → ask questions** flow on commit f6d8d15. The player and operator used separate Testnet wallets.
- [Anchor transaction](https://testnet.zecblock.com/tx/4563d83edc61734e29cbe982ace8cdaa753d4d3988b1c3d4ad0cf00ac784815c): the receiving wallet verified the shielded anchor and the app reported an open vault.
- [Question Pack payment](https://testnet.zecblock.com/tx/ca743b216cdb30a4ba186b7882d4936e9dc335d5840d7ec377fe56635cf2c2fd): the operator wallet verified the exact 0.01 TAZ receipt at 16 confirmations. The app granted 5 questions and 1 attempt. After the first question the quota became 4/1; all five clues ultimately came from live Overpay, leaving 0/1.
- In that run incoming memo hydration was done with a manual wallet enhancement. This review branch adds automatic enhancement with fixture coverage. That fix was not hot-applied to the running demo.
- The optional Terra adapter was checked separately with a real categorical API response. The gameplay evidence above used Overpay, not the backup.

## 7. Limitations

No public URL, live correct guess, public game reveal, or confirmed live payout was demonstrated in that run. Those paths have isolated test coverage only. Zcash does not enforce gameplay or judge synonyms: the app and inference provider are trusted for that. The demo assumes a private host, one operator wallet instance and sufficient Testnet liquidity; it is not a production deployment.

See [the demo recording guide](docs/DEMO.md) and [the submission checklist](docs/SUBMISSION.md).
