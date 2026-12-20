import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {muteAudio,sound} from './audio';
import {verifyReveal} from './reveal';
import './style.css';

const money=value=>{
  if (value==null) return '—';
  try {
    const z=BigInt(value), sign=z<0n?'-':'', n=z<0n?-z:z;
    return sign+(n/100000000n).toLocaleString('en-US')+'.'+(n%100000000n).toString().padStart(8,'0').replace(/0{1,6}$/,'');
  } catch {return '—';}
};
const int=v=>v==null?'—':new Intl.NumberFormat('en-US').format(v);
const usd=v=>v==null?'—':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:4,maximumFractionDigits:6}).format(v/1e6);
const labels=Object.freeze({YES:'Yes',NO:'No',NOT_APPLICABLE:'Not applicable'});
const vaultCategories=Object.freeze({OBJECT:'Object',PLACE:'Place',PHENOMENON:'Phenomenon',CREATURE:'Creature'});
const shownCategory=value=>Object.hasOwn(vaultCategories,value)?vaultCategories[value]:null;
const providerLabel=value=>value==='openai'?'OpenAI · backup':value==='overpay'?'Overpay':null;
const category=value=>typeof value==='string'&&Object.hasOwn(labels,value)?value:null;
const count=20;
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const segments=value=>Array.from(segmenter.segment(value),item=>item.segment);
const bounded=value=>segments(value).slice(0,count).join('');
const readyAnchor=value=>value==='confirmed';
const isOpen=value=>value==='open';
const hasIssue=value=>['paused','failed','unavailable','needs_review','restarting','restart_paused','restart_required','recovery_required','ambiguous','manual_review','reconcile','error'].includes(String(value).toLowerCase());

