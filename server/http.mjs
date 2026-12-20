import { createServer } from 'node:http';
import { readFile, mkdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve, extname, dirname, basename } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { createGame, GameError } from './game.mjs';
import { createOverpay } from './overpay.mjs';
import { createOpenAI, withOpenAIFallback } from './openai-fallback.mjs';
import { createTestnetWallet } from './zcash-wallet.mjs';
import { createLightwallet } from './lightwallet.mjs';
import { createDevtoolSender } from './zcash-devtool-send.mjs';

const types = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json', '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg', '.mp4':'video/mp4', '.png':'image/png', '.svg':'image/svg+xml',
  '.woff2':'font/woff2' };
const routes = new Map([['/api/invoice','invoice'],['/api/invoice/check','check'],
  ['/api/question','question'],['/api/guess','guess']]);
const cookie = 'vault_session';
const deny = (message, status) => new GameError(message,status);
const secret = async (key) => {
  if(process.env[key + '_FILE']) return (await readFile(process.env[key + '_FILE'],'utf8')).trim();
  return process.env[key]?.trim();
};
const integer = (key, defaultValue) => {
  const value = process.env[key] ?? String(defaultValue);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Invalid ' + key);
  return Number(value);
};
function json(res, status, data) {
  res.writeHead(status,{ 'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store' });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw deny('Use application/json.', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw deny('Request is too large.', 413);
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error();
    return parsed;
  } catch { throw deny('Invalid JSON.', 400); }
}
function safeEqual(a,b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x,y);
}
function inOrigin(req, origin) {
  const raw = req.headers.origin;
  if (!raw) return true;
  try {
    const candidate = new URL(raw);
    if (origin) return safeEqual(origin, candidate.origin);
    if (!['localhost','127.0.0.1'].includes(candidate.hostname)) return false;
    return candidate.host === req.headers.host || candidate.origin === process.env.DEV_UI_ORIGIN;
  } catch { return false; }
}
async function serveStatic(req,res,pathname,staticRoot) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw deny('Not found.',404);
  const wanted = pathname === '/' ? '/index.html' : pathname;
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(wanted)) throw deny('Not found.',404);
  const file = resolve(staticRoot, '.' + wanted);
  if (!file.startsWith(staticRoot + '/')) throw deny('Not found.',404);
  let details;
  try { details = await stat(file); } catch { throw deny('App build or asset not found.',404); }
  if (!details.isFile()) throw deny('Not found.',404);
  const headers = { 'Content-Type':types[extname(file)] ?? 'application/octet-stream',
    'Cache-Control':wanted.startsWith('/assets/')?'public, max-age=31536000, immutable':'no-cache',
    'Accept-Ranges':'bytes' };
  let status=200, start=0, end=details.size-1;
  if (req.headers.range && extname(file) === '.mp4') {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    start = m ? Number(m[1]) : NaN;
    end = m?.[2] ? Math.min(end, Number(m[2])) : end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start>end) {
      res.writeHead(416, {'Content-Range':'bytes */'+details.size}); res.end(); return;
    }
    status=206; headers['Content-Range']='bytes '+start+'-'+end+'/'+details.size;
  }
  headers['Content-Length']=end-start+1;
  res.writeHead(status, headers);
  if(req.method==='HEAD' || details.size===0) { res.end(); return; }
  createReadStream(file,{start,end}).on('error', () => res.destroy()).pipe(res);
}
export function createAppServer({ game, staticRoot=resolve('dist'), origin, secure=!!origin }) {
  return createServer(async (req,res) => {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    try {
      const url=new URL(req.url,'http://internal.invalid');
      if(url.pathname==='/healthz' && req.method==='GET') return json(res,200,{ok:true,network:'testnet'});
      if(!url.pathname.startsWith('/api/')) return await serveStatic(req,res,url.pathname,staticRoot);
      const old = (req.headers.cookie ?? '').match(/(?:^|;\s*)vault_session=([0-9a-f]{64})(?:;|$)/)?.[1];
      const sid = game.session(old);
      if (req.method==='GET' && url.pathname==='/api/state') {
        if (!old) res.setHeader('Set-Cookie',cookie+'='+sid+'; Path=/; HttpOnly; SameSite=Strict'+(secure?'; Secure':''));
        return json(res,200,game.snapshot(sid));
      }
      if(req.method!=='POST' || !routes.has(url.pathname)) throw deny('Not found.',404);
      if(!old) throw deny('Open the vault page to start a private session.',401);
      if(!inOrigin(req,origin)) throw deny('Request origin not allowed.',403);
      return json(res,200,await game.action(sid,routes.get(url.pathname),await body(req)));
    } catch (error) {
      if(res.headersSent || res.destroyed) return res.destroy();
      if (error instanceof GameError) return json(res,error.status,{error:error.message});
      // No provider bodies, prompts, address secrets or credentials in logs.
      return json(res,502,{error:'A dependency is unavailable. Try again shortly.'});
    }
  });
}
async function main() {
  const dbPath=resolve(process.env.TWENTY_ZEC_DB ?? 'data/vault.sqlite');
  await mkdir(dirname(dbPath),{recursive:true,mode:0o700});
  const origin=process.env.PUBLIC_ORIGIN?.trim();
  if(origin && new URL(origin).origin!==origin) throw Error('Use an exact origin for PUBLIC_ORIGIN.');
  if(origin && !origin.startsWith('https://')) throw Error('Hosted preview requires HTTPS.');
  const overpayToken=await secret('OVERPAY_TOKEN');
  const walletURL=process.env.ZECD_RPC_URL;
  const devtoolEnabled=process.env.TWENTY_ZEC_WALLET==='devtool';
  if (devtoolEnabled && (walletURL || origin || (process.env.HOST && process.env.HOST!=='127.0.0.1'))) {
    throw Error('The experimental Testnet devtool demo is loopback-only and must not share the zecd config.');
  }
  if (devtoolEnabled && (!process.env.TWENTY_ZEC_DB || !/^lightwallet-demo-[a-z0-9-]+\.sqlite$/.test(basename(dbPath)) ||
      process.env.OVERPAY_RECOVERY_REFS || process.env.OVERPAY_RECOVERY_REFS_FILE)) {
    throw Error('Use a separate lightwallet-demo-*.sqlite database without generation recovery.');
  }
  const payoutEnabled=process.env.ZECD_PAYOUT_ENABLED==='1';
  const maxPayoutZat=integer('ZECD_MAX_PAYOUT_ZAT',devtoolEnabled?6_000_000:50_000_000);
  if (devtoolEnabled && maxPayoutZat>6_000_000) throw Error('Local lightwallet demo cap is 0.06 TAZ.');
  const anchorEnabled=process.env.ZECD_ANCHOR_ENABLED==='1';
  if((payoutEnabled || anchorEnabled) && !walletURL && !devtoolEnabled) throw Error('Testnet RPC is required for anchor or payout.');
  if(devtoolEnabled && (anchorEnabled || payoutEnabled) && process.env.ZCASH_DEVTOOL_BROADCAST_APPROVED!=='1') {
    throw Error('Explicit Testnet devtool broadcast approval required.');
  }
  if(anchorEnabled && !process.env.ZECD_ANCHOR_ADDRESS) throw Error('Configure a wallet-owned shielded Testnet anchor address.');
  const overpay=overpayToken ? createOverpay({token:overpayToken}) : null;
  const generationRecovery = await secret('OVERPAY_RECOVERY_REFS');
  if (overpay && generationRecovery) {
    const { requestId, unusedOrderId, retiredOrderId } = JSON.parse(generationRecovery);
    if (![requestId,unusedOrderId,retiredOrderId].every(x=>typeof x==='string' && /^[A-Za-z0-9_-]{8,100}$/.test(x))) {
      throw new Error('Invalid one-time generation recovery configuration.');
    }
    const ordinary=overpay.generateSecret;
    overpay.generateSecret=(input)=>input.requestId===requestId
      ? overpay.recoverUnusedGeneration({unusedOrderId,retiredOrderId})
      : ordinary(input);
  }
  const openaiKey = overpay && process.env.OPENAI_FALLBACK_ENABLED === '1'
    ? await secret('OPENAI_API_KEY') : null;
  if (process.env.OPENAI_FALLBACK_ENABLED === '1' && !openaiKey) {
    throw Error('OpenAI fallback is enabled but Overpay or the server-only OpenAI key is missing.');
  }
  const inference = withOpenAIFallback(overpay, openaiKey
    ? createOpenAI({apiKey:openaiKey, model:process.env.OPENAI_FALLBACK_MODEL,
      reasoningEffort:process.env.OPENAI_FALLBACK_REASONING_EFFORT}) : null);
  const maxReadLagBlocks=devtoolEnabled?integer('ZCASH_DEVTOOL_SCAN_LAG',0):0;
  const wallet=devtoolEnabled ? createLightwallet({
    driver:createDevtoolSender({cli:process.env.ZCASH_DEVTOOL_CLI,walletDir:process.env.ZCASH_DEVTOOL_WALLET_DIR,
      identity:process.env.ZCASH_DEVTOOL_IDENTITY_FILE,journalDir:process.env.ZCASH_DEVTOOL_JOURNAL,
      mode:process.env.ZCASH_DEVTOOL_SEND_MODE??'orchard-pczt',
      enabled:process.env.ZCASH_DEVTOOL_BROADCAST_APPROVED==='1',autoSync:process.env.ZCASH_DEVTOOL_AUTO_SYNC==='1',
      maxSendZat:maxPayoutZat,maxReadLagBlocks}),
    minConfirmations:integer('ZECD_MIN_CONFIRMATIONS',2),payoutEnabled,anchorEnabled,maxPayoutZat,maxReadLagBlocks,
    anchorAddress:process.env.ZECD_ANCHOR_ADDRESS,anchorAmountZat:integer('ZECD_ANCHOR_AMOUNT_ZAT',1000),
    maxAnchorZat:integer('ZECD_MAX_ANCHOR_ZAT',1000),
  }) : walletURL ? createTestnetWallet({url:walletURL,username:await secret('ZECD_RPC_USERNAME'),
    password:await secret('ZECD_RPC_PASSWORD'),minConfirmations:integer('ZECD_MIN_CONFIRMATIONS',2),
    payoutEnabled,maxPayoutZat,anchorEnabled,anchorAddress:process.env.ZECD_ANCHOR_ADDRESS,
    anchorAmountZat:integer('ZECD_ANCHOR_AMOUNT_ZAT',1000),maxAnchorZat:integer('ZECD_MAX_ANCHOR_ZAT',1000)}) : null;
  const game=createGame({dbPath,overpay:inference,wallet,payoutEnabled,anchorEnabled,maxPayoutZat,
    packZat:integer('QUESTION_PACK_ZAT',1_000_000),initialBountyZat:integer('INITIAL_BOUNTY_ZAT',5_000_000),
    nominalPackUsdMicros:integer('NOMINAL_PACK_USD_MICROS',2_000_000),
    qrFor:async (uri)=>(await import('qrcode')).default.toDataURL(uri,{errorCorrectionLevel:'M',margin:4,width:300})});
  let lastLogged='';
  const tick=()=>void game.tick().catch(error=>{
    const message=error instanceof GameError ? error.message : 'Wallet or persistence dependency unavailable.';
    if (message !== lastLogged) console.warn(message);
    lastLogged=message;
  });
  const timer=setInterval(tick,30_000); timer.unref(); tick();
  const server=createAppServer({game,origin});
  const port=integer('PORT',3000);
  const host=process.env.HOST || '127.0.0.1';
  server.listen(port, host, ()=>console.log('20ZEC TESTNET ONLY listening at http://'+host+':'+port));
  process.once('SIGTERM',()=>{clearInterval(timer);server.close(()=>process.exit(0));});
}
if(process.argv[1] && resolve(process.argv[1])===new URL(import.meta.url).pathname) {
  main().catch(error=>{console.error('20ZEC startup failed:',error?.message??'configuration');process.exitCode=1;});
}
