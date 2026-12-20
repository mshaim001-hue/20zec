import {randomUUID,createHash} from 'node:crypto';
import {createDevtoolSender} from '../server/zcash-devtool-send.mjs';
try {
  const wallet=createDevtoolSender({cli:process.env.ZCASH_DEVTOOL_CLI,
    walletDir:process.env.ZCASH_DEVTOOL_WALLET_DIR,identity:process.env.ZCASH_DEVTOOL_IDENTITY_FILE,
    journalDir:process.env.ZCASH_DEVTOOL_JOURNAL,mode:process.env.ZCASH_DEVTOOL_SEND_MODE??'orchard-pczt',enabled:false,autoSync:false,maxReadLagBlocks:2});
  const salt=randomUUID();
  const commitment=createHash('sha256').update('preflight'+salt).digest('hex');
  const result=await wallet.prepareShielded({address:process.env.ZECD_ANCHOR_ADDRESS,amountZat:1000,
    memo:'20zec:anchor:v1:preflight:'+commitment+':'+salt});
  console.log(JSON.stringify(result.proposed ? {proposed:true,feeZat:result.feeZat,submitted:false} :
    {prepared:/^[0-9a-f]{64}$/.test(result.txid),submitted:false}));
} catch (error) {
  console.error(typeof error.message==='string' && error.message.startsWith('zcash-devtool:') ?
    error.message : 'Local Testnet preparation failed.');
  process.exitCode=1;
}
