import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const TXID = /^[0-9a-f]{64}$/;
const UA = /^utest1[a-z0-9]{10,580}$/;
const uint = n => Number.isSafeInteger(n) && n >= 0;
const check = (ok, message) => { if (!ok) throw Error('zcash-devtool: ' + message); };
const hex = b => b instanceof Uint8Array && b.length === 32
  ? Buffer.from(b).reverse().toString('hex') : null;
const exec = promisify(execFile);

// Schema and presentation pinned to zcash-devtool 8bb1378 / zcash_client_sqlite 0.24.0.
export function createDevtoolReader({cli, walletDir, maxReadLagBlocks=0, run = exec} = {}) {
  check(typeof cli === 'string' && isAbsolute(cli) && typeof walletDir === 'string' && isAbsolute(walletDir),
    'explicit absolute executable and wallet directory are required');
  check(Number.isSafeInteger(maxReadLagBlocks) && maxReadLagBlocks>=0 && maxReadLagBlocks<=2,
    'invalid Testnet scan lag bound');
  const path = join(realpathSync(walletDir), 'data.sqlite');
  check(statSync(path).isFile(), 'wallet database is required');
  async function cmd(args) {
    try {
      return await run(cli,args,{timeout:15000,killSignal:'SIGKILL',maxBuffer:128*1024,
        env:{HOME:process.env.HOME ?? '/',PATH:'/usr/local/bin:/usr/bin:/bin',RUST_LOG:'off'}});
    } catch {
      throw Error('zcash-devtool: read command failed');
    }
  }
  function read(fn) {
    const db = new DatabaseSync(path,{readOnly:true,timeout:1000});
    try {
      db.exec('PRAGMA query_only=ON; BEGIN');
      check(db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n === 1,
        'use an isolated single-account demo wallet');
      return fn(db);
    } finally { db.close(); }
  }
  const scanned = db => {
    // Match fully_scanned_height(): first contiguous Scanned range must
    // cover the wallet birthday, and its last block must actually be present.
    const row=db.prepare('SELECT block_range_start AS lo, block_range_end-1 AS hi FROM scan_queue WHERE priority=10 ORDER BY block_range_start LIMIT 1').get();
    const birthday=db.prepare('SELECT MIN(birthday_height) AS height FROM accounts').get().height;
    return row && uint(birthday) && row.lo <= birthday && row.hi >= birthday &&
      db.prepare('SELECT 1 AS ok FROM blocks WHERE height=?').get(row.hi)?.ok===1 ? row.hi : null;
  };
  async function status() {
    let info;
    try { info = JSON.parse((await cmd(['wallet','--wallet-dir',walletDir,'get-info'])).stdout); }
    catch { throw Error('zcash-devtool: unreadable server status'); }
    check(info?.chain_name === 'test' && uint(info.chain_tip_height) && info.chain_tip_height > 0,
      'refusing non-Testnet or invalid indexer status');
    const scannedHeight=read(scanned);
    return {network:'testnet',scannedHeight,tipHeight:info.chain_tip_height,synced:uint(scannedHeight) && scannedHeight>0 && scannedHeight<=info.chain_tip_height &&
      info.chain_tip_height-scannedHeight<=maxReadLagBlocks};
  }
  async function validateAddress(address) {
    check(typeof address === 'string' && UA.test(address), 'invalid Testnet address format');
    const {stderr}=await cmd(['inspect',address]);
    const lines=stderr.trim().split(/\r?\n/);
    const receivers=lines.filter(line=>line.startsWith('   - '));
    check(lines[0] === 'Zcash address' && lines.includes(' - Network: testnet') &&
      lines.includes(' - Kind: Unified Address') && lines.includes(' - Receivers:') &&
      receivers.length === 1 && /^   - Orchard \(utest1[a-z0-9]+\)$/.test(receivers[0]),
      'not an Orchard-only Testnet unified address');
    return {network:'testnet',address,receivers:['orchard'],
      owned:read(db=>db.prepare('SELECT 1 AS ok FROM addresses WHERE address=? LIMIT 1').get(address)?.ok===1)};
  }
  async function transfers({txid}={}) {
    if (txid != null) check(typeof txid === 'string' && TXID.test(txid), 'invalid transaction identifier');
    const s=await status();
    check(s.synced, 'wallet not fully scanned');
    return read(db=>{
      check(scanned(db)===s.scannedHeight, 'wallet changed while reading; retry the read');
      const rows=db.prepare(
        'SELECT o.txid,o.output_pool,o.output_index,o.from_account_uuid,o.to_account_uuid, '+
        'o.to_address,o.value,o.memo,o.is_change,t.mined_height,t.block,b.hash '+
        'FROM v_tx_outputs o JOIN transactions t ON t.id_tx=o.transaction_id '+
        'LEFT JOIN blocks b ON b.height=t.block '+
        'WHERE o.output_pool IN (3,4) AND substr(o.memo,1,6)=? '+
        'AND (o.is_change=0 OR (o.is_change=1 AND o.to_address IS NOT NULL '+
        'AND o.from_account_uuid IS NOT NULL AND o.from_account_uuid=o.to_account_uuid)) '+
        (txid ? 'AND o.txid=? ' : '') + 'LIMIT 5001',
      ).all(Buffer.from('20zec:'),...(txid?[Buffer.from(txid,'hex').reverse()]:[]));
      check(rows.length<=5000,'wallet history too large for demo');
      return rows.flatMap(row=>{
        const txid=hex(row.txid);
        const blockHash=hex(row.hash);
        const complete=row.block!==null && row.mined_height===row.block && uint(row.block) &&
          row.block>0 && row.block<=s.scannedHeight && blockHash!==null;
        const memo=Buffer.from(row.memo).toString('utf8').replace(/\0+$/,'');
        // SQLite may mark a deliberate wallet-internal self-send as change.
        // Only lift that filter for a same-account anchor with a valid protocol memo;
        // ordinary change, payouts, and payments do not get this exception.
        if (row.is_change===1 && !/^20zec:anchor:v1:[a-z0-9_-]{1,96}:[a-f0-9]{64}:[a-z0-9_-]{1,96}$/i.test(memo)) return [];
        if (!txid || !UA.test(row.to_address??'') || !uint(row.value) || !uint(row.output_index) ||
            !/^20zec:(?:pack|anchor|bounty):[a-z0-9:_-]+$/i.test(memo)) return [];
        const common={txid,address:row.to_address,amountZat:row.value,memo,
          pool:row.output_pool===3?'orchard':'ironwood',outputIndex:row.output_index,
          status:complete?'mined':'pending',conflicted:false,
          ...(complete?{blockHeight:row.block,blockHash,confirmations:s.scannedHeight-row.block+1}:{})};
        return [...(row.from_account_uuid?[{...common,direction:'send'}]:[]),
          ...(row.to_account_uuid?[{...common,direction:'receive'}]:[])];
      });
    });
  }
  return {status,validateAddress,transfers,shieldedOnly:false};
}
