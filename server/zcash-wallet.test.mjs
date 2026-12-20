import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestnetWallet, formatZat, paymentURI } from './zcash-wallet.mjs';

const address = 'utest12r53eljnr7kev8ychw3ahzjgm6fwxm7fd8vfay7hn9uylj05x0pxxhze800h9dcgyr8hkc7kz3s2crnrhjcy2p90yfce2vl8mq667zw0';
const txid = 'b'.repeat(64), blockhash = 'c'.repeat(64);
const opid = 'opid-9c2f0d61-1c2b-4f3e-9a3e-2d4b8c7a5e10';
const amountZat = 500001;
const rpc = { getblockchaininfo: { chain:'test',blocks:80,initialblockdownload:false }, getnewaddress:address, validateaddress:{isvalid:true,receiver_types:['orchard']} };

function harness(answers = {}, options = {}) {
  const transcript = [];
  const client = createTestnetWallet({
    url: 'http://127.0.0.1:18232/wallet/test-operator', username:'fixture',password:'fixture',
    ...options, fetchImpl:async (_url, opt) => {
      const { id, method, params } = JSON.parse(opt.body);
      assert.equal(opt.redirect, 'error');
      assert.match(opt.headers.authorization, /^Basic /);
      transcript.push([method,params]);
      const row = answers[method] ?? rpc[method];
      assert.notEqual(row, undefined, method);
      return { ok: true, json:async () => ({ id, error:row.error ?? null, result:row.result ?? row }) };
    },
  });
  return { client, transcript };
}
async function invoiceFixture() {
  return harness().client.issueInvoice({ amountZat, invoiceId:'invoice-fixture-1' });
}
function received(invoice, overrides = {}) {
  return { address, amount:0.00500001, amountZat, category:'receive',pool:'ironwood',vout:3,
    memo:Buffer.concat([Buffer.from(invoice.memo),Buffer.alloc(512-Buffer.byteLength(invoice.memo))]).toString('hex'), ...overrides };
}
function mined(details, overrides = {}) {
  return { txid,blockhash,blockheight:81,confirmations:2,walletconflicts:[],details,...overrides };
}
test('valid ZIP-321 exact decimal and memo roundtrip',async () => {
  const invoice=await invoiceFixture();
  const uri=new URL(invoice.uri);
  assert.equal(uri.protocol,'zcash:'); assert.equal(uri.pathname,address);
  assert.equal(uri.searchParams.get('amount'),'0.00500001');
  assert.equal(Buffer.from(uri.searchParams.get('memo'),'base64url').toString(),invoice.memo);
  assert.equal(formatZat(1),'0.00000001'); assert.equal(paymentURI(address,1,'a').endsWith('memo=YQ'),true);
  assert.throws(() => paymentURI(address.replace('utest1','u1'),1,'a'));
  assert.throws(() => formatZat(0)); assert.throws(() => formatZat(1.5));
});
test('mainnet, regtest and scanning wallets fail before issuance',async () => {
  for (const chain of ['main','regtest','unknown']) {
    const {client,transcript}=harness({getblockchaininfo:{...rpc.getblockchaininfo,chain}});
    await assert.rejects(client.issueInvoice({amountZat,invoiceId:'fixture-123'}),/non-Testnet/);
    assert.deepEqual(transcript,[['getblockchaininfo',[]]]);
  }
  await assert.rejects(harness({getblockchaininfo:{...rpc.getblockchaininfo,initialblockdownload:true}}).client.issueInvoice({amountZat,invoiceId:'fixture-123'}),/scanning/);
});
test('valid exact confirmed recipient output and auto-discovery',async () => {
  const invoice=await invoiceFixture(); const out=received(invoice);
  const {client,transcript}=harness({gettransaction:mined([out]),z_listtransactions:[{...out,txid,status:'mined'}]});
  const receipt=await client.verifyPayment({invoice});
  assert.deepEqual(receipt,{state:'confirmed',txid,pool:'ironwood',vout:3,noteId:txid+':ironwood:3',amountZat,confirmations:2});
  assert.deepEqual(transcript.slice(1),[['z_listtransactions',[100,0,true]],['gettransaction',[txid,true]]]);
});
test('not found and underconfirmed do not credit',async () => {
  const invoice=await invoiceFixture();
  assert.deepEqual(await harness({gettransaction:{error:{code:-5}}}).client.verifyPayment({invoice,txid}),{state:'not_found',txid});
  assert.deepEqual(await harness({gettransaction:mined([received(invoice)],{confirmations:1})}).client.verifyPayment({invoice,txid}),{state:'pending',txid,confirmations:1});
});
test('wrong amount, memo, address, pool, direction, reorg and foreign time do not credit',async () => {
  const invoice=await invoiceFixture();
  for (const override of [{amount:0.005},{memo:'0000'},{memoStr:'no'},{address:'wrong'},{pool:'transparent'},{category:'send'}]) {
    assert.equal((await harness({gettransaction:mined([received(invoice,override)])}).client.verifyPayment({invoice,txid})).state,'mismatch');
  }
  for (const override of [{walletconflicts:['x']},{blockheight:80},{confirmations:-1}]) {
    assert.equal((await harness({gettransaction:mined([received(invoice)],override)}).client.verifyPayment({invoice,txid})).state,'mismatch');
  }
});
test('payout requires explicit flag, cutoff, valid shielded network and full privacy',async () => {
  const payout={address,amountZat,payoutId:'payout-fixture-1'};
  await assert.rejects(harness().client.startPayout(payout),/disabled/);
  const {client,transcript}=harness({z_sendmany:opid},{payoutEnabled:true,maxPayoutZat:600000});
  await assert.rejects(client.startPayout({...payout,amountZat:600001}),/Invalid testnet amount/);
  await assert.rejects(client.startPayout({...payout,address:address.replace('utest1','u1')}),/Testnet Unified/);
  assert.deepEqual(await client.startPayout(payout),{opid});
  assert.equal(transcript.at(-1)[1].at(-1),'FullPrivacy');
  assert.equal(transcript.at(-1)[1][0],'ANY_ORCHARD');
});
test('payout op success is not confirmation; missing transient op creates unknown',async () => {
  const payout={address,amountZat,payoutId:'payout-fixture-1',opid};
  const op={id:opid,status:'success',result:{txid}};
  const out={...received({memo:'20zec:bounty:'+payout.payoutId}),category:'send',amount:-0.00500001};
  assert.deepEqual(await harness({z_getoperationstatus:[]}).client.payoutStatus(payout),{state:'unknown'});
  assert.deepEqual(await harness({z_getoperationstatus:[op],gettransaction:mined([out],{confirmations:0})}).client.payoutStatus(payout),{state:'broadcast',txid,confirmations:0});
  assert.deepEqual(await harness({z_getoperationstatus:[op],gettransaction:mined([out])}).client.payoutStatus(payout),{state:'confirmed',txid,confirmations:2});
});


