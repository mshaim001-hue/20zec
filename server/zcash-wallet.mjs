import { randomBytes } from 'node:crypto';

const TXID = /^[0-9a-f]{64}$/;
const UA = /^utest1[023456789acdefghjklmnpqrstuvwxyz]{20,512}$/;
const OPID = /^opid-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ID = /^[a-zA-Z0-9_-]{8,96}$/;
const SHIELDED = new Set(['orchard','ironwood']);
const MAX_MONEY = 2100000000000000;
const SCALE = 100000000;
const RPC_TIMEOUT = 12000;

class WalletError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

function validZat(v, max = MAX_MONEY) {
  if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new WalletError('Invalid testnet amount');
  return v;
}

export function formatZat(v) {
  validZat(v);
  return String(Math.floor(v / SCALE)) + '.' + String(v % SCALE).padStart(8, '0');
}

function rpcAmountZat(value) {
  if (!Number.isFinite(value)) return null;
  const text = Math.abs(value).toFixed(8);
  if (Number(text) !== Math.abs(value)) return null;
  const [i, f] = text.split('.');
  const zat = Number(i) * SCALE + Number(f);
  if (!Number.isSafeInteger(zat) || zat > MAX_MONEY) return null;
  return value < 0 ? -zat : zat;
}

function requireUa(address) {
  if (typeof address !== 'string' || !UA.test(address)) throw new WalletError('Expected a Zcash Testnet Unified Address');
  return address;
}

function requireID(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new WalletError('Invalid wallet reference');
  return id;
}

function normalizeTxID(txid) {
  txid = typeof txid === 'string' ? txid.trim().toLowerCase() : '';
  if (!TXID.test(txid)) throw new WalletError('Invalid transaction ID');
  return txid;
}

function exactMemo(output, memo) {
  if (output.memoStr !== undefined && output.memoStr !== memo) return false;
  if (typeof output.memo !== 'string') return output.memoStr === memo;
  if (!/^(?:[0-9a-fA-F]{2}){1,512}$/.test(output.memo)) return false;
  const expected = Buffer.from(memo, 'utf-8');
  const actual = Buffer.from(output.memo, 'hex');
  return actual.length >= expected.length && actual.subarray(0, expected.length).equals(expected)
    && actual.subarray(expected.length).every((b) => b === 0);
}

export function paymentURI(address, amountZat, memo) {
  requireUa(address);
  if (typeof memo !== 'string' || !memo || Buffer.byteLength(memo, 'utf-8') > 512) {
    throw new WalletError('Invalid ZIP-321 memo');
  }
  return 'zcash:' + address + '?amount=' + formatZat(amountZat) + '&memo=' + Buffer.from(memo).toString('base64url');
}

