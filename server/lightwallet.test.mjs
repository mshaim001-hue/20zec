import assert from 'node:assert/strict';
import test from 'node:test';
import {createLightwallet} from './lightwallet.mjs';

const address = 'utest1' + 'a'.repeat(90);
const txid = 'd'.repeat(64);
const base = {direction:'receive',txid,address,amountZat:1000,outputIndex:5,pool:'orchard',
  blockHeight:100,blockHash:'a'.repeat(64),confirmations:3,conflicted:false,status:'mined'};
function fixture(overrides={}) {
  let records = [], chain = {network:'testnet',synced:true,scannedHeight:102,tipHeight:102};
  let sends=0, intents=0;
  const driver={
    async status() {return chain;},
    async validateAddress(a) {return {address:a,network:'testnet',receivers:['orchard'],owned:a===address};},
    async newOrchardAddress() {return address;},
    async transfers() {return records;},
    shieldedOnly:true,
    async sendShielded() { sends++; assert(sends<=intents || overrides.payoutEnabled); return txid; },
  };
  const wallet=createLightwallet({driver,anchorEnabled:true,anchorAddress:address,...overrides});
  return {wallet,driver,records:r=>{records=r;},chain:c=>{chain={...chain,...c};},sent:()=>sends,intent:()=>{intents++;}};
}

test('issues exact ZIP-321 Testnet invoice and verifies only wallet-decrypted matching note',async()=>{
  const f=fixture(), invoice=await f.wallet.issueInvoice({invoiceId:'invoice-a',amountZat:1000});
  assert.match(invoice.uri,/^zcash:utest.*amount=0\.00001000&memo=/);
  f.chain({scannedHeight:105,tipHeight:105});
  const row={...base,blockHeight:103,memo:invoice.memo};
  f.records([row]);
  assert.deepEqual(await f.wallet.verifyPayment({invoice,txid}),
    {state:'confirmed',txid,pool:'orchard',vout:5,noteId:txid+':orchard:5',amountZat:1000,confirmations:3});
  for(const change of [{memo:'wrong'}, {address:address+'a'}, {amountZat:999}, {pool:'transparent'},
    {conflicted:true}, {direction:'send'}, {blockHeight:102,confirmations:4}, {confirmations:8}, {blockHash:null}]) {
    f.records([{...row,...change}]);
    assert.equal((await f.wallet.verifyPayment({invoice,txid})).state,'mismatch');
  }
  f.records([row,{...row,outputIndex:6}]);
  assert.equal((await f.wallet.verifyPayment({invoice,txid})).state,'mismatch');
  f.records([{...row,blockHeight:105,confirmations:1}]);
  assert.equal((await f.wallet.verifyPayment({invoice,txid})).state,'pending');
});

test('requires an owned Orchard-only address, Testnet, and fully scanned chain before dispatch',async()=>{
  const f=fixture(), input={vaultId:'1',commitment:'b'.repeat(64),anchorId:'anchor-a'};
  f.chain({network:'mainnet'});
  await assert.rejects(f.wallet.startAnchor(input,f.intent),/non-Testnet/);
  f.chain({network:'testnet',tipHeight:103});
  await assert.rejects(f.wallet.startAnchor(input,f.intent),/not fully scanned/);
  f.chain({tipHeight:102});
  f.driver.shieldedOnly=false;
  await assert.rejects(f.wallet.startAnchor(input,f.intent),/shielded-only/);
  assert.equal(f.sent(),0);
});

test('anchor preserves intent ordering and needs the exact self-received output to open',async()=>{
  const f=fixture(), input={vaultId:'1',commitment:'b'.repeat(64),anchorId:'anchor-a'};
  assert.deepEqual(await f.wallet.startAnchor(input,f.intent),{opid:txid});
  assert.equal(f.sent(),1);
  const memo=['20zec','anchor','v1',input.vaultId,input.commitment,input.anchorId].join(':');
  f.records([{...base,memo,direction:'send'}]);
  assert.equal((await f.wallet.anchorStatus({...input,opid:txid})).state,'broadcast');
  f.records([{...base,memo,direction:'send'},{...base,memo,outputIndex:10}]);
  assert.equal((await f.wallet.anchorStatus({...input,opid:txid})).state,'broadcast');
  f.records([{...base,memo,direction:'send'},{...base,memo}]);
  assert.deepEqual(await f.wallet.anchorStatus(input),{state:'confirmed',txid,confirmations:3,walletVerified:true});
});

test('payout disabled by default and recovery proves outgoing delivery, not a public txid',async()=>{
  const input={address,amountZat:1000,payoutId:'payout-a'};
  await assert.rejects(fixture().wallet.startPayout(input),/disabled/);
  const f=fixture({payoutEnabled:true});
  const row={...base,memo:'20zec:bounty:payout-a'};
  f.records([row]);
  assert.equal((await f.wallet.payoutStatus({...input,opid:txid})).state,'unknown');
  f.records([{...row,direction:'send'}]);
  assert.deepEqual(await f.wallet.payoutStatus(input),{state:'confirmed',txid,confirmations:3});
});