const vaultAnchor = { vaultId:'1', commitment:'a'.repeat(64), anchorId:'vault-anchor-fixture-1' };
const anchorOpts = { anchorEnabled:true, anchorAddress:address, anchorAmountZat:0, maxAnchorZat:0 };
const anchorMemo = Buffer.from(['20zec','anchor','v1',vaultAnchor.vaultId,vaultAnchor.commitment,vaultAnchor.anchorId].join(':')).toString('hex');
const anchorOut = { address,memo:anchorMemo,pool:'ironwood',amount:0,amountZat:0,vout:2,outindex:2 };
const anchorSent = { ...anchorOut,category:'send',txid,status:'mined' };
const anchorReceived = { ...anchorOut,category:'receive',txid,status:'mined' };
const anchorOp = { id:opid,status:'success',result:{txid} };
const anchorRPC = { getaddressinfo:{ismine:true}, z_sendmany:opid, z_getoperationstatus:[anchorOp] };

test('anchor has independent explicit Testnet flag, cap and recipient ownership', async () => {
  await assert.rejects(harness({}, {payoutEnabled:true,maxPayoutZat:600000}).client.startAnchor(vaultAnchor),/disabled/);
  assert.throws(()=>harness({}, {...anchorOpts,anchorAmountZat:1}),/cap/);
  assert.throws(()=>harness({}, {...anchorOpts,maxAnchorZat:undefined}),/cap/);
  const { client,transcript }=harness({getaddressinfo:{ismine:false}}, anchorOpts);
  await assert.rejects(client.startAnchor(vaultAnchor),/must belong/);
  assert.equal(transcript.some(([method])=>method==='z_sendmany'),false);
  const { client:main,transcript:mainCalls }=harness({getblockchaininfo:{chain:'main'}}, anchorOpts);
  await assert.rejects(main.startAnchor(vaultAnchor),/non-Testnet/);
  assert.deepEqual(mainCalls,[['getblockchaininfo',[]]]);
});

test('start anchor sends exactly one FullPrivacy self memo and no secret or salt', async () => {
  const {client,transcript}=harness(anchorRPC,anchorOpts);
  const res=await client.startAnchor({...vaultAnchor,secret:'not in memo',salt:'not in memo'});
  assert.deepEqual(res,{state:'pending',reason:'wallet_queued',opid,address,amountZat:0});
  assert.deepEqual(transcript.at(-1),['z_sendmany',['ANY_ORCHARD',[{address,amount:0,memo:anchorMemo}],2,null,'FullPrivacy']]);
});

