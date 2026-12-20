import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLightwalletDriver} from './lightwallet-driver.mjs';

function executable(t, body) {
  const dir = mkdtempSync(join(tmpdir(),'20zec-driver-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'fixture');
  writeFileSync(file,'#!'+process.execPath+'\n'+body,{mode:0o700});
  return file;
}
test('driver uses private stdin, rejects sends by default, and does not pass vendor credentials',async t=>{
  const file = executable(t,
    "let raw=''; process.stdin.on('data',x=>raw+=x); process.stdin.on('end',()=>{" +
    "if(process.argv.length!==2||process.env.OPENAI_API_KEY||process.env.OVERPAY_TOKEN)process.exit(3);" +
    "console.log(JSON.stringify({version:1,ok:true,result:JSON.parse(raw)}));});");
  const driver = createLightwalletDriver({file});
  assert.deepEqual(await driver.validateAddress('literal;not-a-shell-command'),
    {version:1,method:'validateAddress',params:['literal;not-a-shell-command']});
  await assert.rejects(driver.sendShielded({}),/sending not verified/);
});
test('driver rejects malformed output and stops an unresponsive command',async t=>{
  const malformed = createLightwalletDriver({file:executable(t,"console.log('not JSON')")});
  await assert.rejects(malformed.status(),/must be reconciled/);
  const stalled = createLightwalletDriver({file:executable(t,'setInterval(()=>{},1000)'),timeoutMs:100});
  await assert.rejects(stalled.status(),/must be reconciled/);
});
