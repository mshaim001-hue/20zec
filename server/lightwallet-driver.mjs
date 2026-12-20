import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const methods = ['status','validateAddress','newOrchardAddress','transfers','sendShielded'];
const MAX_BYTES = 2 * 1024 * 1024;
export function createLightwalletDriver({file, shieldedOnly = false, timeoutMs = 30_000}) {
  if (typeof file !== 'string' || !isAbsolute(file) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw Error('Lightwallet driver requires an absolute executable path and bounded timeout.');
  }
  let busy = false; // No concurrent use of a wallet file from this server process.
  async function run(method, params) {
    if (busy) throw Error('Lightwallet driver busy.');
    if (method === 'sendShielded' && !shieldedOnly) throw Error('Lightwallet sending not verified.');
    busy = true;
    try {
      return await new Promise((resolve,reject) => {
        const fail = () => reject(Error('Lightwallet driver failed; any broadcast must be reconciled.'));
        // No shell, no request data in argv, and no Overpay/OpenAI environment secrets.
        const child = spawn(file, [], {env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C',
          HOME:process.env.HOME ?? '/'},stdio:['pipe','pipe','ignore'],signal:AbortSignal.timeout(timeoutMs),killSignal:'SIGKILL'});
        let size = 0, failed = false;
        const chunks = [];
        child.on('error', () => { failed = true; });
        const abort = () => { failed = true; child.kill('SIGKILL'); };
        child.stdin.on('error', abort);
        child.stdout.on('error', abort);
        child.stdout.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            abort();
          } else chunks.push(chunk);
        });
        child.once('close', code => {
          if (failed || code !== 0 || size > MAX_BYTES) return fail();
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (value?.version !== 1 || value.ok !== true || !Object.hasOwn(value,'result')) return fail();
            resolve(value.result);
          } catch { fail(); }
        });
        child.stdin.end(JSON.stringify({version:1, method, params}));
      });
    } finally { busy = false; }
  }
  return Object.assign({shieldedOnly},Object.fromEntries(methods.map(method => [method,
    (...args) => run(method,args)])));
}