test('ambiguous dispatch returns unknown once; validation reject returns failure',async () => {
  const tentative=harness({...anchorRPC,z_sendmany:{error:{code:-4}}},anchorOpts);
  assert.deepEqual(await tentative.client.startAnchor(vaultAnchor),{state:'unknown',reason:'dispatch_outcome_unknown'});
  assert.equal(tentative.transcript.filter(([method])=>method==='z_sendmany').length,1);
  const rejected=harness({...anchorRPC,z_sendmany:{error:{code:-8}}},anchorOpts);
  assert.deepEqual(await rejected.client.startAnchor(vaultAnchor),{state:'failed',reason:'rpc_rejected',code:-8});
});

test('anchor stays unconfirmed until exact send/receive memo pair reaches threshold',async () => {
  const walletTx=mined([anchorSent,anchorReceived]);
  const anchored=harness({...anchorRPC,gettransaction:walletTx},anchorOpts);
  const confirmed=await anchored.client.anchorStatus({...vaultAnchor,opid});
  assert.deepEqual(confirmed,{state:'confirmed',reason:'wallet_verified_shielded_memo',txid,confirmations:2,blockHeight:81,blockHash:blockhash,pool:'ironwood',vout:2,walletVerified:true,publicMemoProof:false});
  const lower=harness({...anchorRPC,gettransaction:{...walletTx,confirmations:1}},anchorOpts);
  assert.deepEqual(await lower.client.anchorStatus({...vaultAnchor,opid}),{state:'broadcast',reason:'awaiting_confirmations',txid,confirmations:1});
  assert.equal(anchored.transcript.some(([method])=>method==='z_sendmany'),false);
});

test('anchor recovery works with lost opid or without recorded opid; duplicates hold',async () => {
  const fixture={z_getoperationstatus:[],z_listtransactions:[anchorSent,anchorReceived],gettransaction:mined([anchorSent,anchorReceived])};
  for (const arg of [{...vaultAnchor,opid},vaultAnchor]) {
    const {client,transcript}=harness(fixture,anchorOpts);
    assert.equal((await client.anchorStatus(arg)).state,'confirmed');
    assert.equal(transcript.some(([method])=>method==='z_sendmany'),false);
  }
  const dupe=harness({...fixture,z_listtransactions:[anchorSent,{...anchorSent,txid:'d'.repeat(64)}]},anchorOpts);
  assert.deepEqual(await dupe.client.anchorStatus(vaultAnchor),{state:'unknown',reason:'multiple_matching_transactions'});
});

test('inbound-only memo, conflicting output and visible txid alone cannot prove anchor',async () => {
  for (const details of [[anchorReceived],[anchorSent,{...anchorReceived,vout:3}],[anchorSent,{...anchorReceived,memo:'00'}]]) {
    const {client}=harness({gettransaction:mined(details)},anchorOpts);
    assert.deepEqual(await client.anchorStatus({...vaultAnchor,txid}),{state:'unknown',reason:'memo_or_self_payment_not_verified',txid});
  }
  const {client}=harness({gettransaction:{error:{code:-5}}},anchorOpts);
  assert.deepEqual(await client.anchorStatus({...vaultAnchor,txid}),{state:'unknown',reason:'wallet_transaction_not_visible',txid});
});

test('input rejects arbitrary memo fields and a reorg does not confirm anchor',async () => {
  const {client}=harness({gettransaction:mined([anchorSent,anchorReceived],{confirmations:-1})},anchorOpts);
  await assert.rejects(client.anchorStatus({...vaultAnchor,vaultId:'1:arbitrary payload',txid}),/metadata/);
  await assert.rejects(client.anchorStatus({...vaultAnchor,commitment:'not-a-hash',txid}),/metadata/);
  assert.deepEqual(await client.anchorStatus({...vaultAnchor,txid}),{state:'unknown',reason:'expired_or_conflicted',txid});
});

test('marks dispatch only after the wallet preflight and directly before sending', async () => {
  let marked=0;
  const rejected=harness({...anchorRPC,getaddressinfo:{ismine:false}},anchorOpts);
  await assert.rejects(rejected.client.startAnchor(vaultAnchor,()=>{marked++;}),/must belong/);
  assert.equal(marked,0);
  const good=harness(anchorRPC,anchorOpts);
  const result=await good.client.startAnchor(vaultAnchor,()=>{
    assert.equal(good.transcript.at(-1)[0],'getaddressinfo');
    marked++;
  });
  assert.equal(result.state,'pending');
  assert.equal(marked,1);
  assert.equal(good.transcript.at(-1)[0],'z_sendmany');
});
