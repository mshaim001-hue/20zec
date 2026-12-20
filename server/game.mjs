import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSecret, SECRET_CATEGORIES } from './overpay.mjs';

const digest = (input) => createHash('sha256').update(input, 'utf8').digest('hex');
export const commitmentFor = (secret, salt) => digest(secret + salt);

export class GameError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
const expect = (ok, message, status) => { if (!ok) throw new GameError(message, status); };
const isZat = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value, bytes, label) => {
  expect(typeof value === 'string' && value.trim().length > 0 &&
    Buffer.byteLength(value.trim(), 'utf8') <= bytes && !/[\u0000-\u001f\u007f]/u.test(value),
    'Enter a valid ' + label + '.', 400);
  return value.trim();
};
const emptyPlayer = () => ({ questionsLeft: 0, guessesLeft: 0, clues: [] });
const ttl = 24 * 60 * 60 * 1000;

export function createGame({ dbPath, overpay = null, wallet = null, payoutEnabled = false, anchorEnabled = false,
  packZat = 1_000_000, initialBountyZat = 5_000_000, maxPayoutZat = 50_000_000, nominalPackUsdMicros = 2_000_000, qrFor = async () => null, now = Date.now }) {
  expect(isZat(packZat) && packZat >= 10 && packZat % 10 === 0 &&
    packZat <= 100_000_000 && isZat(nominalPackUsdMicros) && nominalPackUsdMicros % 5 === 0 && isZat(initialBountyZat) && isZat(maxPayoutZat) && initialBountyZat > 0 && initialBountyZat < maxPayoutZat && maxPayoutZat <= 100_000_000,
    'Invalid testnet amount configuration.', 500);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id = 1), json TEXT NOT NULL)');
  const read = db.prepare('SELECT json FROM state WHERE id = 1');
  const init = db.prepare('INSERT OR IGNORE INTO state VALUES (1, ?)');
  const save = db.prepare('UPDATE state SET json = ? WHERE id = 1 AND json = ?');
  const initial = { version: 2, nextId: 1, vault: null, lastReveal: null, players: {}, invoices: {},
    notes: {}, receipts: {}, total: { receivedZat: 0, bountyZat: 0, seedZat: 0, operatorZat: 0,
      billedUsdMicros: 0, totalTokens: 0 }, opening: null };
  init.run(JSON.stringify(initial));
  let serialized = read.get().json;
  let state = JSON.parse(serialized);
  // Close over unrevealed secrets only. The DB receives the commitment, never its preimage.
  const liveSecrets = new Map();
  if (state.version === 1) {
    expect(!state.vault && Object.keys(state.invoices).length === 0 && state.total.receivedZat === 0,
      'Legacy database has live vault data. Archive and reconcile it privately before starting this version.', 503);
    mutate(s => { s.version = 2; s.opening = null; });
  }
  expect(state.version === 2, 'Unsupported vault database version.', 503);
  if (['anchoring','open'].includes(state.vault?.status)) {
    mutate(s => { s.vault.status = 'recovery_required'; });
  }
  let queued = 0;
  let tail = Promise.resolve();

  function mutate(fn) {
    const draft = structuredClone(state);
    const value = fn(draft);
    const next = JSON.stringify(draft);
    expect(save.run(next, serialized).changes === 1, 'Another server instance wrote the state. Restart this instance.', 503);
    serialized = next;
    state = draft;
    return value;
  }
  function enqueue(fn, { idleOnly = false } = {}) {
    if (idleOnly && queued !== 0) return Promise.resolve(null);
    if (queued >= 8) return Promise.reject(new GameError('Server busy. Try again in a moment.', 429));
    queued++;
    const result = tail.then(fn).finally(() => { queued--; });
    tail = result.catch(() => {});
    return result;
  }
  function session(value) {
    return /^[0-9a-f]{64}$/.test(value ?? '') ? value : randomBytes(32).toString('hex');
  }
  function playerKey(sid) { return digest(sid); }
  function snapshot(sid) {
    const owner = playerKey(sid);
    const v = state.vault;
    const p = state.players[owner];
    const invoice = p?.invoiceId ? state.invoices[p.invoiceId] : null;
    return {
      vault: v ? { id:v.id, commitment:v.commitment, bountyZat:v.bountyZat, seedZat:v.seedZat,
        status:v.status, anchorStatus:v.anchor?.status ?? null, anchorTxid:v.anchor?.txid ?? null,
        category:v.category ?? null, generationProvider:v.generationProvider ?? null } : null,
      player: p ? { questionsLeft:p.questionsLeft, guessesLeft:p.guessesLeft, clues:p.clues, lastGuessCorrect:p.lastGuessCorrect ?? null, lastGuessProvider:p.lastGuessProvider ?? null } : emptyPlayer(),
      invoice: invoice ? { id:invoice.id, uri:invoice.uri, amountZat:invoice.amountZat,
        qr:invoice.qr, status:invoice.status, expiresAt:invoice.expiresAt } : null,
      lastReveal: state.lastReveal,
      ledger: { ...state.total, nominalPackUsdMicros, directInferenceUsed:state.directInferenceUsed === true,
        projectedMarginUsdMicros:state.directInferenceUsed ? null :
          state.total.receivedZat / packZat * (nominalPackUsdMicros / 5) - state.total.billedUsdMicros },
      available: { inference: !!overpay, wallet: !!wallet, payout: !!wallet && payoutEnabled, anchor: !!wallet && anchorEnabled },
    };
  }
  function bill(receipt) {
    if (!receipt) return;
    expect(typeof receipt.orderId === 'string' && /^[A-Za-z0-9:_-]{1,100}$/.test(receipt.orderId), 'Invalid inference receipt.', 502);
    if (Object.hasOwn(state.receipts, receipt.orderId)) return;
    expect(isZat(receipt.billedUsdMicros) && isZat(receipt.totalTokens), 'Invalid inference receipt.', 502);
    mutate(draft => {
      // Receipts survive rejected model outputs and idempotent retries.
      draft.receipts = { ...draft.receipts, [receipt.orderId]: receipt };
      draft.total.billedUsdMicros += receipt.billedUsdMicros;
      draft.total.totalTokens += receipt.totalTokens;
    });
  }
  async function inference(method, input) {
    expect(overpay, 'Overpay credits are not connected.', 503);
    try {
      const result = await overpay[method]({...input, beforeFallback: () => {
        const id = input.requestId;
        // Requests are valid for at most ttl. Keep the active dispatch marker
        // through retries and restarts without persisting model output.
        const time = now();
        expect(!Object.hasOwn(state.fallbackAttempts ?? {}, id),
          'The backup request was already sent. Operator review is required before retrying.', 503);
        mutate(s => {
          s.fallbackAttempts = Object.fromEntries(Object.entries(s.fallbackAttempts ?? {})
            .filter(([,started]) => time - started <= ttl));
          s.fallbackAttempts[id] = time;
          s.directInferenceUsed = true;
        });
      }});
      bill(result.receipt);
      const provider = result.provider === 'openai' ? 'openai' : result.provider === 'overpay' || result.receipt ? 'overpay' : null;
      return {...result, provider};
    } catch (error) {
      if (error.receipt) bill(error.receipt);
      if (error instanceof GameError) throw error;
      const failure = new GameError('The keeper did not return a usable response. Try again after a moment.', 502);
      failure.cause = error;
      throw failure;
    }
  }
  async function openVault() {
    if (state.vault && !['paid','replacement_authorized'].includes(state.vault.status)) return;
    if (!overpay || !wallet || !anchorEnabled || !payoutEnabled) return;
    const previous = state.vault;
    const previousSecret = state.lastReveal?.secret;
    if (!state.opening) mutate(s => { s.opening = { id: randomUUID(), start: now() }; });
    const { id, start } = state.opening;
    if (now() - start > ttl) throw new GameError('Vault setup requires operator reconciliation.', 503);
    const { secret, category, provider } = await inference('generateSecret', { requestId: id, previousSecret });
    let validSecret;
    try { validSecret = normalizeSecret(secret); }
    catch { throw new GameError('The guardian did not produce a valid secret.', 502); }
    expect(!previousSecret || previousSecret.toLowerCase() !== validSecret.toLowerCase(),
      'The guardian repeated the last vault secret. Operator review required.', 502);
    const salt = randomBytes(32).toString('hex');
    const vaultId = state.nextId;
    mutate(s => {
      s.vault = { id:s.nextId++, commitment:commitmentFor(validSecret, salt),
        category:SECRET_CATEGORIES.includes(category) ? category : null, generationProvider:provider,
        status:'anchoring', bountyZat:previous?.status === 'paid' ? previous.seedZat : initialBountyZat, seedZat:0,
        anchor:{ id:randomUUID(), status:'pending', dispatch:'ready', txid:null }, payout:null };
      s.opening = null;
      s.players = {};
    });
    liveSecrets.set(vaultId, { secret:validSecret, salt });
  }
  async function progressAnchor() {
    const v = state.vault;
    if (!wallet || !anchorEnabled || v?.status !== 'anchoring' || !liveSecrets.has(v.id)) return;
    if (v.anchor.dispatch === 'ready') {
      try {
        const dispatched = await wallet.startAnchor(
          { vaultId:String(v.id), commitment:v.commitment, anchorId:v.anchor.id },
          () => mutate(s => { s.vault.anchor.dispatch = 'dispatching'; }),
        );
        if (dispatched.state === 'failed') {
          mutate(s => { s.vault.anchor.status = 'reconcile'; s.vault.status = 'recovery_required'; });
          liveSecrets.delete(v.id);
          return;
        }
        const { opid } = dispatched;
        expect(typeof opid === 'string' && opid, 'Missing anchor operation ID.', 502);
        mutate(s => { Object.assign(s.vault.anchor, { opid, status:'confirming', dispatch:'submitted' }); });
      } catch {
        // Before the dispatch callback, a failed preflight can safely retry.
        // After it, recover by memo and never send twice.
        return;
      }
    }
    const active = state.vault.anchor;
    const result = await wallet.anchorStatus({ opid:active.opid, vaultId:String(v.id), commitment:v.commitment,
      anchorId:active.id, txid:active.txid });
    const verifiedTxid = typeof result.txid === 'string' && /^[0-9a-f]{64}$/i.test(result.txid) ? result.txid : '';
    if (verifiedTxid && verifiedTxid !== active.txid) mutate(s => { s.vault.anchor.txid = verifiedTxid; });
    if (result.state === 'confirmed' && verifiedTxid && result.walletVerified === true) {
      const recovery = state.carryover;
      if (recovery?.status === 'pending') {
        const invoice = state.invoices[recovery.invoiceId];
        expect(recovery.targetVaultId === v.id && invoice?.status === 'waiting' && invoice.vaultId === recovery.sourceVaultId,
          'Replacement receipt state needs operator reconciliation.', 503);
        const verified = await wallet.verifyPayment({ invoice, txid:recovery.txid });
        expect(verified.state === 'confirmed' && verified.amountZat === packZat && verified.noteId === recovery.noteId &&
          !Object.hasOwn(state.notes, verified.noteId) && v.bountyZat + packZat / 2 <= maxPayoutZat,
          'Replacement receipt needs operator reconciliation.', 503);
        mutate(s => {
          const p = s.players[invoice.owner] ??= emptyPlayer();
          p.invoiceId = invoice.id;
          s.invoices[invoice.id].originalVaultId = recovery.sourceVaultId;
          s.invoices[invoice.id].vaultId = v.id;
          creditVerified(s, invoice.owner, invoice.id, recovery.noteId);
          s.carryover.status = 'credited';
          s.vault.anchor.status = 'confirmed';
          s.vault.status = 'open';
        });
      } else {
        mutate(s => { s.vault.anchor.status = 'confirmed'; s.vault.status = 'open'; });
      }
    } else if (result.state === 'failed') {
      mutate(s => { s.vault.anchor.status = 'reconcile'; s.vault.status = 'recovery_required'; });
      liveSecrets.delete(v.id);
    } else if (result.state === 'broadcast' && active.status !== 'confirming') {
      mutate(s => { s.vault.anchor.status = 'confirming'; });
    }
  }
  function requireOpen() {
    const v = state.vault;
    expect(v?.status === 'open' && v.anchor?.status === 'confirmed' && liveSecrets.has(v.id),
      'The vault is not accepting actions right now.');
    return v;
  }
  function secretFor(v) {
    const parts = liveSecrets.get(v.id);
    expect(parts && commitmentFor(parts.secret, parts.salt) === v.commitment,
      'Vault secret unavailable. Operator reconciliation required.', 503);
    return parts;
  }
  async function issue(sid) {
    const v = requireOpen();
    expect(wallet && payoutEnabled, 'Testnet receiving and payout must be enabled before buying a pack.', 503);
    const owner = playerKey(sid);
    const player = state.players[owner];
    expect(!player?.guessesLeft, 'Use your current final attempt before opening another pack.');
    const prev = player?.invoiceId ? state.invoices[player.invoiceId] : null;
    if (prev?.status === 'waiting' && prev.expiresAt > now()) return;
    const openInvoices = Object.values(state.invoices).filter(i => i.status === 'waiting' && i.expiresAt > now());
    expect(openInvoices.length < 60, 'Too many open invoices. Try again later.', 429);
    const potentialBounty = v.bountyZat + (1 + openInvoices.filter(i => i.vaultId === v.id).length) * packZat / 2;
    expect(potentialBounty <= maxPayoutZat, 'This vault is at its Testnet payout limit. No new invoices.');
    const id = randomUUID();
    const details = await wallet.issueInvoice({ amountZat:packZat, invoiceId:id });
    expect(details.amountZat === packZat && typeof details.address === 'string' &&
      typeof details.uri === 'string' && details.uri.startsWith('zcash:'), 'The wallet did not issue a valid Testnet request.', 502);
    const qr = await qrFor(details.uri);
    mutate(s => {
      if (prev?.status === 'waiting') s.invoices[prev.id].status = 'expired';
      s.invoices[id] = { ...details, id, qr, vaultId:v.id, owner, status:'waiting', expiresAt:now() + 60*60*1000 };
      const p = s.players[owner] ??= emptyPlayer();
      p.invoiceId = id;
    });
  }
  async function check(sid, { txid } = {}) {
    const v = requireOpen();
    expect(wallet, 'Testnet wallet is not connected.', 503);
    const owner = playerKey(sid);
    const current = state.players[owner]?.invoiceId;
    const invoice = current ? state.invoices[current] : null;
    expect(invoice && invoice.owner === owner && invoice.vaultId === v.id, 'No Question Pack invoice belongs to this session.', 404);
    if (invoice.status === 'confirmed') return;
    expect(invoice.status === 'waiting' && invoice.expiresAt > now(), 'This invoice expired. Contact the operator if you paid.');
    if (txid) expect(typeof txid === 'string' && /^[a-fA-F0-9]{64}$/.test(txid), 'Paste a valid Testnet transaction ID.', 400);
    let verified;
    try { verified = await wallet.verifyPayment({ invoice, txid:txid?.toLowerCase() }); }
    catch { throw new GameError('The receiving wallet is not ready. Try again shortly.', 503); }
    if (verified.state !== 'confirmed') {
      const messages = {
        pending:'Payment is still waiting for Testnet confirmations.',
        not_found:'No matching payment is visible in the receiving wallet yet.',
        mismatch:'The payment does not match this shielded invoice.',
      };
      throw new GameError(messages[verified.state] ?? 'The recipient wallet is not ready.', 409);
    }
    expect(verified.amountZat === invoice.amountZat, 'Wallet amount does not match the invoice.', 502);
    const note = verified.noteId;
    expect(typeof note === 'string' && /^[\w:-]{1,140}$/.test(note), 'Missing unique wallet receipt.', 502);
    expect(!Object.hasOwn(state.notes, note), 'This confirmed wallet receipt has already been credited.');
    expect(v.bountyZat + packZat / 2 <= maxPayoutZat, 'The Testnet payout cap was reached. The operator needs to reconcile this receipt.');
    mutate(s => creditVerified(s, owner, current, note));
  }
  function creditVerified(s, owner, invoiceId, note) {
    const bounty = packZat / 10 * 5, seed = packZat / 10 * 3, operator = packZat / 10 * 2;
    const p = s.players[owner];
    s.notes = { ...s.notes, [note]: invoiceId };
    s.invoices[invoiceId].status = 'confirmed';
    s.invoices[invoiceId].noteId = note;
    p.questionsLeft += 5;
    p.guessesLeft += 1;
    s.vault.bountyZat += bounty;
    s.vault.seedZat += seed;
    s.total.receivedZat += packZat;
    s.total.bountyZat += bounty;
    s.total.seedZat += seed;
    s.total.operatorZat += operator;
  }
  // Invoked by the offline operator only; never registered as an HTTP action.
  function prepareCarryover({ invoiceId, txid, expectedAnchorTxid }) {
    return enqueue(async () => {
      const v = state.vault;
      const i = state.invoices[invoiceId];
      const p = i && state.players[i.owner];
      expect(wallet && v?.status === 'recovery_required' && v.anchor?.status === 'confirmed' &&
        v.anchor.txid === expectedAnchorTxid && /^[a-f0-9]{64}$/.test(expectedAnchorTxid) &&
        !v.payout && !state.carryover && !state.lastReveal && state.total.receivedZat === 0 &&
        Object.keys(state.invoices).length === 1 && Object.keys(state.notes).length === 0 &&
        i?.id === invoiceId && i.vaultId === v.id && i.amountZat === packZat && i.status === 'waiting' &&
        p?.invoiceId === invoiceId && p.questionsLeft === 0 && p.guessesLeft === 0 && p.clues.length === 0 &&
        /^[a-f0-9]{64}$/.test(txid) && initialBountyZat + packZat / 2 <= maxPayoutZat,
        'Carryover requires one uncredited invoice and an explicitly identified abandoned vault.');
      const verified = await wallet.verifyPayment({ invoice:i, txid });
      expect(verified.state === 'confirmed' && verified.txid === txid && verified.amountZat === packZat &&
        Number.isSafeInteger(verified.confirmations) && verified.confirmations >= 2 &&
        /^[A-Za-z0-9_:-]{1,140}$/.test(verified.noteId ?? ''), 'Cannot carry over an unverified payment.');
      mutate(s => {
        s.retiredVault = { ...structuredClone(v), status:'abandoned', reason:'unrevealed_process_ended' };
        s.carryover = { invoiceId, txid, noteId:verified.noteId, sourceVaultId:v.id,
          targetVaultId:s.nextId, status:'pending' };
        s.vault.status = 'replacement_authorized';
      });
      return { sourceVaultId:v.id,targetVaultId:state.carryover.targetVaultId };
    });
  }
  async function ask(sid, input) {
    const v = requireOpen();
    const owner = playerKey(sid);
    const q = text(input.question, 280, 'yes/no question');
    const p = state.players[owner];
    expect(p && p.questionsLeft > 0, 'A confirmed Question Pack is required.');
    if (p.clues.some(c => c.question.toLowerCase() === q.toLowerCase())) return;
    const pending = p.pendingQuestion;
    expect(!pending || pending.question === q, 'Retry the previous question before starting another.');
    if (!pending) mutate(s => { s.players[owner].pendingQuestion = { question:q, id:randomUUID(), start:now() }; });
    const operation = state.players[owner].pendingQuestion;
    expect(now() - operation.start <= ttl, 'The inference order needs operator reconciliation.');
    let answer, provider;
    try {
      ({ answer, provider } = await inference('answerQuestion', { requestId:operation.id, secret:secretFor(v).secret, question:q }));
      expect(['YES','NO','INVALID'].includes(answer), 'The guardian did not give a yes/no answer.', 502);
    } catch (e) {
      // A documented delivered-invalid response is terminal; do not debit the pack.
      if (e.cause?.receipt) mutate(s => { delete s.players[owner].pendingQuestion; });
      throw e;
    }
    mutate(s => {
      const p = s.players[owner];
      p.questionsLeft--;
      p.clues.push({ question:q, answer, ...(provider ? {provider} : {}) });
      delete p.pendingQuestion;
    });
  }
  async function guess(sid, input) {
    const v = requireOpen();
    const owner = playerKey(sid);
    const value = text(input.guess, 180, 'final answer');
    expect([...new Intl.Segmenter('en', { granularity:'grapheme' }).segment(value)].length <= 20,
      'The answer must fit in 20 cells.', 400);
    const address = text(input.address, 600, 'shielded Testnet address');
    const p = state.players[owner];
    expect(p && p.guessesLeft > 0, 'No final attempt is available.');
    expect(wallet && payoutEnabled, 'Testnet payout is not ready.', 503);
    expect(address.startsWith('utest1'), 'Provide a shielded Testnet unified address.', 400);
    try {
      expect(await wallet.validateAddress(address) !== false, 'The Testnet wallet rejected this shielded address.', 400);
    } catch {
      throw new GameError('The wallet could not verify this shielded Testnet address.', 400);
    }
    const pending = p.pendingGuess;
    expect(!pending || (pending.guess === value && pending.address === address), 'Retry the previous final answer and address first.');
    if (!pending) mutate(s => { s.players[owner].pendingGuess = { guess:value, address, id:randomUUID(), start:now() }; });
    const op = state.players[owner].pendingGuess;
    expect(now() - op.start <= ttl, 'The inference order needs operator reconciliation.');
    const parts = secretFor(v);
    let correct, provider;
    try {
      ({ correct, provider } = await inference('judgeGuess', { requestId:op.id, secret:parts.secret, guess:value }));
    } catch (error) {
      if (error.cause?.receipt) mutate(s => { delete s.players[owner].pendingGuess; });
      throw error;
    }
    expect(typeof correct === 'boolean', 'The guardian did not give a verdict.', 502);
    mutate(s => {
      const p = s.players[owner];
      p.guessesLeft--;
      p.lastGuessCorrect = correct;
      p.lastGuessProvider = provider;
      delete p.pendingGuess;
      if (correct) {
        s.vault.status = 'payout_pending';
        s.vault.payout = { id:randomUUID(), owner, address, amountZat:v.bountyZat, status:'ready' };
        s.lastReveal = { vaultId:v.id, secret:parts.secret, salt:parts.salt, commitment:v.commitment,
          anchorStatus:v.anchor.status, anchorTxid:v.anchor.txid, payoutStatus:'pending', payoutTxid:null };
      }
    });
    if (correct) liveSecrets.delete(v.id);
  }
  async function progressPayout() {
    const p = state.vault?.payout;
    if (!wallet || !payoutEnabled || !p || state.vault.status !== 'payout_pending') return;
    if (p.status === 'ready') {
      // Write dispatch intent first. If the reply is lost, recover by unique
      // wallet memo. Never send the same payment twice on ambiguous failures.
      mutate(s => { s.vault.payout.status = 'dispatching'; });
      try {
        const { opid } = await wallet.startPayout({ address:p.address, amountZat:p.amountZat, payoutId:p.id });
        expect(typeof opid === 'string' && opid, 'Missing wallet operation ID.', 502);
        mutate(s => { Object.assign(s.vault.payout, { opid, status:'submitted' }); });
      } catch {
        // The payout worker may still have accepted this operation.
        return;
      }
    }
    const active = state.vault.payout;
    const result = await wallet.payoutStatus({ opid:active.opid, address:active.address, amountZat:active.amountZat,
      payoutId:active.id, txid:active.txid });
    if (result.txid && /^[0-9a-f]{64}$/i.test(result.txid)) {
      mutate(s => { s.vault.payout.txid = result.txid; s.lastReveal.payoutTxid = result.txid; });
    }
    if (result.state === 'confirmed' && state.vault.payout.txid) {
      mutate(s => { s.vault.status = 'paid'; s.vault.payout.status = 'paid'; s.lastReveal.payoutStatus = 'confirmed'; });
    } else if (result.state === 'failed') {
      mutate(s => { s.vault.payout.status = 'reconcile'; s.lastReveal.payoutStatus = 'reconcile'; });
    }
  }
  async function tick() {
    return enqueue(async () => {
      await progressPayout();
      await openVault();
      await progressAnchor();
    }, { idleOnly:true });
  }
  async function action(sid, name, body = {}) {
    return enqueue(async () => {
      const handler = { invoice:issue, check, question:ask, guess }[name];
      expect(handler && Object.hasOwn({invoice:1,check:1,question:1,guess:1}, name), 'Unknown operation.', 404);
      await handler(sid, body);
      return snapshot(sid);
    });
  }
  return { session, snapshot, action, tick, bill, prepareCarryover, close() { liveSecrets.clear(); db.close(); } };
}
