const pattern = {
  tap: [[175,.06,0],[265,.09,.05]], yes: [[392,.19,0],[523,.21,.08],[784,.32,.18]], no: [[112,.16,0],[75,.15,.06]],
  credit: [[280,.07,0],[400,.09,.08],[560,.12,.17]], miss: [[95,.3,0],[58,.3,.1]],
  win: [[196,.55,0],[294,.6,.12],[392,.7,.22],[587,.85,.36]],
};
let ctx, room;
export function muteAudio(muted) {
  if (muted) { if (room) room.gain.setTargetAtTime(0,ctx.currentTime,.12); return; }
  const Engine=window.AudioContext || window.webkitAudioContext;
  if (!Engine) return;
  if (!ctx) {
    ctx=new Engine();
    room=ctx.createGain(); room.gain.value=0; room.connect(ctx.destination);
    for (const frequency of [43,67]) {
      const oscillator=ctx.createOscillator(); oscillator.type='sine'; oscillator.frequency.value=frequency; oscillator.connect(room); oscillator.start();
    }
  }
  ctx.resume().catch(()=>{});
  room.gain.setTargetAtTime(.009,ctx.currentTime,.3);
}
export function sound(name, muted) {
  if (muted || !ctx || ctx.state!=='running') return;
  for (const [freq,length,offset] of pattern[name] || []) {
    const o=ctx.createOscillator(), v=ctx.createGain(), start=ctx.currentTime+offset;
    o.type='sine'; o.frequency.value=freq;
    v.gain.setValueAtTime(.001,start); v.gain.exponentialRampToValueAtTime(.08,start+.012); v.gain.exponentialRampToValueAtTime(.001,start+length);
    o.connect(v).connect(ctx.destination); o.start(start); o.stop(start+length+.01); o.onended=()=>{o.disconnect();v.disconnect();};
  }
}
