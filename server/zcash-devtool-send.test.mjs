import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createDevtoolSender } from './zcash-devtool-send.mjs';

const address='utest1'+'a'.repeat(90), txid='c'.repeat(64);
const request={address,amountZat:1000,memo:'20zec:anchor:v1:1:'+'b'.repeat(64)+':anchor-id'};
function fixture(t, options={}) {
  const root=mkdtempSync(join(tmpdir(),'devtool-send-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const walletDir=join(root,'wallet'), identity=join(root,'test-identity'), journalDir=join(root,'journal');
  mkdirSync(walletDir);
  writeFileSync(identity,'non-secret fixture',{mode:0o600});
  const db=new DatabaseSync(join(walletDir,'data.sqlite'));
  db.exec('CREATE TABLE accounts(birthday_height); INSERT INTO accounts VALUES(90);'+
    'CREATE TABLE addresses(address); CREATE TABLE scan_queue(block_range_start,block_range_end,priority);'+
    'INSERT INTO scan_queue VALUES(90,101,10); CREATE TABLE blocks(height); INSERT INTO blocks VALUES(100);');
  db.prepare('INSERT INTO addresses VALUES(?)').run(address);
  db.close();
  const calls=[];
  let tip=options.needsSync?101:100;
  const run=async(_exe,args)=>{
    if (args[0]==='inspect') return {stderr:'Zcash address\n - Network: testnet\n - Kind: Unified Address\n - Receivers:\n   - Orchard ('+address+')\n'};
    const sub=args[3];
    calls.push(sub);
    if (sub==='get-info') return {stdout:JSON.stringify({chain_name:options.chain??'test',chain_tip_height:tip})};
    if (sub==='create') {
      assert.equal(args[args.indexOf('--from-pool')+1],'orchard');
      assert(!args.includes('--spend-transparent'));
      assert.equal(args[args.indexOf('--memo')+1],request.memo);
    }
    if (sub==='inspect') return {stdout:(options.unsafe?'1 transparent inputs\n':'')+
      '2 Ironwood actions:\n  - Output: 1000 zatoshis to '+address+'\nTxID: '+txid+'\n'};
    if (sub==='sync') {
      assert(args.includes('--enhance'));
      tip=100;
    }
    if (sub==='propose') {
      assert.equal(args[args.indexOf('--from-pool')+1],'ironwood');
      assert(!args.includes('--spend-transparent'));
      return {stdout:[
        'Proposal:', '  Steps ('+(options.multi?2:1)+'):', '      Shielding: false',
        '      Payments (1):', '        [0] -> '+address, '            Amount:   0.00001000 TAZ',
        '            Pool: Ironwood', '      Shielded inputs (1) at anchor height 99:',
        '        - Ironwood '+txid+':0    0.01000000 TAZ',
        '      Fee:   0.00010000 TAZ',
      ].join('\n')};
    }
    if (sub==='send') {
      assert(existsSync(journalDir));
      if(options.lost) throw Error('connection lost');
      if (options.mode==='ironwood-wallet-send') {
        assert.equal(args[args.indexOf('--memo')+1],request.memo);
        assert.equal(args[args.indexOf('--from-pool')+1],'ironwood');
        return {stdout:'Creating transaction...\nSending 1 transaction(s)...\n'+txid+'\n'};
      }
      return {stdout:'Sending transaction...\n'+txid+'\n'};
    }
    return {stdout:''};
  };
  return {calls,sender:createDevtoolSender({cli:'/fixture/zcash-devtool',walletDir,identity,journalDir,
    enabled:options.enabled===true,mode:options.mode,autoSync:options.autoSync===true,run})};
}

test('offline preparation checks effects and ID and never calls send',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.sender.prepareShielded(request),{txid,sent:false});
  assert.deepEqual(f.calls,['get-info','create','inspect','prove','sign','inspect']);
  await assert.rejects(f.sender.sendShielded(request),/flag is off/);
});

test('broadcast only once and never retries after a lost acknowledgement',async t=>{
  const f=fixture(t,{enabled:true,lost:true});
  await assert.rejects(f.sender.sendShielded(request),/never retry/);
  await assert.rejects(f.sender.sendShielded(request),/already attempted/);
  assert.equal(f.calls.filter(c=>c==='send').length,1);
});

test('valid testnet broadcast checks the prepared transaction ID',async t=>{
  const f=fixture(t,{enabled:true});
  assert.equal(await f.sender.sendShielded(request),txid);
});

test('rejects nonshielded effects and non-Testnet before transmission',async t=>{
  const f=fixture(t,{enabled:true,unsafe:true});
  await assert.rejects(f.sender.sendShielded(request),/effects refused/);
  assert(!f.calls.includes('send'));
  const g=fixture(t,{enabled:true,chain:'main'});
  await assert.rejects(g.sender.sendShielded(request),/non-Testnet/);
  assert.deepEqual(g.calls,['get-info']);
});


test('Ironwood proposal is read-only, refuses multistep, sends at most once after approval',async t=>{
  const mode='ironwood-wallet-send';
  const f=fixture(t,{mode,enabled:true});
  assert.deepEqual(await f.sender.prepareShielded(request),{proposed:true,sent:false,feeZat:10000});
  assert.deepEqual(f.calls,['get-info','propose']);
  assert.equal(await f.sender.sendShielded(request),txid);
  await assert.rejects(f.sender.sendShielded(request),/already attempted/);
  assert.equal(f.calls.filter(c=>c==='send').length,1);
  const g=fixture(t,{mode,enabled:true,multi:true});
  await assert.rejects(g.sender.sendShielded(request),/one Ironwood-only/);
  assert(!g.calls.includes('send'));
});

test('ambiguous Ironwood send does not trigger another wallet call',async t=>{
  const f=fixture(t,{mode:'ironwood-wallet-send',enabled:true,lost:true});
  await assert.rejects(f.sender.sendShielded(request),/never retry/);
  await assert.rejects(f.sender.sendShielded(request),/already attempted/);
  assert.equal(f.calls.filter(c=>c==='send').length,1);
});

test('auto sync requests full memo enrichment, and already-synced history enriches once per interval',async t=>{
  const a=fixture(t,{autoSync:true,needsSync:true});
  assert.equal((await a.sender.status()).synced,true);
  assert(a.calls.includes('sync'));
  // The fixture intentionally has no history view; ensure enhancement is not
  // repeated after sync --enhance or between immediate read attempts.
  await assert.rejects(a.sender.transfers({txid}),/no such table/);
  assert(!a.calls.includes('enhance'));
  const b=fixture(t,{autoSync:true});
  await assert.rejects(b.sender.transfers({txid}),/no such table/);
  await assert.rejects(b.sender.transfers({txid}),/no such table/);
  assert.equal(b.calls.filter(c=>c==='enhance').length,1);
  const c=fixture(t,{autoSync:false});
  await assert.rejects(c.sender.transfers({txid}),/no such table/);
  assert(!c.calls.includes('enhance'));
});