const validQr=s=>typeof s==='string' && (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(s) || /^\/(?!\/)[\w/.-]+$/.test(s));
const validUri=s=>typeof s==='string' && s.startsWith('zcash:');
const explorer=tx=>typeof tx==='string'&&/^[a-f0-9]{64}$/i.test(tx)?'https://testnet.zcashexplorer.app/transactions/'+tx:null;
const awaiting=s=>['confirmed','paid','settled','credited'].includes(String(s).toLowerCase())===false;
const reducerMotion=()=>window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const niceStatus=s=>String(s||'Pending').replaceAll('_',' ');
async function request(path, payload) {
  const response=await fetch('/api/'+path,{
    credentials:'same-origin',cache:'no-store',
    ...(payload===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
  });
  let data;
  try {data=await response.json();} catch {}
  if(!response.ok || !data) throw Error(data?.error || 'The game service is unavailable. Try again.');
  return data;
}

function AnchorCard({record,past=false}) {
  if(!record) return null;
  const href=explorer(record.anchorTxid);
  const status=String(record.anchorStatus??'pending').toLowerCase();
  const confirmed=readyAnchor(status);
  const text=confirmed?'Confirmed by the receiving Testnet wallet':hasIssue(status)?'Anchor paused for review':'Waiting for shielded anchor confirmation';
  return <div className={'anchorCard '+(confirmed?'anchorReady':'')} aria-label={past?'Revealed vault anchor':'Current vault anchor'}>
    <span className="anchorLabel">On-chain commitment anchor</span>
    <b>{text}</b>
    {href&&<a href={href} target="_blank" rel="noopener noreferrer">Testnet txid: {record.anchorTxid.slice(0,10)}…{record.anchorTxid.slice(-8)} ↗</a>}
    <p>The receiving wallet checks the shielded memo. The explorer transaction ID alone does not prove that the memo contains this commitment.</p>
  </div>;
}
function GuessBoard({value,onChange,disabled}) {
  const [active,setActive]=useState(false), [caret,setCaret]=useState(0);
  const composing=useRef(false);
  const chars=segments(value);
  function edit(element,clamp) {
    const next=clamp?bounded(element.value):element.value;
    onChange(next);
    setCaret(Math.min(count,segments(next.slice(0,element.selectionEnd??next.length)).length));
  }
  return <>
    <label htmlFor="guess">Name the secret</label>
    <div className={'guessBoard '+(disabled?'guessDisabled':'')}>
      <div className="guessCells" aria-hidden="true">
        {Array.from({length:count},(_,i)=><span className={'guessCell'+(active&&i===Math.min(caret,count-1)?' activeCell':'')+(chars[i]?' filledCell':'')} key={i}>{chars[i]||''}</span>)}
      </div>
      <input id="guess" className="guessInput" type="text" aria-describedby="guess-hint" value={value} onChange={event=>edit(event.currentTarget,!composing.current)} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={event=>{composing.current=false;edit(event.currentTarget,true);}} onSelect={event=>setCaret(Math.min(count,segments(event.currentTarget.value.slice(0,event.currentTarget.selectionEnd??0)).length))} onFocus={()=>setActive(true)} onBlur={()=>setActive(false)} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={disabled} required/>
    </div>
    <p className="guessHint" id="guess-hint">Up to 20 characters. Every vault uses the same board.</p>
  </>;
}

function App(){
  const [data,setData]=useState(null), [busy,setBusy]=useState(''), [message,setMessage]=useState(''), [connection,setConnection]=useState('Connecting');
  const [question,setQuestion]=useState(''), [guess,setGuess]=useState(''), [address,setAddress]=useState(''), [txid,setTxid]=useState('');
  const [mute,setMute]=useState(true), [art,setArt]=useState(true), [idleArt,setIdleArt]=useState(true), [clip,setClip]=useState(null), [failedClip,setFailedClip]=useState(false);
  const [proof,setProof]=useState(undefined), [shake,setShake]=useState(false), [ledgerFlash,setLedgerFlash]=useState(false);
  const operation=useRef(false), sequence=useRef(0), current=useRef(null), muteRef=useRef(true), initialized=useRef(false), clipTimer=useRef(null), pulseTimer=useRef(null), flashTimer=useRef(null);
  function receive(next){
    if(!next || typeof next!=='object') return;
    const previous=current.current;
    current.current=next; setData(next); setConnection('Connected');
    if(!initialized.current){initialized.current=true;return;}
    if(next.vault?.id!==previous?.vault?.id){setQuestion('');setGuess('');setTxid('');}
    if(next.ledger?.receivedZat!=null && previous?.ledger?.receivedZat!=null && Number(next.ledger.receivedZat)>Number(previous.ledger.receivedZat)){
      sound('credit',muteRef.current); setLedgerFlash(true); clearTimeout(flashTimer.current); flashTimer.current=setTimeout(()=>setLedgerFlash(false),700);
    }
    const r=next.lastReveal, p=previous?.lastReveal;
    if(r?.commitment && r.commitment!==p?.commitment){
      sound('win',muteRef.current);
      if(!reducerMotion()){setFailedClip(false);setClip('/media/vault-unlock.mp4');clearTimeout(clipTimer.current);clipTimer.current=setTimeout(()=>setClip(null),20000);}
    }
  }
  useEffect(()=>{
    let alive=true, timer;
    async function poll(){
      if(!alive) return;
      if(!operation.current){
        const pollId=sequence.current;
        try {
          const state=await request('state');
          if(alive && pollId===sequence.current && !operation.current) receive(state);
        } catch {
          if(alive && pollId===sequence.current && !operation.current) setConnection('Reconnecting');
        }
      }
      if(alive) timer=setTimeout(poll,3300);
    }
    poll();
    return ()=>{alive=false;clearTimeout(timer); clearTimeout(clipTimer.current); clearTimeout(pulseTimer.current); clearTimeout(flashTimer.current); muteAudio(true);};
  },[]);
  const reveal=data?.lastReveal;
  useEffect(()=>{
    setProof(undefined);
    if(!reveal) return;
    let cancelled=false;
    verifyReveal(reveal).then(result=>{if(!cancelled)setProof(result);},()=>{if(!cancelled)setProof(null);});
    return ()=>{cancelled=true;};
  },[reveal?.commitment,reveal?.secret,reveal?.salt]);
  async function act(path,payload,label){
    if(operation.current)return;
    operation.current=true; sequence.current++;setBusy(label);setMessage('');sound('tap',muteRef.current);
    const prior=current.current;
    try{
      const next=await request(path,payload);
      receive(next);
      if(path==='question'){
        setQuestion('');
        const answer=category(next.player?.clues?.at(-1)?.answer);
        if(answer) sound(answer==='YES'?'yes':'no',muteRef.current);
      }
      if(path==='guess'){
        setGuess('');
        const won=next.lastReveal?.commitment && next.lastReveal.commitment!==prior?.lastReveal?.commitment;
        if(!won && next.player?.lastGuessCorrect===false){
          sound('miss',muteRef.current);setShake(true);clearTimeout(pulseTimer.current);pulseTimer.current=setTimeout(()=>setShake(false),470);
          if(!reducerMotion()){setFailedClip(false);setClip('/media/vault-fail.mp4');clearTimeout(clipTimer.current);clipTimer.current=setTimeout(()=>setClip(null),8000);}
          setMessage('The vault is still sealed. Your clues are saved.');
        } else if(!won && next.player?.lastGuessCorrect===true){
          setMessage('Correct answer. The Testnet payout is processing.');
        }
      }
    } catch{setMessage('This action could not be completed. Check the current vault status and try again.');}
    finally{operation.current=false;setBusy('');}
  }
  async function copyInvoice(uri){
    try {await navigator.clipboard.writeText(uri);setMessage('Payment request copied.');}
    catch {setMessage('Copy the full payment request shown below.');}
  }
  const vault=data?.vault, player=data?.player, invoice=data?.invoice, ledger=data?.ledger, available=data?.available||{};
  const anchorReady=readyAnchor(vault?.anchorStatus);
  const restartPaused=hasIssue(vault?.status)||hasIssue(vault?.anchorStatus)||hasIssue(data?.restartStatus);
  const playable=connection==='Connected'&&!!vault&&isOpen(vault.status)&&anchorReady&&!restartPaused;
  const canAsk=playable&&available.inference&&Number(player?.questionsLeft)>0;
  const canGuess=playable&&available.inference&&available.payout&&Number(player?.guessesLeft)>0;
  const canCreate=playable&&available.wallet&&available.payout;
  const openInvoice=invoice&&awaiting(invoice.status);
  const clues=Array.isArray(player?.clues)?player.clues.filter(clue=>category(clue?.answer)):[];
  const used=Math.max(0,Math.min(5,5-Number(player?.questionsLeft||0)));
  const hasPack=clues.length>0||Number(player?.questionsLeft)>0||Number(player?.guessesLeft)>0;
  const fill=Number(vault?.seedZat)>0 ? Math.max(0,Math.min(100,Number(vault.seedZat)*100/(Number(vault.seedZat)+Math.max(0,Number(vault.bountyZat)||0)))) : 0;
  const payoutUrl=explorer(reveal?.payoutTxid);
  const payoutConfirmed=String(reveal?.payoutStatus ?? '').toLowerCase()==='confirmed';
  const validTxid=!txid.trim() || /^[a-f0-9]{64}$/i.test(txid.trim());
  return <div className="site">
    <header className="top shell">
      <a className="logo" href="/" aria-label="20ZEC home"><span aria-hidden="true">Z</span>20ZEC</a>
      <div className="topActions"><span className="pill">ZCASH TESTNET</span><button className="mute" aria-pressed={!mute} onClick={()=>{const next=!mute;muteRef.current=next;setMute(next);muteAudio(next);}}>{mute?'Sound off':'Sound on'}</button></div>
    </header>
    <main className="shell">
      <div className="intro"><div className="eyebrow"><i/> SECTOR 20 · DEDUCTION PROTOCOL</div><h1>The Vault</h1><p>Ask five questions. Follow the clues. Name what the keeper hid.</p></div>
      <div className="game">
        <div className="vaultStack">
        <section className={'hero '+(shake?'shake':'')} aria-label="Current vault">
          <div className="heroBar"><span className="plate">{vault?.id!=null?'VAULT #'+vault.id:'VAULT SYSTEM'}</span><span className="connection"><i className={connection==='Connected'?'online':''}/>{connection}</span></div>
          <div className="doorBackdrop" aria-hidden="true"><div className="door"><b/><span/></div></div>
          {art&&<img className="heroImage" src="/media/20zec-hero-guardian-vault.jpg" onError={()=>setArt(false)} alt="" />}
          {clip&&!failedClip&&<video className="heroVideo" key={clip} src={clip} autoPlay muted playsInline onEnded={()=>setClip(null)} onError={()=>{setFailedClip(true);setClip(null);}} aria-hidden="true"/>}
          <div className="heroTint" aria-hidden="true"/><div className="heroSweep" aria-hidden="true"/><div className="heroSparks" aria-hidden="true"/>
          <div className="heroData">
            <div className="bounty"><span>VAULT BOUNTY</span><strong className={ledgerFlash?'pulse':''}>{money(vault?.bountyZat)}</strong><span>TAZ · TEST FUNDS</span></div>
            <div className="seed"><div><span>Next Vault Seed</span><b>{money(vault?.seedZat)} TAZ</b></div><div role="progressbar" aria-label="Next Vault Seed relative to vault pools" aria-valuenow={Math.round(fill)} className="meter"><span style={{width:fill+'%'}}/></div></div>
            <div className="pins" aria-label="Question Pack progress">
              {Array.from({length:5},(_,i)=>{const answer=hasPack&&i<used?clues.slice(-used)[i]?.answer:null;return <span key={i} className={String(answer||'').toLowerCase()} title={labels[answer]||('Slot '+(i+1))}>{i+1}</span>;})}
              {busy==='Asking keeper'&&<span aria-label="Keeper thinking" className="spinner"/>}
            </div>
          </div>
        </section>
          <form className="panel vaultFinal" onSubmit={event=>{event.preventDefault();if(canGuess&&bounded(guess).trim()&&address.trim())act('guess',{guess:bounded(guess).trim(),address:address.trim()},'Checking answer');}}>
            <GuessBoard value={guess} onChange={setGuess} disabled={!canGuess||!!busy}/>
            <label htmlFor="address">Your shielded Testnet receiving address</label><input id="address" value={address} onChange={e=>setAddress(e.target.value)} placeholder="utest1…" maxLength={800} autoComplete="off" spellCheck="false" disabled={!canGuess||!!busy} required/>
            <button className="secondary guess" disabled={!canGuess||!guess.trim()||!address.trim()||!!busy}>Unlock vault</button>
          </form>
        </div>
        <section className="controls panel" aria-label="Play the vault">
          <div className="panelTop"><div><div className="eyebrow">01 / PLAYER CONSOLE</div><h2>Question Pack</h2></div><span className="tag">5 + 1</span></div>
          {shownCategory(vault?.category)&&anchorReady&&<p className="muted">Category: <strong>{shownCategory(vault.category)}</strong></p>}
          {providerLabel(vault?.generationProvider)&&anchorReady&&<p className="muted">Puzzle generated by {providerLabel(vault.generationProvider)}.</p>}
          <div className="quota"><div><b>{player?.questionsLeft??'—'}</b><span>Questions left</span></div><div><b>{player?.guessesLeft??'—'}</b><span>Final attempts</span></div></div>
          {restartPaused&&<p className="notice vaultPause" role="status">Vault paused for safe recovery after restart. New packs and answers are locked while the operator checks pending Testnet transactions.</p>}
          {!restartPaused&&vault?.status==='payout_pending'&&<p className="notice vaultPause" role="status">The vault is sealed for settlement while the Testnet payout is confirmed.</p>}
          {!restartPaused&&vault&&!anchorReady&&<p className="notice vaultPause" role="status">Waiting for the receiving wallet to confirm the shielded commitment anchor. This vault opens only after confirmation.</p>}
          {!available.inference&&data&&<p className="notice">Overpay inference is not connected.</p>}
          {!available.wallet&&data&&<p className="notice">The Testnet wallet is not connected. No payment can be credited.</p>}
          {available.wallet&&!available.payout&&<p className="notice">Question Packs are paused until Testnet payout is configured.</p>}
          {openInvoice&&<div className="invoice" aria-label="Testnet payment request">
            <small>TESTNET PAYMENT REQUEST · {niceStatus(invoice.status)}</small>
            {validQr(invoice.qr)&&<img alt="Scan this Zcash Testnet payment request" src={invoice.qr}/>}
            <b>{money(invoice.amountZat)} TAZ</b>
            {validUri(invoice.uri)&&<><a className="button secondary" href={invoice.uri}>Open in wallet</a><button type="button" className="secondary" onClick={()=>copyInvoice(invoice.uri)}>Copy request</button><details><summary>View payment URI</summary><code>{invoice.uri}</code></details></>}
            <details><summary>Have a Testnet transaction ID?</summary><label htmlFor="txid">Transaction ID (optional)</label><input id="txid" value={txid} onChange={e=>setTxid(e.target.value)} maxLength={64} pattern="[a-fA-F0-9]{64}" autoComplete="off" spellCheck="false"/></details>
            <button type="button" onClick={()=>act('invoice/check',txid.trim()?{txid:txid.trim()}: {},'Checking payment')} disabled={!!busy||!available.wallet||!validTxid}>Check Testnet payment</button>
          </div>}
          {!openInvoice&&<button type="button" className="pack" disabled={!!busy||!canCreate} onClick={()=>act('invoice',{},'Creating request')}>Get a Question Pack <span aria-hidden="true">↗</span></button>}
          <div className="keeperScene" aria-label="Keeper dialogue">
            {idleArt&&!reducerMotion()&&<video className="keeperIdle" src="/media/20zec-guardian-idle.mp4" autoPlay loop muted playsInline preload="metadata" aria-hidden="true" onError={()=>setIdleArt(false)}/>}
            <span className="keeperVeil" aria-hidden="true"/>
            <div className="keeperCaption"><div className="eyebrow">THE KEEPER</div><p>{busy==='Asking keeper'?'Checking your question…':'Yes, no, or not applicable.'}</p></div>
          </div>
          <form onSubmit={event=>{event.preventDefault();if(canAsk&&question.trim())act('question',{question:question.trim()},'Asking keeper');}}>
            <label htmlFor="question">Ask the keeper</label><div className="formRow"><input id="question" value={question} onChange={e=>setQuestion(e.target.value)} placeholder="Is it something you can hold?" maxLength={350} autoComplete="off" disabled={!canAsk||!!busy} required/><button disabled={!canAsk||!question.trim()||!!busy}>Ask</button></div>
          </form>
          {providerLabel(player?.lastGuessProvider)&&<p className="muted">Last guess checked by {providerLabel(player.lastGuessProvider)}.</p>}
          <p className="feedback" role="status">{busy?busy+'…':message}</p>
        </section>
        <section className="panel notebook">
          <div className="eyebrow">02 / PRIVATE SESSION</div><h2>Clue notebook</h2>
          {clues.length?<ol>{clues.map((clue,i)=><li key={i}><span>{clue.question}{providerLabel(clue.provider)&&<><br/><small>{providerLabel(clue.provider)}</small></>}</span><b className={clue.answer?.toLowerCase()}>{labels[clue.answer]}</b></li>)}</ol>:<p className="muted">Your questions and the keeper’s answers will appear here.</p>}
          <AnchorCard record={vault}/>
          {vault?.commitment&&<details><summary>Current vault commitment</summary><code>{vault.commitment}</code></details>}
        </section>
        <section className="panel ledger">
          <div className="eyebrow">03 / OPEN FOR BUSINESS</div><h2>Live ledger</h2>
          <dl>
            <div><dt>Confirmed incoming</dt><dd>{money(ledger?.receivedZat)} TAZ</dd></div>
            <div><dt><span>50%</span> Vault Bounty</dt><dd>{money(ledger?.bountyZat)} TAZ</dd></div>
            <div><dt><span>30%</span> Next Vault Seed</dt><dd>{money(ledger?.seedZat)} TAZ</dd></div>
            <div><dt><span>20%</span> Operator allocation</dt><dd>{money(ledger?.operatorZat)} TAZ</dd></div>
            <div className="billing"><dt>Overpay billed cost</dt><dd>{usd(ledger?.billedUsdMicros)}</dd></div>
            <div><dt>Reported Overpay tokens</dt><dd>{int(ledger?.totalTokens)}</dd></div>
            {ledger?.projectedMarginUsdMicros!=null&&<div><dt>Operator margin (USD simulation)</dt><dd>{usd(ledger.projectedMarginUsdMicros)}</dd></div>}
          </dl>
          {ledger?.directInferenceUsed&&<p className="muted">Direct OpenAI usage is not included in Overpay’s bill. Overall margin is not shown.</p>}
          <p className="muted">TAZ has no cash value. The 20% test allocation is not revenue. Any USD margin shown is a simulation using the nominal pack price.</p>
        </section>
      </div>
      {reveal&&<section className="panel reveal" aria-label="Last vault reveal"><div className="eyebrow">PROOF OF REVEAL</div><h2>Vault cracked</h2><p>{reveal.vaultId!=null?'Vault #'+reveal.vaultId+' · ':''}<strong>{reveal.secret}</strong></p>
        <p className={proof===false?'notice':'muted'}>{proof===true?'SHA-256 verified in this browser.':proof===false?'Commitment does not match this reveal.':proof===null?'SHA-256 verification needs a secure browser context.':'Verifying SHA-256…'}</p>
        <AnchorCard record={reveal} past/>
        <details><summary>Reveal data</summary><dl><div><dt>Salt</dt><dd><code>{reveal.salt}</code></dd></div><div><dt>Prior commitment</dt><dd><code>{reveal.commitment}</code></dd></div></dl></details>
        {payoutUrl?<a className="button secondary" href={payoutUrl} target="_blank" rel="noopener noreferrer">{payoutConfirmed?'Confirmed Testnet payout':'View Testnet transaction'} ↗</a>:<p className="muted">{reveal.payoutStatus?'Testnet payout: '+niceStatus(reveal.payoutStatus):'No Testnet payout transaction reported yet.'}</p>}
      </section>}
    </main>
    <footer className="shell foot"><span>20ZEC · Zcash Build Weekend</span><span>Testnet only · No real funds</span></footer>
  </div>;
}
createRoot(document.getElementById('app')).render(<App/>);
