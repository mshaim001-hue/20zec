import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createDevtoolReader} from './zcash-devtool-read.mjs';

const address='utest1'+'a'.repeat(90);
const stored=Buffer.from('12'.repeat(31)+'34','hex');
const txid='34'+'12'.repeat(31);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'devtool-wallet-fixture-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(join(dir,'data.sqlite'));
  t.after(()=>db.close());
  db.exec(
    'CREATE TABLE accounts(birthday_height); INSERT INTO accounts VALUES(90);'+
    'CREATE TABLE addresses(address);'+
    'CREATE TABLE scan_queue(block_range_start, block_range_end, priority); INSERT INTO scan_queue VALUES(90,103,10);'+
    'CREATE TABLE blocks(height, hash); INSERT INTO blocks VALUES(100,zeroblob(32)),(102,zeroblob(32));'+
    'CREATE TABLE transactions(id_tx, mined_height, block); INSERT INTO transactions VALUES(1,100,100);'+
    'CREATE TABLE fixture_outputs(transaction_id,txid,output_pool,output_index,from_account_uuid,to_account_uuid,to_address,value,memo,is_change);'+
    'CREATE VIEW v_tx_outputs AS SELECT * FROM fixture_outputs;');
  db.prepare('INSERT INTO addresses VALUES(?)').run(address);
  db.prepare('INSERT INTO fixture_outputs VALUES(1,?,4,7,?,?,?,1000,?,0)').run(stored,
    Buffer.alloc(16,1),Buffer.alloc(16,1),address,Buffer.from('20zec:anchor:v1:abc\0\0'));
  db.prepare('INSERT INTO fixture_outputs VALUES(1,?,3,8,NULL,?,?,2000,?,0)').run(stored,
    Buffer.alloc(16,1),address,Buffer.from('other customer data'));
  let info={chain_name:'test',chain_tip_height:102};
  let inspect='Zcash address\n - Network: testnet\n - Kind: Unified Address\n - Receivers:\n   - Orchard ('+address+')\n';
  const run=async(file,args)=>{
    assert.equal(file,'/fixture/zcash-devtool');
    if (args[0]==='inspect') return {stderr:inspect};
    assert.deepEqual(args,['wallet','--wallet-dir',dir,'get-info']);
    return {stdout:JSON.stringify(info)};
  };
  return {db,reader:createDevtoolReader({cli:'/fixture/zcash-devtool',walletDir:dir,run}),
    info:newInfo=>{info=newInfo;}, inspect:newText=>{inspect=newText;}};
}

test('pinned schema yields exact wallet-observed Orchard/Ironwood outputs, not unrelated notes',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.reader.status(),{network:'testnet',scannedHeight:102,tipHeight:102,synced:true});
  const rows=await f.reader.transfers({txid});
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(r=>r.direction),['send','receive']);
  for (const r of rows) {
    assert.equal(r.txid,txid); assert.equal(r.pool,'ironwood'); assert.equal(r.outputIndex,7);
    assert.equal(r.memo,'20zec:anchor:v1:abc'); assert.equal(r.amountZat,1000); assert.equal(r.confirmations,3);
  }
  assert.deepEqual(await f.reader.transfers({txid:'e'.repeat(64)}),[]);
  assert.equal(f.reader.shieldedOnly,false);
});

test('does not confirm mined height without a scanned block; gaps and non-Testnet fail closed',async t=>{
  const f=fixture(t);
  f.db.exec('UPDATE transactions SET block=NULL');
  assert.equal((await f.reader.transfers({txid}))[0].status,'pending');
  f.db.exec('UPDATE scan_queue SET block_range_start=95');
  assert.equal((await f.reader.status()).synced,false);
  await assert.rejects(f.reader.transfers({txid}),/not fully scanned/);
  f.info({chain_name:'main',chain_tip_height:102});
  await assert.rejects(f.reader.status(),/non-Testnet/);
});

test('requires a single Orchard receiver according to local decoder',async t=>{
  const f=fixture(t);
  assert.equal((await f.reader.validateAddress(address)).owned,true);
  f.inspect('Zcash address\n - Network: testnet\n - Kind: Unified Address\n - Receivers:\n   - Orchard ('+address+')\n   - Transparent P2PKH (dummy)\n');
  await assert.rejects(f.reader.validateAddress(address),/not an Orchard-only/);
});

test('accepts a marked-as-change self anchor but excludes true change and marked pack/payout rows',async t=>{
  const f=fixture(t);
  const memo='20zec:anchor:v1:1:'+'b'.repeat(64)+':anchor-id';
  f.db.prepare('UPDATE fixture_outputs SET is_change=1,memo=? WHERE output_index=7').run(Buffer.from(memo));
  const put=f.db.prepare('INSERT INTO fixture_outputs VALUES (1,?,4,?,?,?,?,1000,?,1)');
  put.run(stored,9,Buffer.alloc(16,1),Buffer.alloc(16,1),null,Buffer.from(memo));
  put.run(stored,10,Buffer.alloc(16,1),Buffer.alloc(16,2),address,Buffer.from(memo));
  put.run(stored,11,Buffer.alloc(16,1),Buffer.alloc(16,1),address,Buffer.from('20zec:pack:a:'+'1'.repeat(32)));
  put.run(stored,12,Buffer.alloc(16,1),Buffer.alloc(16,1),address,Buffer.from('20zec:bounty:aa'));
  put.run(stored,13,Buffer.alloc(16,1),Buffer.alloc(16,1),address,Buffer.from('20zec:anchor:v1:1:wrong:id'));
  put.run(stored,14,Buffer.alloc(16,1),Buffer.alloc(16,1),address,Buffer.from([0xf6]));
  const rows=await f.reader.transfers({txid});
  assert.deepEqual(rows.map(r=>[r.direction,r.outputIndex,r.memo]),[['send',7,memo],['receive',7,memo]]);
  for (const r of rows) assert.equal(r.confirmations,3);
});
