import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, openSync, closeSync, fsyncSync, writeFileSync,
  lstatSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { createDevtoolReader } from './zcash-devtool-read.mjs';

const exec = promisify(execFile);
const TXID = /^[a-f0-9]{64}$/;
const UA = /^utest1[a-z0-9]{10,580}$/;
const MEMO = /^20zec:(?:anchor:v1:[a-z0-9_-]{1,96}:[a-f0-9]{64}:[a-z0-9_-]{1,96}|bounty:[a-z0-9_-]{1,96})$/i;
const check = (ok, message) => { if (!ok) throw Error('zcash-devtool: ' + message); };
const datadir = value => typeof value === 'string' && isAbsolute(value);

export function createDevtoolSender({cli,walletDir,identity,journalDir,maxSendZat=6_000_000,
  enabled=false,mode="orchard-pczt",autoSync=false,maxReadLagBlocks=0,run=exec}={}) {
  check(['orchard-pczt','ironwood-wallet-send'].includes(mode), 'invalid send mode');
  const reader=createDevtoolReader({cli,walletDir,maxReadLagBlocks,run});
  check(datadir(identity) && datadir(journalDir), 'explicit local identity and journal paths are required');
  check(Number.isSafeInteger(maxSendZat) && maxSendZat>=1000 && maxSendZat<=50_000_000, 'invalid Testnet spend cap');
  const identityFile=lstatSync(identity);
  check(identityFile.isFile() && (identityFile.mode & 0o077)===0 &&
    identityFile.uid===process.getuid(), 'identity must be an owner-only file');
  mkdirSync(journalDir,{recursive:true,mode:0o700});
  const journal=lstatSync(journalDir);
  check(journal.isDirectory() && (journal.mode & 0o077)===0 &&
    journal.uid===process.getuid(), 'journal must be an owner-only directory');
  const wallet=['wallet','--wallet-dir',walletDir], pczt=['pczt','--wallet-dir',walletDir];
  async function cmd(args,kind) {
    try {
      return await run(cli,args,{timeout:kind==='prove'||kind==='sync'||kind==='enhance'||kind.startsWith('broadcast')?180000:30000,
        killSignal:'SIGKILL',maxBuffer:256*1024,
        env:{HOME:process.env.HOME??'/',PATH:'/usr/local/bin:/usr/bin:/bin',RUST_LOG:'off'}});
    } catch {
      throw Error('zcash-devtool: '+kind+' failed');
    }
  }
  // A one-shot local staging file is the only signed PCZT input to send.
  // inspect FILE returns the ZIP-244 txid and visible effects before broadcasting.
  function inspectPrepared(stdout, transfer) {
    check(!/^\s*[1-9]\d*\s+(?:transparent|post-quantum|sapling)\b/im.test(stdout),
      'unexpected non-Orchard/Ironwood effects refused');
    check(/^[1-9]\d* (?:Orchard|Ironwood) actions:$/m.test(stdout),'shielded effects missing');
    const outputs=stdout.split(/\r?\n/).filter(line=>/^\s+- Output: \d+ zatoshis to /.test(line));
    check(outputs.length===1 && outputs[0].trim()===
      '- Output: '+transfer.amountZat+' zatoshis to '+transfer.address,'prepared recipient or amount mismatch');
    const ids=stdout.split(/\r?\n/).map(line=>/^TxID: ([a-f0-9]{64})$/.exec(line)?.[1]).filter(Boolean);
    check(ids.length===1,'missing or ambiguous pre-broadcast txid');
    return ids[0];
  }
  const refreshIntervalMs=15_000;
  let lastSync=0, lastEnhance=0;
  async function status() {
    let s=await reader.status();
    if (autoSync && !s.synced && Date.now()-lastSync>=refreshIntervalMs) {
      lastSync=Date.now();
      await cmd([...wallet,'sync','--enhance'],'sync');
      lastEnhance=Date.now();
      s=await reader.status();
    }
    return s;
  }
  async function transfers(query) {
    if (autoSync) {
      await ready();
      // A compact scan can see a note without its decrypted memo. Even when
      // already at tip, service outstanding enhancement requests before
      // looking up a payment. Bound refresh frequency for repeated checks.
      if (Date.now()-lastEnhance>=refreshIntervalMs) {
        lastEnhance=Date.now();
        await cmd([...wallet,'enhance'],'enhance');
        lastEnhance=Date.now();
      }
    }
    return reader.transfers(query);
  }
  async function ready() {
    check((await status()).synced,'wallet not fully scanned');
  }
  async function validateTransfer(transfer) {
    check(transfer && UA.test(transfer.address??'') && MEMO.test(transfer.memo??'') &&
      Number.isSafeInteger(transfer.amountZat) && transfer.amountZat>0 &&
      transfer.amountZat<=maxSendZat && (!transfer.memo.startsWith('20zec:anchor:') || transfer.amountZat<=1000),
      'invalid or excessive transfer intent');
    await ready();
    const dest=await reader.validateAddress(transfer.address);
    check(!transfer.memo.startsWith('20zec:anchor:') || dest.owned===true,'anchor must pay this wallet');
  }
  async function preflight(transfer, dir) {
    await validateTransfer(transfer);
    const base=join(dir,'plan.pczt'),proof=join(dir,'proved.pczt'),signed=join(dir,'signed.pczt');
    await cmd([...pczt,'create','--from-pool','orchard','--address',transfer.address,'--value',
      String(transfer.amountZat),'--memo',transfer.memo,'--output',base],'create');
    const checked=inspectPrepared((await cmd([...pczt,'inspect','--network','test',base],'inspect')).stdout,transfer);
    await cmd([...pczt,'prove',base,'--output',proof],'prove');
    await cmd([...pczt,'sign','--identity',identity,proof,'--output',signed],'sign');
    const final=inspectPrepared((await cmd([...pczt,'inspect','--network','test',signed],'inspect signed')).stdout,transfer);
    check(checked===final,'transaction changed while proving or signing');
    return {txid:final,signed};
  }
  function parseTaz(value) {
    const found=/^\s*(\d+)\.(\d{8}) TAZ\s*$/.exec(value);
    if (!found) return NaN;
    return Number(found[1])*100_000_000+Number(found[2]);
  }
  async function ironwoodPreflight(transfer) {
    await validateTransfer(transfer);
    const args=['--from-pool','ironwood','--target-note-count','1','--address',transfer.address,
      '--value',String(transfer.amountZat)];
    const {stdout}=await cmd([...wallet,'propose',...args],'Ironwood proposal');
    const lines=stdout.trim().split(/\r?\n/);
    const get=(re)=>{
      const matches=lines.map(line=>re.exec(line)).filter(Boolean);
      return matches.length===1 ? matches[0] : null;
    };
    const pay=get(/^        \[0\] -> (utest1[a-z0-9]+)$/);
    const declared=get(/^            Amount: (.*)$/);
    const fee=parseTaz(get(/^      Fee: (.*)$/)?.[1]??'');
    check(lines[0]==='Proposal:' && get(/^  Steps \(1\):$/) && get(/^      Shielding: false$/) &&
      get(/^      Payments \(1\):$/) && pay?.[1]===transfer.address &&
      parseTaz(declared?.[1]??'')===transfer.amountZat &&
      get(/^            Pool: Ironwood$/i) &&
      get(/^      Shielded inputs \([1-9]\d*\) at anchor height [1-9]\d*:$/) &&
      lines.some(line=>/^        - Ironwood [a-f0-9]{64}:\d+  /i.test(line)) &&
      !lines.some(line=>/Transparent inputs|Prior step inputs|\[ephemeral\]|^        - (?:Sapling|Orchard|Transparent)\b/i.test(line)) &&
      Number.isSafeInteger(fee) && fee>0 && fee<=100_000,
      'expected one Ironwood-only Testnet payment with bounded fee');
    return {args,fee};
  }
  function writeIntent(file, txid) {
    const fd=openSync(file,'wx',0o600);
    try {writeFileSync(fd,txid+'\n');fsyncSync(fd);} finally {closeSync(fd);}
    const directory=openSync(journalDir,'r');
    try {fsyncSync(directory);} finally {closeSync(directory);}
  }
  function withScratch(fn) {
    const dir=mkdtempSync(join(tmpdir(),'20zec-pczt-'));
    chmodSync(dir,0o700);
    return (async()=>{try{return await fn(dir);}finally{rmSync(dir,{recursive:true,force:true});}})();
  }
  async function prepareShielded(transfer) {
    if(mode==='ironwood-wallet-send') {
      const {fee}=await ironwoodPreflight(transfer);
      return {proposed:true,sent:false,feeZat:fee};
    }
    return withScratch(async dir=>({txid:(await preflight(transfer,dir)).txid,sent:false}));
  }
  async function newOrchardAddress() {
    await ready();
    const {stdout}=await cmd([...wallet,'generate-address','--pool','orchard'],'generate address');
    const addresses=stdout.split(/\r?\n/).map(line=>/^\s*Address: (utest1[a-z0-9]+)$/.exec(line)?.[1]).filter(Boolean);
    check(addresses.length===1,'bad generated address');
    check((await reader.validateAddress(addresses[0])).owned===true,'generated receiver not found in wallet');
    return addresses[0];
  }

  async function sendShielded(transfer) {
    check(enabled===true,'Testnet broadcast flag is off');
    const file=join(journalDir,createHash('sha256').update(JSON.stringify([
      transfer?.memo])).digest('hex')+'.intent');
    return withScratch(async dir=>{
      try { lstatSync(file); check(false,'already attempted; reconcile by wallet memo'); }
      catch(e) {if(e.code!=='ENOENT')throw e;}
      if(mode==='ironwood-wallet-send') {
        const {args}=await ironwoodPreflight(transfer);
        // wallet send stores its transaction locally and then submits it.
        // Preflight is a proposal, not a signed TX. Persist the memo-keyed
        // intent before invoking it; an ambiguous result is never retried.
        await reader.status();
        writeIntent(file,'pending: recover through exact wallet memo');
        const {stdout}=await cmd([...wallet,'send','--identity',identity,...args,'--memo',transfer.memo],
          'broadcast; never retry automatically');
        const lines=stdout.trim().split(/\r?\n/);
        const markers=lines.filter(line=>/^Sending \d+ transaction\(s\)\.\.\.$/.test(line));
        const txid=lines.at(-1);
        check(markers.length===1 && lines.at(-2)==='Sending 1 transaction(s)...' && TXID.test(txid??''),
          'broadcast acknowledgement is ambiguous; reconcile by wallet memo');
        return txid;
      }
      const {txid,signed}=await preflight(transfer,dir);
      // Verify the same configured wallet is still on the Testnet server;
      // don't require a perfect tip match again as proving may take seconds.
      await reader.status();
      writeIntent(file,txid);
      const {stdout}=await cmd([...pczt,'send',signed],'broadcast; never retry automatically');
      const lines=stdout.trim().split(/\r?\n/);
      check(lines.length===2 && lines[0]==='Sending transaction...' && lines[1]===txid && TXID.test(txid),
        'broadcast acknowledgement is ambiguous; reconcile by wallet memo');
      return txid;
    });
  }
  return {...reader, status, transfers, newOrchardAddress, prepareShielded, sendShielded, shieldedOnly:true};
}
