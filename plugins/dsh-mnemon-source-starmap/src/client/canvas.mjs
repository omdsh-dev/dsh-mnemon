// Only real memories enter the spatial hit index. The distant field and the
// resolved M101 plate are separate emission layers, not selectable records.
import {COLORS, TURN, PULSE_MS, TYPES, clamp, measureActivity, visibleEdges, clusterAngle, DISK_RATE} from './scene.mjs';
import {createOptics, drawSky, diskCamera, projectToDisk, fieldDensity} from './optics.mjs';
import {createHorizon, horizonRadius} from './horizon.mjs';
import {meteorClock, paintShower} from './meteors.mjs';
import {cloudLayout, cloudCamera, projectCloud, cable, tourPose, focusNode, flightPose} from './universe.mjs';
import {makeField, gpuField, paintSoftField} from './lightfield.mjs';

export function starRadius(short,weight) {
  return clamp((short/630)**.48,.88,1.43)*(2.55+3.1*((weight-1)/4)**1.6);
}
export function positionOnDisk(group,t,out={}) {
  const delta=clusterAngle(group,t)-group.angle-t*DISK_RATE;
  const angle=group.angle+delta;
  return Object.assign(out,{x:Math.cos(angle)*group.orbit,y:Math.sin(angle)*group.orbit,
    z:group.z,c:Math.cos(delta),s:Math.sin(delta)});
}
export function targetOffset(w,h) {
  return w<=720?{x:0,y:-h*.225}:{x:-164,y:0};
}
export function isTap(start,end) {
  return !start.pan&&!start.moved&&Math.hypot(end.x-start.x,end.y-start.y)<4;
}
// Zoom never changes the rotation clock. Ignore trackpad jitter, not a
// deliberate move to another star. No delayed callback can unpause a reader.
export function zoomPose(zoom,panX,panY,k,x,y){
  const next=clamp(zoom*k,.36,6);
  return {zoom:next,panX:x-(x-panX)*next/zoom,panY:y-(y-panY)*next/zoom,freezeUntil:0};
}
export function zoomHoverGuard(anchor,pt,now){
  return !!anchor&&now-anchor.at<260&&Math.hypot(pt.x-anchor.x,pt.y-anchor.y)<6;
}
export function mapMotion(state,drag,hover,goal,fly){
  const {p,paused,reduced,selection,matching,panel}=state;
  return (p.spin||p.drift)&&!paused&&!reduced&&!drag&&!hover&&!selection&&!matching&&!goal&&!fly&&!panel;
}
export function createStarCanvas(canvas,onPick,onHover,onZoom,onLinkCount,onMissingPlate,backdrop,surface,onRenderer) {
  const g=canvas.getContext('2d'),sky=backdrop.getContext('2d',{alpha:false}),bg=document.createElement('canvas');
  let w=0,h=0,dpr=1,frame=0,t=0,last=0,dirty=true,live=true,disposed=false;
  let state,panX=0,panY=0,yaw=0,pitch=0,zoom=1,hover=null,drag=null,goal=null,edgeList=[],edgeKey=null;
  const grid=new Map(),coords=[],batches=Array.from({length:12},()=>[]);
  const optics=createOptics(wake),horizon=createHorizon(wake,()=>onMissingPlate?.('lensFailed'));
  let turn=0,flowTime=0;
  let gpu,atlas,field,lastScene,lastMode,lastKind,renderPath='',time=0,travel=0,runLevel=0;
  let speedX=0,speedY=0,reportZoom=100,fly=null,returnView=null;
  let tourAmount=0,tourLast=null;
  function rendererName(next){if(renderPath!==next){renderPath=next;onRenderer(next);}}
  function publishZoom(){const z=Math.round(zoom*100);if(z!==reportZoom){reportZoom=z;onZoom(z);}}
  function breakFlight(){speedX=speedY=0;fly=goal=null;returnView=null;}
  // Transfer the current tour camera to manual control before testing a click,
  // so a star under the pointer stays put even halfway through a fly-by.
  function takeCamera(){
    if(!tourLast)return;
    const {x,y,z}=tourLast;panX=x;panY=y;zoom=z;travel=tourAmount=0;tourLast=null;publishZoom();
  }
  const weather=meteorClock();
  let wakeTimer=0,preview=false;
  function stopMeteors(reset=false){
    clearTimeout(wakeTimer);wakeTimer=0;preview=false;
    if(reset)weather.reset();else weather.pause(performance.now());
  }
  let reported=false;
  let freezeUntil=0,wheelAnchor=null;
  function wake() {
    dirty=true;
    if(!frame&&!disposed&&!document.hidden&&live) frame=requestAnimationFrame(draw);
  }
  function resize() {
    const rect=canvas.getBoundingClientRect();
    const ratio=Math.min(clamp(window.devicePixelRatio||1,1,2),Math.sqrt(8400000/Math.max(rect.width*rect.height,1)));
    if(!rect.width||!rect.height || w===rect.width&&h===rect.height&&dpr===ratio) return;
    if(returnView){returnView.panX*=rect.width/(w||rect.width);returnView.panY*=rect.height/(h||rect.height);}
    panX*=rect.width/(w||rect.width);panY*=rect.height/(h||rect.height);
    w=rect.width;h=rect.height;dpr=ratio;
    backdrop.width=canvas.width=bg.width=Math.round(w*dpr);backdrop.height=canvas.height=bg.height=Math.round(h*dpr);
    g.setTransform(dpr,0,0,dpr,0,0);
    sky.setTransform(dpr,0,0,dpr,0,0);
    g.imageSmoothingQuality='medium';drawSky(bg,w,h,dpr);
    fly=null;stopMeteors();clearHover();if(state?.selection)goal=state.selection;
    wake();
  }
  function viewZoom(k,x=w/2,y=h/2) {
    takeCamera();clearHover();breakFlight();
    ({zoom,panX,panY,freezeUntil}=zoomPose(zoom,panX,panY,k,x-w/2,y-h/2));
    publishZoom();wake();
  }
  function home() {
    breakFlight();tourLast=null;panX=panY=yaw=pitch=travel=tourAmount=t=turn=0;zoom=1;publishZoom();clearHover();wake();
  }
  function aim(k){
    takeCamera();
    speedX=speedY=0;fly=null;goal=k;
    if(k&&!returnView)returnView={zoom,panX,panY};
    if(!k&&returnView){fly={back:true,...returnView};returnView=null;}
    clearHover();wake();
  }
  function point(e) { const box=canvas.getBoundingClientRect();return {x:e.clientX-box.left,y:e.clientY-box.top}; }
  function pick({x,y}) {
    let best=null,d=15*15;
    for(let dx=-1;dx<=1;++dx) for(let dy=-1;dy<=1;++dy) {
      const cell=grid.get((Math.floor(x/28)+dx)*10000+Math.floor(y/28)+dy);
      if(cell) for(const p of cell) {
        const dist=(p.x-x)**2+(p.y-y)**2;
        if(dist<d){best=p;d=dist;}
      }
    }
    return best;
  }
  function clearHover() {
    if(hover!==null) {hover=null;onHover(null);canvas.style.cursor='grab';wake();}
  }
  function move(e) {
    const pt=point(e);
    if(drag && drag.id===e.pointerId) {
      const dx=pt.x-drag.x,dy=pt.y-drag.y;
      if(!drag.moved && Math.hypot(dx,dy)<4) return;
      drag.moved=true;clearHover();goal=fly=returnView=null;canvas.style.cursor='grabbing';
      if(drag.pan||state.p.flat) {panX=drag.panX+dx;panY=drag.panY+dy;}
      else {
        const disk=state.p.mode==='galaxy',tilt=disk?diskCamera(w,h,0,0,0,false).tilt:1.42;
        const nextYaw=drag.yaw+dx*.005, nextPitch=clamp(drag.pitch+dy*.004,-tilt,disk?1.35-tilt:1.42);
        const delta=Math.max(10,e.timeStamp-drag.at)*.001;
        speedX=clamp((nextYaw-yaw)/delta,-1.55,1.55);speedY=clamp((nextPitch-pitch)/delta,-1,1);
        yaw=nextYaw;pitch=nextPitch;drag.at=e.timeStamp;
      }
      wake();return;
    }
    if(drag || fly || goal || e.pointerType==='touch')return;
    if(zoomHoverGuard(wheelAnchor,pt,performance.now()))return;
    wheelAnchor=null;
    const found=pick(pt);
    if(!found) { clearHover();return; }
    if(hover!==found.node.key) {
      takeCamera();speedX=speedY=0;
      hover=found.node.key;canvas.style.cursor='pointer';
      onHover({key:hover,x:found.x,y:found.y,width:w,height:h});wake();
    }
  }
  function down(e){
    if(drag || !state || e.button>2) return;
    wheelAnchor=null;
    takeCamera();speedX=speedY=0;
    canvas.focus({preventScroll:true});canvas.setPointerCapture(e.pointerId);
    drag={id:e.pointerId,at:e.timeStamp,...point(e),pan:e.shiftKey||e.button!==0,panX,panY,yaw,pitch,moved:false};
    wake();
  }
  function up(e) {
    if(!drag || drag.id!==e.pointerId)return;
    const end=point(e),old=drag;drag=null;
    if(canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    canvas.style.cursor='grab';clearHover();
    if(e.type==='pointerup'&&isTap(old,end)) {
      const k=pick(end)?.node.key||null;aim(k);onPick(k);
    }
    if(e.type!=='pointerup'||e.timeStamp-old.at>80||state.reduced)speedX=speedY=0;
    if(old.moved) freezeUntil=performance.now()+1500;
    wake();
  }
  function wheel(e) {
    e.preventDefault();if(!e.deltaY)return;
    const v=point(e);wheelAnchor={...v,at:performance.now()};
    viewZoom(Math.exp(-clamp(e.deltaY*(e.deltaMode?16:1),-200,200)*.00165),v.x,v.y);
  }
  function key(e) {
    if(!state)return;
    const keys=['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','+','=','-','0','Home','Enter'];
    if(!keys.includes(e.key) || e.altKey||e.metaKey||e.ctrlKey)return;
    e.preventDefault();e.stopPropagation();
    if(e.key==='0'||e.key==='Home')home();
    else if(e.key==='+'||e.key==='='||e.key==='-')viewZoom(e.key==='-'?.8:1.25);
    else if(e.key==='Enter') {
      const k=state.selection||hover||state.matches?.[0]?.key||null;
      aim(k);onPick(k);
    }
    else {
      const items=state.matches||[];
      const delta=e.key==='ArrowRight'||e.key==='ArrowDown'?1:-1;
      if(items.length){const index=items.findIndex(n=>n.key===state.selection);const n=items[index<0?0:(index+delta+items.length)%items.length];aim(n.key);onPick(n.key);}
    }
  }
  function draw(now) {
    frame=0;if(!state||!live||!w||!h||document.hidden||disposed)return;
    const {scene,p,selection,kind,matching,hits,tr,reduced,running,births,immersive,quiet}=state;
    const disk=p.mode==='galaxy',neural=p.mode==='neural',lens=p.core==='lens',blackHole=lens||p.core==='blackHole';
    const dt=clamp((now-last)*.001,0,.07),clock=Date.now();
    const inertial=!drag&&!reduced&&!hover&&!goal&&!fly&&Math.abs(speedX)+Math.abs(speedY)>.01;
    const canMove=mapMotion(state,drag,hover,goal,fly);
    const moving=canMove&&now>=freezeUntil;
    const pulsing=p.pulse&&[...hits].some(([key,at])=>clock-at>=0&&clock-at<PULSE_MS&&(kind===null||scene.byKey.get(key)?.kind===kind));
    const event=reduced||!p.meteors ? weather.reset() : matching||selection||drag ? weather.pause(now) : weather.next(now,w,h,p,preview);
    preview=false;
    const newGlow=births?.keys.size&&clock-births.at<3800;
    const animate=!!(event.burst||moving||tourAmount>0||!reduced&&(pulsing||newGlow||inertial||(!disk||blackHole)&&(running||runLevel>.01))||goal||fly);
    if(!dirty&&animate&&dt<1/(scene.nodes.length>1250?35:event.burst||goal||fly||inertial?65:43)){
      frame=requestAnimationFrame(draw);return;
    }
    clearTimeout(wakeTimer);wakeTimer=0;
    last=now;dirty=false;
    if(moving&&p.spin)t+=dt;
    if(moving&&p.drift)turn=(turn+dt*TURN/(60*p.minutes))%TURN;
    if(moving&&blackHole)flowTime+=dt;
    if(!reduced&&(moving||running||pulsing||newGlow))time+=dt;
    runLevel+=((running?1:0)-runLevel)*(reduced?1:1-Math.exp(-dt*4));
    if(inertial){
      yaw+=speedX*dt;pitch=clamp(pitch+speedY*dt,-1.42,1.42);
      const friction=Math.exp(-dt*6);speedX*=friction;speedY*=friction;
    }
    if(disk&&optics.failed&&!reported){reported=true;onMissingPlate?.();}
    if(lastScene!==scene||lastMode!==p.mode){
      atlas=disk?null:cloudLayout(scene,p.mode);lastScene=scene;lastMode=p.mode;field=null;
    }
    if(!disk&&(!field||lastKind!==kind)){
      field=makeField(scene,atlas,kind);lastKind=kind;
      if(gpu===undefined)gpu=gpuField(surface,wake);
    }
    const short=Math.min(h,w),density=fieldDensity(w,h,scene.nodes.length);
    const camera=disk?diskCamera:cloudCamera;
    const cruising=!!(moving&&p.spin&&immersive&&quiet&&scene.nodes.length);
    if(cruising){travel+=dt;tourAmount=Math.min(1,tourAmount+dt*.68);}
    else tourAmount=reduced?0:Math.max(0,tourAmount-dt*1.18);
    const baseCam=camera(w,h,t,yaw,pitch,p.flat,1,turn);
    let tour={x:0,y:0,zoom:1};
    if(tourAmount>0){
      if(!disk)tour=tourPose(atlas,scene,kind,travel,baseCam);
      else {
        const route=kind===null?scene.clusters:scene.clusters.filter(g=>g.nodes.some(n=>n.kind===kind));
        const j=Math.floor(travel/16),group=route[j%route.length];
        if(group){const site=positionOnDisk(group,t),a=projectToDisk(baseCam,site.x,site.y,site.z),s=Math.sin(travel*Math.PI/16)**2;
          tour={x:-a.x*s*.83,y:-a.y*s*.83,zoom:1+.78*s};}
      }
    }
    if(goal&&!fly){
      const n=scene.byKey.get(goal);
      if(!n)goal=null;
      else{
        const close=Math.max(zoom,Math.min(2.5,1.48+Math.log10(1+scene.nodes.length)*.22));
        const target=targetOffset(w,h);let point;
        if(disk){const {x,y,z,c,s}=positionOnDisk(n.group,t);point=projectToDisk(baseCam,x+n.u*c-n.v*s,y+n.v*c+n.u*s,p.flat?0:z+n.w);}
        else point=projectCloud(baseCam,atlas.pos[n.i]);
        fly={zoom:close,panX:target.x-point.x*close,panY:target.y-point.y*close};
      }
    }
    if(fly){
      if(fly.start===undefined)Object.assign(fly,{start:now,from:{panX,panY,zoom}});
      const pose=flightPose(fly.from,fly,now-fly.start,reduced);
      ({zoom,panX,panY}=pose);publishZoom();if(pose.done)fly=goal=null;
    }
    const mix=tourAmount*tourAmount*(3-2*tourAmount);
    const mag=zoom+(tour.zoom-zoom)*mix;
    const cam=camera(w,h,t,yaw,pitch,p.flat,mag,turn);
    const centerX=w/2,centerY=h/2;
    const focus=focusNode(scene,selection,hover);
    if(!edgeKey||edgeKey.p!==p||edgeKey.focus!==focus||edgeKey.scene!==scene||edgeKey.kind!==kind) {
      edgeList=visibleEdges(scene,p,focus,kind);edgeKey={p,focus,scene,kind};
      onLinkCount(edgeList.length);
    }
    const adjacent=new Set();
    if(focus) for(const e of edgeList){
      if(e.a===focus)adjacent.add(e.b);else if(e.b===focus)adjacent.add(e.a);
    }
    const groupCenters=[],local={};
    for(const [j,group] of scene.clusters.entries()) {
      const {x,y,z,c,s}=disk?positionOnDisk(group,t,local):atlas.sites[j];
      if(p.labels)groupCenters.push(disk?projectToDisk(cam,x,y,z):projectCloud(cam,atlas.sites[j]));
      for(const n of group.nodes) {
        const pt=coords[n.i]??(coords[n.i]={});
        pt.node=n;
        if(disk)projectToDisk(cam,x+n.u*c-n.v*s,y+n.v*c+n.u*s,p.flat?0:z+n.w,pt);
        else projectCloud(cam,atlas.pos[n.i],pt);
        const emphasis=scene.nodes.length<22?1.18:1;
        pt.rad=starRadius(short,n.weight)*(disk?1+pt.z*.14:pt.depth*.90)*Math.pow(mag,.35)*density*emphasis;
        pt.at=hits.get(n.key)||0;
        pt.hot=p.pulse&&pt.at>0&&clock>=pt.at&&clock-pt.at<PULSE_MS;
        pt.born=!!(newGlow&&births.keys.has(n.key));
        pt.dim=!!(matching&&!matching.has(n.key)||focus&&focus!==n&&!adjacent.has(n));
        pt.alpha=(.27+.73*measureActivity(n,pt.at,clock))*(pt.dim?.18:1);
        pt.show=kind===null || n.kind===kind;
      }
    }
    const cx=centerX+panX*(1-mix)+tour.x*tour.zoom*mix,cy=centerY+panY*(1-mix)+tour.y*tour.zoom*mix;
    tourLast=tourAmount>0?{x:cx-centerX,y:cy-centerY,z:mag}:null;
    grid.clear();const visible=[];
    for(const n of scene.nodes) {
      const v=coords[n.i];v.x+=cx;v.y+=cy;
      if(!v.show||v.x< -24||v.x>w+24||v.y< -24||v.y>h+24) continue;
      const k=Math.floor(v.x/28)*10000+Math.floor(v.y/28);
      let row=grid.get(k);if(!row)grid.set(k,row=[]);row.push(v);visible.push(v);
    }
    g.clearRect(0,0,w,h);g.globalAlpha=1;
    sky.globalAlpha=1;sky.drawImage(bg,0,0,w,h);
    const pulse=pulsing?1:newGlow?.77:runLevel*.55;
    if(disk){
      gpu?.hide();rendererName('galaxy');optics.paintDisk(sky,cam,cx,cy,t,p,focus,matching,pulsing);
    }else{
      const energy=p.exposure*.01*(matching?.31:focus?.46:1);
      const layer={cam,w,h,dpr,cx,cy,visible,focus,matching,energy,clockTime:time,pulse,dust:p.dust,blackHole};
      if(!blackHole)optics.paintHeart(sky,cx,cy,cam.scale,time,pulse,energy,!!(focus||matching));
      if(gpu?.render(field,atlas,layer))rendererName('gpu');
      else {rendererName('soft');paintSoftField(sky,field,layer,optics);}
    }
    if(p.dust)optics.paintForeground(sky,w,h,panX,panY,yaw,pitch,t);
    // Normal compositing above both dust layers keeps the shadow truly dark.
    // All interactive memories, links and recall signals remain in front.
    if(blackHole){
      const r=horizonRadius(cam.scale,short,mag)*(lens?1.35:1);
      if(cx>-6*r&&cx<w+6*r&&cy>-6*r&&cy<h+6*r){
        horizon.paint(g,cx,cy,r,cam,flowTime,pulse,p.exposure*.01,!!(focus||matching),lens,dpr);
      }
    }
    if(event.burst)paintShower(g,event,optics.comet);
    for(const list of batches)list.length=0;
    for(const e of edgeList) {
      const a=coords[e.a.i],b=coords[e.b.i];
      if(!a.show||!b.show || (a.x<0&&b.x<0)||(a.y<0&&b.y<0)||(a.x>w&&b.x>w)||(a.y>h&&b.y>h))continue;
      const lit=focus&&(e.a===focus||e.b===focus),muted=focus&&!lit || matching&&a.dim&&b.dim;
      const length=Math.hypot(a.x-b.x,a.y-b.y)/cam.scale;
      const bucket=lit?5:muted?0:1+Math.round(e.score*3/(1+length*.85));
      batches[bucket+(e.type==='topic'?6:0)].push(e);
    }
    for(const [i,list] of batches.entries()) {
      if(!list.length)continue;
      const level=i%6;
      g.strokeStyle=level===5?'#e4f6ff':i>=6?'#abccf1':'#c9dcfb';
      const attenuation=level===5?1:clamp(Math.sqrt(w*h/(Math.max(1,edgeList.length)*1100)),.15,1);
      g.globalAlpha=clamp([.036,.15,.22,.32,.46,.99][level]*p.alpha*.01*attenuation*(neural?1.52:disk?1:.86),0,1);
      g.lineWidth=level===5?1.15:neural?.68+level*.096:.47+level*.078;
      g.setLineDash(i>=6?[2.1,4.1]:[]);g.beginPath();
      for(const {a,b} of list) {
        const l=coords[a.i],r=coords[b.i],ctrl=cable(l,r,a.seed^b.seed,p.mode,level===5);
        if(level===5){
          const gradient=g.createLinearGradient(l.x,l.y,r.x,r.y);
          gradient.addColorStop(0,COLORS[a.kind]);gradient.addColorStop(.43,'#e6f8ff');gradient.addColorStop(1,COLORS[b.kind]);
          g.strokeStyle=gradient;g.beginPath();
        }
        g.moveTo(l.x,l.y);
        if(disk&&level!==5)g.lineTo(r.x,r.y);else g.quadraticCurveTo(ctrl.x,ctrl.y,r.x,r.y);
        if(level===5){
          g.stroke();g.save();g.lineWidth=4.3;g.globalAlpha*=.13;g.stroke();g.restore();
        }
      }
      if(level!==5)g.stroke();
    }
    g.setLineDash([]);
    // Only a genuine recent hit moves a point, from the memory to the core.
    // With lines disabled the pulse stays around its star; no path is drawn.
    if(pulsing)for(const pt of visible) if(pt.hot) {
      const f=(clock-pt.at)/PULSE_MS, phase=(f*3)%1;
      g.globalAlpha=(1-f)*.87;g.strokeStyle=COLORS[pt.node.kind];g.lineWidth=1.2;
      g.beginPath();g.arc(pt.x,pt.y,pt.rad+7+(reduced?0:phase*13),0,TURN);g.stroke();
      if(!reduced&&p.lines!=='off'&&(p.lines==='all'||focus===pt.node)) {
        for(let j=9;j>=0;j--) {
          const u=clamp(phase-.008*j,0,1);
          g.fillStyle=j?'#8fcdff':'#ffffff';g.globalAlpha=(1-j/10)*(1-f*.68);
          g.beginPath();g.arc(pt.x+(cx-pt.x)*u,pt.y+(cy-pt.y)*u,2.1-j*.15,0,TURN);g.fill();
        }
      }
    }
    visible.sort((a,b)=>a.z-b.z);
    // The coloured corona is broader than the white stellar core. Draw these
    // with normal compositing, not additive blending, to keep all six hues.
    for(const pt of visible) {
      const {x,y,node:n}=pt,accent=pt.hot||pt.born||focus===n||selection===n.key||matching?.has(n.key);
      const r=pt.rad*(accent?1.32:1),extent=r*12;
      const src=n.weight>=4||accent||scene.nodes.length<32?optics.gem:optics.pin;
      g.globalAlpha=accent?1:pt.alpha*(.97+.03*Math.sin(n.seed%97+t*1.1));
      g.drawImage(src[n.kind],x-extent,y-extent,extent*2,extent*2);
      if(pt.dim&&!accent)continue;
      g.globalAlpha=accent?1:Math.min(1,pt.alpha*1.14);
      g.fillStyle='#fffdf7';g.beginPath();g.arc(x,y,Math.max(.55,r*.34),0,TURN);g.fill();
      if(pt.born){
        const age=clamp((clock-births.at)/3800,0,1);
        g.globalAlpha=reduced?.85:(1-age)**.75;
        g.lineWidth=1.2;g.strokeStyle=COLORS[n.kind];
        g.beginPath();g.arc(x,y,r+(reduced?7:24*(1-age)),0,TURN);g.stroke();
      }
    }
    for(const pt of visible) if(focus===pt.node) {
      const r=pt.rad*1.4+7;g.strokeStyle=COLORS[pt.node.kind];g.lineWidth=1.25;g.globalAlpha=.97;
      for(let j=0;j<4;j++){const ang=j*Math.PI/2;g.beginPath();g.arc(pt.x,pt.y,r,ang-.44,ang+.44);g.stroke();}
    }
    if(p.labels&&scene.nodes.length&&!focus&&!matching&&!quiet) {
      const used=[];g.font='12px system-ui, sans-serif';g.textBaseline='middle';
      for(const [i,group] of scene.clusters.entries()) {
        if(used.length>=(w<510?3:6) || i>=64)break;
        if(!group.nodes.some(n=>coords[n.i].show)) continue;
        const c=groupCenters[i],str=group.label?group.label.slice(0,14):tr(TYPES[group.kind]);
        if(used.some(u=>u.str===str))continue;
        const px=c.x+cx, py=c.y+cy;
        const size=g.measureText(str).width;
        const x=px-size*.5, y=py+(c.y>0?1:-1)*(19+group.radius*cam.scale*.56*(group.nodes.length>1?1:0));
        if(x<9||x+size>w-9||y<31||y>h-31||used.some(u=>Math.abs(y-u.y)<20&&x+size>u.x-12&&x<u.x+u.size+12))continue;
        if(visible.some(v=>v.x>x-8&&v.x<x+size+8&&Math.abs(v.y-y)<11))continue;
        used.push({x,y,size,str});g.globalAlpha=.88;g.strokeStyle='#050a17';g.lineWidth=3;
        g.strokeText(str,x,y);g.fillStyle='#d7e6f9';g.fillText(str,x,y);
      }
    }
    // At close range, identify only a few unobstructed stars. Explicitly
    // hide text in an unattended tour; it may be visible to bystanders.
    if(!immersive&&!state.panel&&!hover&&(focus||matching||mag>1.72)){
      const ranked=visible.filter(v=>!v.dim&&(focus?focus===v.node||adjacent.has(v.node):matching?matching.has(v.node):p.labels));
      ranked.sort((a,b)=>Number(b.node===focus)-Number(a.node===focus)||b.node.weight-a.node.weight||b.z-a.z);
      const boxes=[];g.font='12px system-ui, sans-serif';g.textBaseline='middle';
      for(const a of ranked.slice(0,36)){
        if(boxes.length>=(w<600?3:7))break;
        const title=Array.from(a.node.title).slice(0,12).join('')+(Array.from(a.node.title).length>12?'…':'');
        const size=g.measureText(title).width,x=a.x-size/2,y=a.y-18-a.rad;
        if(x<10||x+size>w-(selection&&w>720?337:10)||y<35||y>h-(selection&&w<=720?h*.51:34))continue;
        if(boxes.some(b=>Math.abs(y-b.y)<21&&x+size>b.x-14&&b.x+b.size>x-14))continue;
        boxes.push({x,y,size});g.globalAlpha=focus===a.node?1:.83;g.strokeStyle='#02050c';g.lineWidth=3;
        g.strokeText(title,x,y);g.fillStyle=focus===a.node?'#ffffff':'#d1e2f5';g.fillText(title,x,y);
      }
    }
    g.globalAlpha=1;
    if(animate || dirty) {if(!frame)frame=requestAnimationFrame(draw);}
    else {
      const due=Math.min(event.due??Infinity,canMove?freezeUntil:Infinity,newGlow?now+3801-(clock-births.at):Infinity);
      if(Number.isFinite(due))wakeTimer=setTimeout(wake,Math.max(16,due-performance.now()));
    }
  }
  const vis=()=>{
    if(document.hidden||!live){cancelAnimationFrame(frame);frame=0;stopMeteors();return;}
    last=performance.now();resize();wake();
  };
  const ro=new ResizeObserver(resize);ro.observe(canvas);
  const io=new IntersectionObserver(([entry])=>{live=entry.isIntersecting;vis();});io.observe(canvas);
  const handlers={pointerdown:down,pointermove:move,pointerup:up,pointercancel:up,lostpointercapture:up,pointerleave:clearHover,
    contextmenu:e=>e.preventDefault(),wheel,keydown:key};
  for(const [name,fn] of Object.entries(handlers))canvas.addEventListener(name,fn,{passive:false});
  document.addEventListener('visibilitychange',vis);resize();
  return {
    update(next){
      const changed=!!state&&(state.p.mode!==next.p.mode||state.p.flat!==next.p.flat);
      if(changed)home();
      if(state?.scene!==next.scene||state?.kind!==next.kind||next.panel||next.quiet)clearHover();
      if(!next.selection){if(state?.selection&&!fly?.back)aim(null);goal=null;}
      else if(changed||state?.scene!==next.scene||state?.selection!==next.selection)aim(next.selection);
      if(next.reduced)speedX=speedY=0;
      if(!next.p.meteors||next.reduced)stopMeteors(true);
      else if(next.selection||next.matching)stopMeteors();
      state=next;wake();
    },
    previewMeteor(){if(state?.p.meteors&&!state.reduced){preview=true;wake();}},
    home,zoom:viewZoom,center:aim,
    dispose(){disposed=true;stopMeteors(true);cancelAnimationFrame(frame);ro.disconnect();io.disconnect();document.removeEventListener('visibilitychange',vis);
      for(const [n,f] of Object.entries(handlers))canvas.removeEventListener(n,f);
      gpu?.dispose();horizon.dispose();optics.dispose();bg.width=bg.height=1;grid.clear();coords.length=0;state=atlas=field=lastScene=null;
    }
  };
}
