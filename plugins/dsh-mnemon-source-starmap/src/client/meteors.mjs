// Screen-space background only. No graph, time-of-recall, camera or DOM inputs.
import {clamp, defaults, METEOR_COUNT, TURN} from './scene.mjs';

export function meteorGap(rng,lo=defaults.meteorMin,hi=defaults.meteorMax) {
  return 1000*(lo+(hi-lo)*rng());
}

export function makeMeteor(rng,w,h,others=[]) {
  // A full crossing is the longest segment parallel to this heading that
  // fits in the viewport. Sample its fraction before choosing the origin.
  const angle=rng()*TURN, ux=Math.cos(angle),uy=Math.sin(angle);
  const fraction=.5+.5*rng();
  const span=fraction/Math.max(Math.abs(ux)/w,Math.abs(uy)/h);
  const dx=ux*span,dy=uy*span;
  // Only spare space can be used for padding. Edge-to-edge shots keep their
  // full length, including on very wide displays and at diagonal headings.
  const spareX=Math.max(0,(w-Math.abs(dx))/2),spareY=Math.max(0,(h-Math.abs(dy))/2);
  const rx=spareX-Math.min(28,spareX*.7),ry=spareY-Math.min(42,spareY*.7);
  // Prefer open sky away from the luminous bulge and nearby trails. Only
  // placement is scored; direction, duration and brightness remain independent.
  let ax=0,ay=0,best=-1;
  for(let i=0;i<12;i++) {
    const mx=w/2+(2*rng()-1)*rx,my=h/2+(2*rng()-1)*ry;
    const t=clamp(((w/2-mx)*ux+(h/2-my)*uy)/span,-.5,.5);
    let room=Math.min(.16,Math.hypot((mx+dx*t)/w-.5,(my+dy*t)/h-.5));
    for(const other of others)room=Math.min(room,Math.hypot((other.ax+other.dx*.5-mx)/w,(other.ay+other.dy*.5-my)/h));
    if(room>best){ax=mx-dx*.5;ay=my-dy*.5;best=room;}
    if(room>=.16)break;
  }
  // Keep long crossings readable without stretching the tail to match.
  return {ax,ay,dx,dy,duration:930+(fraction-.5)*520+rng()*260,tail:(.12+.08*rng())/fraction,
    intensity:.75+.21*rng(),width:clamp(Math.sqrt(Math.min(w,h)/650),.78,1.44)};
}

export function makeShower(rng,w,h,count) {
  const size=Number.isFinite(count)?clamp(Math.round(count),1,METEOR_COUNT):1;
  const shots=[];let delay=0,duration=0;
  for(let i=0;i<size;i++) {
    if(i)delay+=80+140*rng();
    const shot=makeMeteor(rng,w,h,shots);
    shots.push({...shot,delay});duration=Math.max(duration,delay+shot.duration);
  }
  return {shots,duration};
}

// Ignite at the origin, finish the entire crossing at full brightness, then
// extinguish the head and let the tail catch up. Neither fade eats into travel.
export function meteorTrace(shot,progress) {
  const t=clamp(progress,0,1),end=clamp((t-.085)/.69,0,1);
  const afterglow=clamp((1-t)/.225,0,1);
  const start=Math.max(0,end-shot.tail*afterglow);
  const opacity=shot.intensity*clamp(t/.055,0,1)*afterglow**1.2;
  return {x:shot.ax+shot.dx*end,y:shot.ay+shot.dy*end,
    tx:shot.ax+shot.dx*start,ty:shot.ay+shot.dy*start,
    opacity,head:opacity*clamp((.875-t)/.10,0,1)};
}

// Waiting uses no animation frames. The owner can sleep until 'due' and
// cancels that wakeup on hide/unmount. Missed events are never queued.
export function meteorClock(rng=Math.random) {
  let due=null,burst=null,epoch=0,remaining=null;
  let lo=defaults.meteorMin,hi=defaults.meteorMax;
  const idle=()=>({due,burst:null,elapsed:0});
  function reset(){due=null;burst=null;epoch=0;remaining=null;return idle();}
  // A pause is different from switching off. Preserve the gap through drags,
  // reading and visibility changes. Never replay a partially flown meteor.
  function pause(now){
    if(burst)remaining=meteorGap(rng,lo,hi);
    else if(due!==null)remaining=Math.max(300,due-now);
    due=null;burst=null;epoch=0;
    return idle();
  }
  function next(now,w,h,p=defaults,preview=false) {
    if(!p.meteors)return reset();
    // Apply a new interval to the current wait. Count edits only affect the
    // next burst, so dragging a slider can't make a running shower disappear.
    if(lo!==p.meteorMin||hi!==p.meteorMax) {
      lo=p.meteorMin;hi=p.meteorMax;due=null;remaining=null;
    }
    if(burst&&now-epoch>=burst.duration)burst=null;
    if(preview||(!burst&&due!==null&&now>=due)) {
      burst=makeShower(rng,w,h,p.meteorCount);epoch=now;due=null;remaining=null;
    }
    if(burst)return {due:null,burst,elapsed:now-epoch};
    if(due===null){due=now+(remaining??meteorGap(rng,lo,hi));remaining=null;}
    return idle();
  }
  return {next,reset,pause};
}

export function paintShower(g,{burst,elapsed},light) {
  for(const shot of burst.shots) {
    const progress=(elapsed-shot.delay)/shot.duration;
    if(progress>0&&progress<1)paintMeteor(g,shot,progress,light);
  }
}
function paintMeteor(g,shot,progress,light) {
  const {x,y,tx,ty,opacity,head}=meteorTrace(shot,progress);
  if(opacity<.004)return;
  const length=Math.hypot(x-tx,y-ty), width=shot.width;
  g.save();g.translate(x,y);
  g.globalCompositeOperation='lighter';
  if(length>.01){g.rotate(Math.atan2(y-ty,x-tx));paintTrail(g,length,width,opacity);}
  const r=width*23;g.globalAlpha=head;g.drawImage(light,-r,-r,2*r,2*r);
  g.restore();
}
function paintTrail(g,length,width,opacity) {
  const ink=g.createLinearGradient(-length,0,0,0);
  ink.addColorStop(0,'#5487fa00');ink.addColorStop(.42,'#659bfc3d');
  ink.addColorStop(.78,'#90caffb8');ink.addColorStop(.976,'#cbebffef');ink.addColorStop(1,'#fffaf3');
  g.fillStyle=ink;
  for(const [spread,a] of [[5,.053],[2.2,.123],[.72,.91]]) {
    const reach=spread*width;g.globalAlpha=a*opacity;
    g.beginPath();g.moveTo(-length,0);g.lineTo(0,-reach);g.lineTo(0,reach);g.closePath();g.fill();
  }
}
