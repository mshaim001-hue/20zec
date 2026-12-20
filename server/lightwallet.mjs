import { randomBytes } from 'node:crypto';
import { paymentURI } from './zcash-wallet.mjs';

// The driver is trusted local wallet code, not a remote public explorer.
// It normalizes only wallet-decrypted transfers and validated chain metadata.
const TXID = /^[a-f0-9]{64}$/i;
const ID = /^[a-z0-9_-]{1,96}$/i;
const UA = /^utest1[a-z0-9]{10,580}$/;
const pools = new Set(['orchard', 'ironwood']);
const good = (condition, reason) => {
  if (!condition) throw Error('Lightwallet: ' + reason);
};
const uint = x => Number.isSafeInteger(x) && x >= 0;
const id = value => { good(typeof value === 'string' && ID.test(value), 'invalid reference'); return value; };
const addr = value => { good(typeof value === 'string' && UA.test(value), 'Testnet unified address required'); return value; };
const transactionId = value => { good(typeof value === 'string' && TXID.test(value), 'invalid transaction ID'); return value.toLowerCase(); };
const amount = (value, cap = 100_000_000) => {
  good(uint(value) && value > 0 && value <= cap, 'invalid or excessive Testnet amount');
  return value;
};

export function createLightwallet({driver, minConfirmations = 2, anchorAddress,
  anchorEnabled = false, payoutEnabled = false, anchorAmountZat = 1000,
  maxAnchorZat = 1000, maxPayoutZat = 50_000_000, maxReadLagBlocks = 0} = {}) {
  good(driver && typeof driver.status === 'function', 'missing local driver');
  good(uint(minConfirmations) && minConfirmations >= 2, 'at least two confirmations required');
  good(uint(maxReadLagBlocks) && maxReadLagBlocks<=2, 'invalid scan freshness bound');
  amount(maxAnchorZat); amount(maxPayoutZat); amount(anchorAmountZat, maxAnchorZat);
  if (anchorEnabled) addr(anchorAddress);

  async function status() {
    const s = await driver.status();
    good(s?.network === 'testnet', 'non-Testnet wallet refused');
    const ready = s.synced === true && uint(s.scannedHeight) && s.scannedHeight > 0 &&
      uint(s.tipHeight) && s.scannedHeight<=s.tipHeight && s.tipHeight-s.scannedHeight<=maxReadLagBlocks;
    return {network:'testnet', ready, scannedHeight:s.scannedHeight};
  }

  async function requireReady() {
    const s = await status();
    good(s.ready, 'wallet not fully scanned');
    return s;
  }

  async function inspectAddress(address, owned = false) {
    addr(address);
    const d = await driver.validateAddress(address);
    good(d?.network === 'testnet' && d.address === address &&
      Array.isArray(d.receivers) && d.receivers.length === 1 && d.receivers[0] === 'orchard' &&
      (!owned || d.owned === true), 'valid Orchard-only Testnet address required');
    return {address, network:'testnet'};
  }
  async function validateAddress(address) {
    await requireReady();
    return inspectAddress(address);
  }

  async function issueInvoice({amountZat, invoiceId}) {
    amount(amountZat); id(invoiceId);
    const {scannedHeight} = await requireReady();
    const address = await driver.newOrchardAddress();
    await inspectAddress(address, true);
    const memo = '20zec:pack:' + invoiceId + ':' + randomBytes(16).toString('hex');
    return {address, amountZat, memo, issuedHeight:scannedHeight, uri:paymentURI(address, amountZat, memo)};
  }

  // A match is scoped to one output in the receiver's/sender's own wallet,
  // never inferred from an amount or public transaction alone.
  async function matching({address, amountZat, memo, txid, direction}, scannedHeight) {
    const rows = await driver.transfers(txid ? {txid} : {});
    good(Array.isArray(rows) && rows.length <= 10000, 'unusable wallet history');
    const matched = rows.filter(row => typeof row?.txid === 'string' && TXID.test(row.txid) &&
      (!txid || row.txid.toLowerCase() === txid) && row.direction === direction && row.address === address &&
      row.amountZat === amountZat && row.memo === memo && pools.has(row.pool) && uint(row.outputIndex) &&
      row.conflicted === false);
    if (matched.length > 1) return {state:'mismatch'};
    if (!matched.length) return {state:txid ? 'mismatch' : 'not_found'};
    const row = matched[0], found = transactionId(row.txid);
    if (row.status === 'pending') return {state:'pending', txid:found};
    if (row.status !== 'mined' || !uint(row.blockHeight) || row.blockHeight === 0 ||
        row.blockHeight > scannedHeight || !uint(row.confirmations) ||
        row.confirmations !== scannedHeight - row.blockHeight + 1 ||
        !TXID.test(row.blockHash ?? '')) return {state:'mismatch'};
    const state = row.confirmations >= minConfirmations ? 'confirmed' : 'pending';
    return {state, txid:found, confirmations:row.confirmations, blockHeight:row.blockHeight,
      blockHash:row.blockHash, pool:row.pool, outputIndex:row.outputIndex};
  }

  async function verifyPayment({invoice, txid}) {
    addr(invoice?.address); amount(invoice?.amountZat);
    good(typeof invoice.memo === 'string' && /^20zec:pack:[a-z0-9_-]{1,96}:[a-f0-9]{32}$/i.test(invoice.memo) &&
      uint(invoice.issuedHeight) && invoice.issuedHeight > 0, 'invalid invoice');
    const s = await requireReady();
    const match = await matching({...invoice, txid:txid ? transactionId(txid) : null, direction:'receive'}, s.scannedHeight);
    if (match.state !== 'confirmed') return match;
    if (match.blockHeight <= invoice.issuedHeight) return {state:'mismatch'};
    return {state:'confirmed', txid:match.txid, pool:match.pool, vout:match.outputIndex,
      noteId:[match.txid,match.pool,match.outputIndex].join(':'), amountZat:invoice.amountZat, confirmations:match.confirmations};
  }

  function anchor({vaultId, commitment, anchorId}) {
    return {address:addr(anchorAddress), amountZat:anchorAmountZat,
      memo:['20zec','anchor','v1',id(vaultId),transactionId(commitment),id(anchorId)].join(':')};
  }
  function payout({address, amountZat, payoutId}) {
    return {address:addr(address), amountZat:amount(amountZat,maxPayoutZat), memo:'20zec:bounty:'+id(payoutId)};
  }
  async function send(transfer, owned, beforeDispatch = () => {}) {
    await requireReady();
    await inspectAddress(transfer.address, owned);
    good(typeof driver.sendShielded === 'function' && driver.shieldedOnly === true,
      'driver cannot guarantee shielded-only sending');
    // Persist intent before the only broadcast. A timeout must be reconciled
    // from the exact outgoing wallet record, never sent again automatically.
    await beforeDispatch();
    const txid = transactionId(await driver.sendShielded(transfer));
    return {opid:txid};
  }
  async function startAnchor(input, beforeDispatch) {
    good(anchorEnabled === true, 'anchor disabled');
    return send(anchor(input), true, beforeDispatch);
  }
  async function startPayout(input) {
    good(payoutEnabled === true, 'payout disabled');
    return send(payout(input), false);
  }
  async function anchorStatus(input) {
    const s = await requireReady();
    const transfer = anchor(input);
    const txid = input.txid || input.opid;
    const sent = await matching({...transfer, txid:txid ? transactionId(txid):null, direction:'send'},s.scannedHeight);
    if (!sent.txid) return {state:'unknown'};
    const received = await matching({...transfer, txid:sent.txid, direction:'receive'},s.scannedHeight);
    if (sent.state === 'confirmed' && received.state === 'confirmed' &&
        sent.blockHash === received.blockHash && sent.blockHeight === received.blockHeight &&
        sent.pool === received.pool && sent.outputIndex === received.outputIndex) {
      return {state:'confirmed', txid:sent.txid, confirmations:sent.confirmations, walletVerified:true};
    }
    return {state:'broadcast', txid:sent.txid};
  }
  async function payoutStatus(input) {
    const s = await requireReady();
    const txid = input.txid || input.opid;
    const sent = await matching({...payout(input), txid:txid ? transactionId(txid):null, direction:'send'},s.scannedHeight);
    return sent.state === 'confirmed' ? {state:'confirmed',txid:sent.txid,confirmations:sent.confirmations} :
      sent.txid ? {state:'broadcast',txid:sent.txid} : {state:'unknown'};
  }

  return {status,validateAddress,issueInvoice,verifyPayment,startAnchor,anchorStatus,startPayout,payoutStatus};
}
