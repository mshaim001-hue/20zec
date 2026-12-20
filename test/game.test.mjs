import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGame, commitmentFor } from '../server/game.mjs';
import { createAppServer } from '../server/http.mjs';

const joiner = { address: 'utest1fixture', amountZat:10_000, uri:'zcash:utest1fixture?amount=0.0001', memo:'fixture' };
function harness(t, overrides={}) {
  const root = mkdtempSync(join(tmpdir(),'20zec-tests-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let generated=0, payouts=0, payoutsConfirmed=0, anchorCalls=0, anchorConfirmed=true, lostAnchorReply=false;
  let note='receipt:1', visible=true, lostDispatch=false;
  const receipt=id=>({orderId:id, model:'fixture-only', billedUsdMicros:10_000, totalTokens:5});
  const overpay={
    generateSecret: async ({requestId})=>({secret:++generated===1?'brass compass':'paper sundial',receipt:receipt(requestId)}),
    answerQuestion:async ({requestId,question})=>({answer:question.includes('living')?'NO':'YES',receipt:receipt(requestId)}),
    judgeGuess:async ({requestId,guess})=>({correct:guess==='compass',receipt:receipt(requestId)}),
  };
  const wallet={
    startAnchor:async ({vaultId},beforeDispatch)=>{ assert.match(vaultId,/^\d+$/); await beforeDispatch(); anchorCalls++; if (lostAnchorReply) throw Error('lost anchor ack'); return {opid:'test-anchor'}; },
    anchorStatus:async ({vaultId})=>{ assert.match(vaultId,/^\d+$/); return anchorConfirmed?{state:'confirmed',txid:'a'.repeat(64),confirmations:2,walletVerified:true}:{state:'broadcast',txid:'a'.repeat(64),confirmations:0}; },
    issueInvoice:async input=>({...joiner,amountZat:input.amountZat}),
    verifyPayment:async ({invoice})=>visible?{state:'confirmed',noteId:note,amountZat:invoice.amountZat}:{state:'pending'},
    validateAddress:async address=>address==='utest1fixture',
    startPayout:async ()=>{payouts++;if(lostDispatch)throw Error('lost ack');return {opid:'test-op'};},
    payoutStatus:async ()=>payoutsConfirmed?{state:'confirmed',txid:'c'.repeat(64)}:{state:'pending'},
  };
  const opts={dbPath:join(root,'vault.sqlite'),overpay,wallet,payoutEnabled:true,anchorEnabled:true,packZat:10_000,
    initialBountyZat:20_000,qrFor:async()=>null,...overrides};
  return {opts,anchorCalls:()=>anchorCalls,anchorPending:()=>{anchorConfirmed=false},confirmAnchor:()=>{anchorConfirmed=true},loseAnchorReply:()=>{lostAnchorReply=true},payouts:()=>payouts,confirm:()=>{payoutsConfirmed++},hidden:()=>{visible=false},shown:()=>{visible=true},loseReply:()=>{lostDispatch=true},setNote:v=>{note=v}};
}
test('recipient receipt unlocks once; notes private; settled inference recorded; real game win rolls simulated vault',async t=>{
  const h=harness(t);
  const g=createGame(h.opts);
  t.after(()=>g.close());
  const a=g.session(), b=g.session();
  assert.notEqual(a,b);
  await g.tick();
  const first=g.snapshot(a);
  assert.equal(first.vault.bountyZat,20_000);
  assert.equal(first.vault.anchorStatus,'confirmed');
  assert.equal(first.vault.anchorTxid,'a'.repeat(64));
  assert(!JSON.stringify(first).includes('brass compass'));
  await assert.rejects(g.action(a,'question',{question:'Is it living?'}),/confirmed Question Pack/);
  await g.action(a,'invoice');
  h.hidden();
  await assert.rejects(g.action(a,'check'),/confirmations/);
  h.shown();
  await g.action(a,'check');
  const checked=await g.action(a,'check');
  assert.equal(checked.player.questionsLeft,5);
  assert.equal(checked.player.guessesLeft,1);
  assert.equal(checked.vault.bountyZat,25_000);
  assert.equal(checked.vault.seedZat,3_000);
  assert.equal(checked.ledger.operatorZat,2_000);
  await g.action(b,'invoice');
  await assert.rejects(g.action(b,'check'),/already been credited/);
  await g.action(a,'question',{question:'Is it living?'});
  await g.action(a,'question',{question:'Is it living?'});
  assert.equal(g.snapshot(a).player.questionsLeft,4);
  assert.deepEqual(g.snapshot(a).player.clues,[{question:'Is it living?',answer:'NO',provider:'overpay'}]);
  assert.deepEqual(g.snapshot(b).player.clues,[]);
  assert.equal(g.snapshot(a).ledger.billedUsdMicros,20_000);
  assert.equal(g.snapshot(a).ledger.projectedMarginUsdMicros,380_000);
  const won=await g.action(a,'guess',{guess:'compass',address:joiner.address});
  assert.equal(won.vault.status,'payout_pending');
  assert.equal(commitmentFor(won.lastReveal.secret,won.lastReveal.salt),first.vault.commitment);
  assert.equal(won.lastReveal.anchorTxid,'a'.repeat(64));
  await g.tick();
  assert.equal(h.payouts(),1);
  assert.equal(g.snapshot(a).lastReveal.payoutStatus,'pending');
  h.confirm();
  await g.tick();
  const next=g.snapshot(a);
  assert.equal(h.payouts(),1);
  assert.equal(next.vault.id,2);
  assert.equal(next.vault.bountyZat,3000);
  assert.equal(next.player.questionsLeft,0);
  assert.equal(next.lastReveal.payoutStatus,'confirmed');
  assert.equal(next.lastReveal.payoutTxid,'c'.repeat(64));
});
test('lost payout acknowledgement never dispatches again, even after restarting', async t=>{
  const h=harness(t);
  const a=createGame(h.opts), sid=a.session();
  await a.tick();
  await a.action(sid,'invoice');
  await a.action(sid,'check');
  await a.action(sid,'guess',{guess:'compass',address:joiner.address});
  h.loseReply();
  await a.tick();
  a.close();
  assert.equal(h.payouts(),1);
  const b=createGame(h.opts); t.after(()=>b.close());
  await b.tick();
  assert.equal(h.payouts(),1);
  assert.equal(b.snapshot(sid).vault.status,'payout_pending');
  h.confirm();
  await b.tick();
  assert.equal(h.payouts(),1);
  assert.equal(b.snapshot(sid).lastReveal.payoutStatus,'confirmed');
});
test('incorrect guess consumes attempt; next confirmed pack keeps private clues',async t=>{
  const h=harness(t);
  const g=createGame(h.opts); t.after(()=>g.close());
  const sid=g.session();
  await g.tick();
  await g.action(sid,'invoice');
  await g.action(sid,'check');
  await g.action(sid,'question',{question:'Is it a tool?'});
  const miss=await g.action(sid,'guess',{guess:'lamp',address:joiner.address});
  assert.equal(miss.player.guessesLeft,0);
  assert.equal(miss.player.lastGuessCorrect,false);
  assert.equal(miss.vault.status,'open');
  assert.equal(miss.lastReveal,null);
  h.setNote('receipt:2');
  await g.action(sid,'invoice');
  const more=await g.action(sid,'check');
  assert.equal(more.player.questionsLeft,9);
  assert.equal(more.player.guessesLeft,1);
  assert.equal(more.player.clues.length,1);
  assert.equal(more.ledger.receivedZat,20_000);
});
test('HTTP fails closed without live configuration and rejects off-origin writes', async t=>{
  const g=createGame({dbPath:':memory:'});
  const server=createAppServer({game:g});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(()=>{g.close();resolve();})));
  const base='http://127.0.0.1:'+server.address().port;
  const req=await fetch(base+'/api/state');
  const state=await req.json();
  assert.equal(state.vault,null);
  assert.deepEqual(state.available,{inference:false,wallet:false,payout:false,anchor:false});
  const c=req.headers.get('set-cookie');
  assert.match(c,/HttpOnly; SameSite=Strict/);
  const headers={'Content-Type':'application/json',Cookie:c.split(';')[0]};
  const opts={method:'POST',body:'{}'};
  const off=await fetch(base+'/api/invoice',{...opts,headers:{...headers,Origin:'https://example.org'}});
  assert.equal(off.status,403);
  const closed=await fetch(base+'/api/invoice',{...opts,headers});
  assert.equal(closed.status,409);
});
test('pack issuance reserves room under the Testnet payout cap',async t=>{
  const h=harness(t,{maxPayoutZat:25_000});
  const g=createGame(h.opts); t.after(()=>g.close());
  await g.tick();
  const a=g.session(), b=g.session();
  await g.action(a,'invoice');
  await assert.rejects(g.action(b,'invoice'),/payout limit/);
  await g.action(a,'check');
  assert.equal(g.snapshot(a).vault.bountyZat,25_000);
  await assert.rejects(g.action(b,'invoice'),/payout limit/);
});
test('vault waits for memo confirmation; preimage is absent from SQLite and WAL until reveal',async t=>{
  const h=harness(t);
  const g=createGame(h.opts); t.after(()=>g.close());
  const sid=g.session();
  h.anchorPending();
  await g.tick();
  const pending=g.snapshot(sid);
  assert.equal(pending.vault.status,'anchoring');
  assert.equal(pending.vault.anchorStatus,'confirming');
  await assert.rejects(g.action(sid,'invoice'),/not accepting/);
  const db = new DatabaseSync(h.opts.dbPath);
  t.after(()=>db.close());
  const read = () => db.prepare('select json from state where id = 1').get().json;
  const before = JSON.parse(read());
  assert.equal(Object.hasOwn(before.vault,'salt'),false);
  assert.equal(Object.hasOwn(before.vault,'secret'),false);
  assert(!read().includes('brass compass'));
  assert(!readFileSync(h.opts.dbPath+'-wal').includes('brass compass'));
  assert.equal(h.anchorCalls(),1);
  h.confirmAnchor();
  await g.tick();
  assert.equal(g.snapshot(sid).vault.status,'open');
  assert.equal(h.anchorCalls(),1);
  await g.action(sid,'invoice');
  await g.action(sid,'check');
  await assert.rejects(g.action(sid,'guess',{guess:'this answer is too long',address:joiner.address}),/20 cells/);
  assert.equal(g.snapshot(sid).player.guessesLeft,1);
  await g.action(sid,'guess',{guess:'compass',address:joiner.address});
  assert.equal(JSON.parse(read()).lastReveal.secret,'brass compass');
});
test('restart loses the unrevealed secret and pauses instead of silently replacing a funded vault',async t=>{
  const h=harness(t);
  const g=createGame(h.opts), sid=g.session();
  await g.tick();
  await g.action(sid,'invoice');
  await g.action(sid,'check');
  const previous=g.snapshot(sid);
  g.close();
  const next=createGame(h.opts); t.after(()=>next.close());
  await next.tick();
  const current=next.snapshot(sid);
  assert.equal(current.vault.id,previous.vault.id);
  assert.equal(current.vault.commitment,previous.vault.commitment);
  assert.equal(current.vault.bountyZat,previous.vault.bountyZat);
  assert.equal(current.ledger.receivedZat,10_000);
  assert.equal(current.vault.status,'recovery_required');
  assert.equal(current.lastReveal,null);
  assert.equal(h.anchorCalls(),1);
  await assert.rejects(next.action(sid,'question',{question:'is it a tool'}),/not accepting/);
});
test('a lost anchor acknowledgment is reconciled without a second send',async t=>{
  const h=harness(t);
  h.loseAnchorReply();
  h.anchorPending();
  const g=createGame(h.opts); t.after(()=>g.close());
  const sid=g.session();
  await g.tick();
  assert.equal(g.snapshot(sid).vault.status,'anchoring');
  assert.equal(h.anchorCalls(),1);
  h.confirmAnchor();
  await g.tick();
  assert.equal(h.anchorCalls(),1);
  assert.equal(g.snapshot(sid).vault.status,'open');
});