export function createTestnetWallet({
  url, username, password, minConfirmations = 2, payoutEnabled = false, maxPayoutZat,
  anchorEnabled = false, anchorAddress, anchorAmountZat = 0, maxAnchorZat,
  anchorMinConfirmations = minConfirmations, fetchImpl = globalThis.fetch,
} = {}) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new WalletError('Testnet wallet URL not configured'); }
  const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);
  if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback.has(endpoint.hostname)))
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new WalletError('Use HTTPS or local loopback for wallet RPC; keep credentials separate');
  }
  if (typeof username !== 'string' || !username || username.includes(':') || typeof password !== 'string' || !password) {
    throw new WalletError('Testnet wallet authentication not configured');
  }
  if (!Number.isInteger(minConfirmations) || minConfirmations < 1 || minConfirmations > 100) {
    throw new WalletError('Invalid confirmation policy');
  }
  if (payoutEnabled === true) validZat(maxPayoutZat);
  if (!Number.isInteger(anchorMinConfirmations) || anchorMinConfirmations < 1 || anchorMinConfirmations > 100) {
    throw new WalletError('Invalid anchor confirmation policy');
  }
  if (anchorEnabled === true) {
    requireUa(anchorAddress);
    if (!Number.isSafeInteger(maxAnchorZat) || maxAnchorZat < 0 || maxAnchorZat > MAX_MONEY ||
        !Number.isSafeInteger(anchorAmountZat) || anchorAmountZat < 0 || anchorAmountZat > maxAnchorZat) {
      throw new WalletError('Invalid explicit Testnet anchor amount cap');
    }
  }
  const auth = 'Basic ' + Buffer.from(username + ':' + password, 'utf-8').toString('base64');

  async function rpc(method, params = []) {
    const id = randomBytes(8).toString('hex');
    let response, json;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(RPC_TIMEOUT),
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify({ jsonrpc: '1.0', id, method, params }),
      });
      json = await response.json();
    } catch {
      throw new WalletError('Testnet wallet is not reachable');
    }
    if (!json || json.id !== id) throw new WalletError('Invalid wallet response');
    if (json.error) {
      const code = Number.isInteger(json.error.code) ? json.error.code : null;
      throw new WalletError('Testnet wallet rejected the operation', code);
    }
    if (!response.ok || !Object.hasOwn(json, 'result')) throw new WalletError('Invalid wallet response');
    return json.result;
  }

  async function chain() {
    const info = await rpc('getblockchaininfo');
    if (info?.chain !== 'test') throw new WalletError('Refusing a non-Testnet wallet');
    return info;
  }

  function ready(info) {
    return info.initialblockdownload === false && Number.isSafeInteger(info.blocks) && info.blocks > 0;
  }

  async function requireReady() {
    const info = await chain();
    if (!ready(info)) throw new WalletError('Testnet wallet is still scanning');
    return info;
  }

  async function status() {
    const info = await chain();
    return { network: 'testnet', ready: ready(info), scannedHeight: info.blocks };
  }

  async function issueInvoice({ amountZat, invoiceId }) {
    validZat(amountZat);
    requireID(invoiceId);
    const info = await requireReady();
    // Single Orchard receiver: zecd history prints this exact address for Orchard/Ironwood.
    const address = requireUa(await rpc('getnewaddress', ['', 'orchard']));
    const memo = '20zec:pack:' + invoiceId + ':' + randomBytes(16).toString('hex');
    return { address, amountZat, memo, uri: paymentURI(address, amountZat, memo), issuedHeight: info.blocks };
  }

  async function getWalletTx(txid) {
    try {
      return await rpc('gettransaction', [txid, true]);
    } catch (error) {
      if (error instanceof WalletError && error.code === -5) return null;
      throw error;
    }
  }

  async function verifyPayment({ invoice, txid }) {
    if (txid != null && txid !== '') txid = normalizeTxID(txid);
    else txid = null;
    requireUa(invoice?.address);
    validZat(invoice?.amountZat);
    if (typeof invoice.memo !== 'string' || !invoice.memo.startsWith('20zec:pack:') ||
      !Number.isSafeInteger(invoice.issuedHeight) || invoice.issuedHeight < 1) {
      throw new WalletError('Invalid server invoice');
    }
    await requireReady();
    if (!txid) {
      // Search a bounded window; direct lookup remains available for older payments.
      const found = await rpc('z_listtransactions', [100, 0, true]);
      if (!Array.isArray(found)) throw new WalletError('Invalid wallet history response');
      const matching = found.filter((out) =>
        out.category === 'receive' && SHIELDED.has(out.pool) && out.address === invoice.address
        && out.amountZat === invoice.amountZat && exactMemo(out, invoice.memo)
        && typeof out.txid === 'string' && TXID.test(out.txid) && out.status !== 'expired');
      const ids = [...new Set(matching.map((out) => out.txid))];
      if (!ids.length) return { state: 'not_found' };
      if (ids.length !== 1) return { state: 'mismatch' };
      txid = ids[0];
    }
    const tx = await getWalletTx(txid);
    if (!tx) return { state: 'not_found', txid };
    if (tx.txid !== txid || !Array.isArray(tx.details) || !Number.isInteger(tx.confirmations)
      || !Array.isArray(tx.walletconflicts)) throw new WalletError('Invalid wallet transaction response');
    if (tx.confirmations < 0 || tx.walletconflicts.length) return { state: 'mismatch', txid };
    const matches = tx.details.filter((out) =>
      out.category === 'receive' && SHIELDED.has(out.pool) && out.address === invoice.address
      && rpcAmountZat(out.amount) === invoice.amountZat && exactMemo(out, invoice.memo)
      && Number.isSafeInteger(out.vout) && out.vout >= 0);
    if (matches.length !== 1) return { state: 'mismatch', txid };
    if (tx.confirmations < minConfirmations) return { state: 'pending', txid, confirmations: tx.confirmations };
    if (!Number.isSafeInteger(tx.blockheight) || tx.blockheight <= invoice.issuedHeight
      || typeof tx.blockhash !== 'string' || !TXID.test(tx.blockhash)) return { state: 'mismatch', txid };
    const out = matches[0];
    return { state: 'confirmed', txid, pool: out.pool, vout: out.vout,
      noteId: [txid,out.pool,out.vout].join(':'), amountZat: invoice.amountZat, confirmations: tx.confirmations };
  }

  function payoutMemo(payoutId) { return '20zec:bounty:' + requireID(payoutId); }

  async function validateAddress(address) {
    requireUa(address);
    await requireReady();
    const dest = await rpc('validateaddress', [address]);
    if (!dest?.isvalid || !Array.isArray(dest.receiver_types) || dest.receiver_types.length !== 1
      || dest.receiver_types[0] !== 'orchard') throw new WalletError('Use an Orchard-only Testnet Unified Address');
    return { address, network: 'testnet' };
  }

  async function startPayout({ address, amountZat, payoutId }) {
    if (payoutEnabled !== true) throw new WalletError('Testnet payout is disabled');
    validZat(amountZat, maxPayoutZat);
    const memo = payoutMemo(payoutId);
    await validateAddress(address);
    // Only an application-owned durable payout intent may call this. Never retry an ambiguous dispatch.
    const opid = await rpc('z_sendmany', ['ANY_ORCHARD', [{
      address, amount: Number(formatZat(amountZat)), memo: Buffer.from(memo).toString('hex'),
    }], minConfirmations, null, 'FullPrivacy']);
    if (typeof opid !== 'string' || !OPID.test(opid)) throw new WalletError('Unknown payout dispatch state');
    return { opid };
  }

  async function payoutStatus({ opid, address, amountZat, payoutId, txid }) {
    requireUa(address);
    validZat(amountZat);
    const memo = payoutMemo(payoutId);
    await requireReady();
    if (!txid) {
      if (typeof opid !== 'string' || !OPID.test(opid)) throw new WalletError('Invalid payout operation ID');
      const ops = await rpc('z_getoperationstatus', [[opid]]);
      if (!Array.isArray(ops)) throw new WalletError('Invalid payout status');
      const op = ops.find((item) => item.id === opid);
      // Ops are transient. Missing is not failure and must never cause an automatic resend.
      if (!op) return { state: 'unknown' };
      if (op.status === 'failed') return { state: 'failed', code: Number.isInteger(op.error?.code) ? op.error.code : null };
      if (op.status === 'queued' || op.status === 'executing') return { state: 'pending' };
      if (op.status !== 'success') return { state: 'unknown' };
      txid = op.result?.txid;
    }
    txid = normalizeTxID(txid);
    const tx = await getWalletTx(txid);
    if (!tx) return { state: 'broadcast', txid };
    if (tx.txid !== txid || !Array.isArray(tx.details) || !Number.isInteger(tx.confirmations)
      || !Array.isArray(tx.walletconflicts)) throw new WalletError('Invalid payout wallet response');
    if (tx.confirmations < 0 || tx.walletconflicts.length) return { state: 'unknown', txid };
    const matches = tx.details.filter((out) => out.category === 'send' && SHIELDED.has(out.pool)
      && out.address === address && rpcAmountZat(out.amount) === -amountZat && exactMemo(out, memo));
    if (matches.length !== 1) return { state: 'unknown', txid };
    const confirmed = tx.confirmations >= minConfirmations && TXID.test(tx.blockhash ?? '');
    return { state: confirmed ? 'confirmed' : 'broadcast', txid, confirmations: tx.confirmations };
  }

  function anchorMemo({ vaultId, commitment, anchorId }) {
    // IDs remain short public metadata (no secrets, salts, answers or user data).
    const valid = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(id);
    if (!valid(vaultId) || !valid(anchorId) || typeof commitment !== 'string' || !TXID.test(commitment)) {
      throw new WalletError('Invalid public vault anchor metadata');
    }
    return ['20zec', 'anchor', 'v1', vaultId, commitment, anchorId].join(':');
  }

  function anchorConfig(input) {
    const memo = anchorMemo(input);
    const address = requireUa(anchorAddress);
    if (!Number.isSafeInteger(anchorAmountZat) || anchorAmountZat < 0 || anchorAmountZat > MAX_MONEY) {
      throw new WalletError('Invalid Testnet anchor amount');
    }
    return { memo, address, amountZat: anchorAmountZat };
  }

  async function startAnchor(input, beforeDispatch = () => {}) {
    if (anchorEnabled !== true) throw new WalletError('Testnet anchoring is disabled');
    const { memo, address, amountZat } = anchorConfig(input);
    await validateAddress(address);
    const owner = await rpc('getaddressinfo', [address]);
    if (owner?.ismine !== true) throw new WalletError('Anchor recipient must belong to the Testnet wallet');

    // Persist dispatching only after read-only preflight, immediately before the send.
    // An ambiguous response is recovered by memo in wallet history, never resent.
    await beforeDispatch();
    let opid;
    try {
      opid = await rpc('z_sendmany', ['ANY_ORCHARD', [{
        address, amount: amountZat === 0 ? 0 : Number(formatZat(amountZat)),
        memo: Buffer.from(memo, 'utf-8').toString('hex'),
      }], anchorMinConfirmations, null, 'FullPrivacy']);
    } catch (error) {
      if (error instanceof WalletError && [-1,-3,-5,-8].includes(error.code)) {
        return { state: 'failed', reason: 'rpc_rejected', code: error.code };
      }
      return { state: 'unknown', reason: 'dispatch_outcome_unknown' };
    }
    if (typeof opid !== 'string' || !OPID.test(opid)) return { state: 'unknown', reason: 'dispatch_outcome_unknown' };
    return { state: 'pending', reason: 'wallet_queued', opid, address, amountZat };
  }

  async function anchorStatus(input) {
    let { opid, txid } = input;
    const { memo, address, amountZat } = anchorConfig(input);
    await requireReady();
    if (txid != null && txid !== '') txid = normalizeTxID(txid);
    else txid = null;
    let observedBroadcast = false;
    let recoveryReason = 'no_operation_id';
    if (!txid && opid != null && opid !== '') {
      if (typeof opid !== 'string' || !OPID.test(opid)) throw new WalletError('Invalid anchor operation ID');
      const ops = await rpc('z_getoperationstatus', [[opid]]);
      if (!Array.isArray(ops)) throw new WalletError('Invalid anchor operation status');
      const op = ops.find((entry) => entry.id === opid);
      if (op?.status === 'success') {
        txid = normalizeTxID(op.result?.txid);
        observedBroadcast = true;
      } else if (op?.status === 'queued' || op?.status === 'executing') {
        return { state: 'pending', reason: 'wallet_' + op.status };
      } else if (op?.status === 'failed') {
        return { state: 'failed', reason: 'wallet_failed', code: Number.isInteger(op.error?.code) ? op.error.code : null };
      } else {
        recoveryReason = op ? 'unrecognized_operation_status' : 'operation_missing';
      }
    }
    if (!txid) {
      const ids = new Set();
      for (let from = 0; from < 400; from += 100) {
        const rows = await rpc('z_listtransactions', [100, from, true]);
        if (!Array.isArray(rows)) throw new WalletError('Invalid anchor wallet history');
        for (const out of rows) {
          if (out.category === 'send' && SHIELDED.has(out.pool) && out.address === address
            && out.amountZat === -amountZat && exactMemo(out, memo) && out.status !== 'expired'
            && typeof out.txid === 'string' && TXID.test(out.txid)) ids.add(out.txid);
        }
        if (ids.size > 1) return { state: 'unknown', reason: 'multiple_matching_transactions' };
        if (rows.length < 100) break;
      }
      if (ids.size !== 1) return { state: 'unknown', reason: recoveryReason };
      txid = [...ids][0];
      observedBroadcast = true;
    }
    const tx = await getWalletTx(txid);
    if (!tx) {
      return { state: observedBroadcast ? 'broadcast' : 'unknown', reason: 'wallet_transaction_not_visible', txid };
    }
    if (tx.txid !== txid || !Array.isArray(tx.details) || !Number.isInteger(tx.confirmations)
      || !Array.isArray(tx.walletconflicts)) throw new WalletError('Invalid anchor transaction response');
    if (tx.confirmations < 0 || tx.walletconflicts.length) {
      return { state: 'unknown', reason: 'expired_or_conflicted', txid };
    }
    const matches = (category, zat) => tx.details.filter((out) => out.category === category
      && SHIELDED.has(out.pool) && out.address === address && rpcAmountZat(out.amount) === zat
      && exactMemo(out, memo) && Number.isSafeInteger(out.vout) && out.vout >= 0);
    const sent = matches('send', -amountZat);
    const received = matches('receive', amountZat);
    if (sent.length !== 1 || received.length !== 1 || sent[0].pool !== received[0].pool
      || sent[0].vout !== received[0].vout) {
      return { state: 'unknown', reason: 'memo_or_self_payment_not_verified', txid };
    }
    if (tx.confirmations < anchorMinConfirmations || !TXID.test(tx.blockhash ?? '')
      || !Number.isSafeInteger(tx.blockheight) || tx.blockheight < 1) {
      return { state: 'broadcast', reason: 'awaiting_confirmations', txid, confirmations: tx.confirmations };
    }
    return { state: 'confirmed', reason: 'wallet_verified_shielded_memo', txid, confirmations: tx.confirmations,
      blockHeight: tx.blockheight, blockHash: tx.blockhash, pool: sent[0].pool, vout: sent[0].vout,
      walletVerified: true, publicMemoProof: false };
  }

  return { status, issueInvoice, verifyPayment, validateAddress, startPayout, payoutStatus, startAnchor, anchorStatus };
}