test('operator carries one confirmed receipt to one newly anchored vault and only the old owner',async t=>{
  const h=harness(t);
  const txid='c'.repeat(64);
  const core=h.opts.wallet.verifyPayment;
  h.opts.wallet.verifyPayment=async(input)=>({...await core(input),txid:input.txid,confirmations:2});
  const old=createGame(h.opts), sid=old.session(), stranger=old.session();
  await old.tick();
  const invoiceId=(await old.action(sid,'invoice')).invoice.id;
  const oldAnchor=old.snapshot(sid).vault.anchorTxid;
  old.close();
  const g=createGame(h.opts);t.after(()=>g.close());
  h.hidden();
  await assert.rejects(g.prepareCarryover({invoiceId,txid,expectedAnchorTxid:oldAnchor}),/unverified/);
  h.shown();
  await assert.rejects(g.prepareCarryover({invoiceId,txid,expectedAnchorTxid:'d'.repeat(64)}),/identified/);
  assert.deepEqual(await g.prepareCarryover({invoiceId,txid,expectedAnchorTxid:oldAnchor}),{sourceVaultId:1,targetVaultId:2});
  await assert.rejects(g.prepareCarryover({invoiceId,txid,expectedAnchorTxid:oldAnchor}),/uncredited/);
  h.anchorPending();
  await g.tick();
  assert.equal(g.snapshot(sid).vault.status,'anchoring');
  assert.equal(g.snapshot(sid).ledger.receivedZat,0);
  h.confirmAnchor();
  await g.tick();
  await g.tick();
  const s=g.snapshot(sid);
  assert.equal(s.vault.id,2);
  assert.equal(s.vault.status,'open');
  assert.equal(s.player.questionsLeft,5);
  assert.equal(s.player.guessesLeft,1);
  assert.equal(s.invoice.id,invoiceId);
  assert.equal(s.invoice.status,'confirmed');
  assert.equal(s.vault.bountyZat,25_000);
  assert.equal(s.vault.seedZat,3_000);
  assert.equal(s.ledger.operatorZat,2_000);
  assert.equal(s.ledger.receivedZat,10_000);
  assert.equal(g.snapshot(stranger).player.questionsLeft,0);
  assert.equal(g.snapshot(stranger).invoice,null);
  assert.equal((await g.action(sid,'check',{txid})).ledger.receivedZat,10_000);
});

test('shows broad category before play; private clues show actual provider; projection excludes direct API', async t=>{
  const h=harness(t), g=createGame(h.opts);
  t.after(()=>g.close());
  const a=g.session(), b=g.session();
  h.opts.overpay.generateSecret=async()=>({secret:'brass compass',category:'OBJECT',provider:'overpay'});
  h.opts.overpay.answerQuestion=async ({beforeFallback})=>{
    beforeFallback();
    return {answer:'YES',provider:'openai'};
  };
  h.opts.overpay.judgeGuess=async ({beforeFallback})=>{
    beforeFallback();
    return {correct:true,provider:'openai'};
  };
  await g.tick();
  const first=g.snapshot(a);
  assert.equal(first.vault.category,'OBJECT');
  assert.equal(first.vault.generationProvider,'overpay');
  assert(!JSON.stringify(first).includes('brass compass'));
  await g.action(a,'invoice');
  await g.action(a,'check');
  const asked=await g.action(a,'question',{question:'Can it fit in a hand?'});
  assert.equal(asked.player.questionsLeft,4);
  assert.deepEqual(asked.player.clues,[{question:'Can it fit in a hand?',answer:'YES',provider:'openai'}]);
  assert.deepEqual(g.snapshot(b).player.clues,[]);
  assert.equal(asked.ledger.billedUsdMicros,0);
  assert.equal(asked.ledger.projectedMarginUsdMicros,null);
  const won=await g.action(a,'guess',{guess:'brass compass',address:joiner.address});
  assert.equal(won.player.lastGuessProvider,'openai');
  assert.equal(commitmentFor(won.lastReveal.secret,won.lastReveal.salt),first.vault.commitment);
  assert.equal(won.vault.status,'payout_pending');
  assert.equal(h.payouts(),0);
  await g.tick();
  assert.equal(h.payouts(),1);
});

test('restarting after ambiguous backup generation never sends a second paid request', async t=>{
  const h=harness(t);
  let attempts=0;
  h.opts.overpay.generateSecret=async ({beforeFallback})=>{
    beforeFallback();
    attempts++;
    throw new Error('lost provider reply');
  };
  const first=createGame(h.opts);
  await assert.rejects(first.tick(),/keeper did not return/);
  first.close();
  const next=createGame(h.opts);
  t.after(()=>next.close());
  await assert.rejects(next.tick(),/already sent/);
  assert.equal(attempts,1);
  assert.equal(h.anchorCalls(),0);
});
