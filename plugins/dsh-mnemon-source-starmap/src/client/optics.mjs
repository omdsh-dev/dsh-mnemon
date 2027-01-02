// The plate, the off-plane stars and the memory nodes all share one camera.
// Pixel coordinates are in CSS pixels. The canvas DPR transform is applied once.
import {TURN, DISK_RATE, armSite, clamp, rand, COLORS} from './scene.mjs';

export function diskCamera(w,h,t,yaw,pitch,flat,zoom=1,turn=0) {
  const axis=flat?0:-.245;
  const rest=Math.acos(clamp(.875*h/w,.29,.93));
  const tilt=flat?0:clamp(rest+pitch,0,1.35);
  const phase=1.905+(flat?0:yaw)+t*DISK_RATE+turn;
  const ca=Math.cos(axis),sa=Math.sin(axis),ct=Math.cos(tilt),st=Math.sin(tilt);
  const cp=Math.cos(phase),sp=Math.sin(phase);
  // Orthographic long lens: preserve the exact dust-lane registration. Tilt
  // vertically to look down at the disk; rotate horizontally about its pole.
  const halfW=Math.max(18,w/2-Math.min(22,w*.06));
  const halfH=Math.max(18,h/2-Math.min(32,h*.093));
  const sx=.91*Math.hypot(ca,sa*ct)+.046*Math.abs(sa*st);
  const sy=.91*Math.hypot(sa,ca*ct)+.054*Math.abs(ca*st);
  const unit=Math.max(1,Math.min(halfW/sx,halfH/sy));
  const scale=unit*zoom;
  return {phase,tilt,rest:flat?0:rest,axis,unit,scale,
    a:scale*(ca*cp-sa*ct*sp), b:scale*(sa*cp+ca*ct*sp),
    c:scale*(-ca*sp-sa*ct*cp), d:scale*(-sa*sp+ca*ct*cp),
    zx:scale*sa*st, zy:-scale*ca*st,
    dx:st*sp,dy:st*cp,dz:ct};
}
export function projectToDisk(cam,x,y,z,out={}) {
  out.x=cam.a*x+cam.c*y+cam.zx*z;
  out.y=cam.b*x+cam.d*y+cam.zy*z;
  out.z=cam.dx*x+cam.dy*y+cam.dz*z;
  return out;
}
export function fieldDensity(w,h,count) {
  return clamp(Math.sqrt((w*h)/(Math.max(count,1)*1130)),.33,1);
}
export function exposureFor(percent,focused,searching) {
  return clamp(percent*.01,0,1)*(searching?.42:focused?.61:1);
}
function surface(size) {
  const c=document.createElement('canvas');c.width=c.height=size;return c;
}
function flare(color,spikes) {
  // A continuous stellar point-spread function, with short tapered diffraction
  // rays only on a small minority of stars. No hard disks or plus-sign strokes.
  const side=192, tile=surface(side), g=tile.getContext('2d');
  const buf=g.createImageData(side,side), pixels=buf.data;
  const rgb=[1,3,5].map(k=>parseInt(color.slice(k,k+2),16));
  for(let j=0,i=0;j<side;j++)for(let k=0;k<side;k++,i+=4){
    const x=(k+.5-side*.5)/8, y=(j+.5-side*.5)/8;
    const q=x*x+y*y, r=Math.sqrt(q);
    const fade=clamp((12-r)*.28,0,1);
    const ray=spikes? Math.exp(-Math.min(Math.abs(x),Math.abs(y))*(3.2+.34*r))*Math.exp(-r*.285):0;
    const alpha=1.14*Math.exp(-q*.92)+.45*Math.exp(-r*.61)+.119*Math.exp(-q*.031)+ray*1.04;
    const white=.98*Math.exp(-q*3.5)+.13*ray;
    for(let c=0;c<3;c++)pixels[i+c]=rgb[c]+(255-rgb[c])*white;
    pixels[i+3]=255*alpha*fade;
  }
  g.putImageData(buf,0,0);return tile;
}
function halo(hex) {
  const c=surface(256),g=c.getContext('2d'),r=g.createRadialGradient(128,128,0,128,128,128);
  for(const [p,v] of [[0,'ff'],[.053,'d5'],[.14,'87'],[.31,'3c'],[.56,'14'],[.8,'05'],[1,'00']])r.addColorStop(p,hex+v);
  g.fillStyle=r;g.fillRect(0,0,256,256);return c;
}
export function drawSky(canvas,w,h,dpr) {
  const b=canvas.getContext('2d');b.setTransform(dpr,0,0,dpr,0,0);
  const rng=rand(6571);
  b.fillStyle='#010207';b.fillRect(0,0,w,h);
  for(const [cx,cy,r,c] of [[.50,.48,.52,'#09152c'],[.23,.82,.35,'#131229'],[.86,.18,.29,'#0c1b2d']]) {
    const wash=b.createRadialGradient(cx*w,cy*h,0,cx*w,cy*h,r*Math.max(w,h));
    wash.addColorStop(0,c+'80');wash.addColorStop(1,c+'00');b.fillStyle=wash;b.fillRect(0,0,w,h);
  }
  const colors=['#b7d3ff','#cadfff','#f6f4fd','#afc5f4','#ffe1bd'];
  for(let i=0;i<Math.min(12500,w*h/220);i++) {
    const s=.26+rng()**4*.98;
    b.fillStyle=colors[Math.floor(5*rng())];b.globalAlpha=.09+rng()**2*.59;
    b.fillRect(rng()*w,rng()*h,s,s);
  }
  b.globalAlpha=1;
}
function makeMist(seed,n) {
  // Incoherent unresolved stars, clustered in blue associations. Pre-bake
  // once per mount; there are just three texture blits per frame for the mist.
  const c=surface(1344),g=c.getContext('2d'),rng=rand(seed);
  const colors=['#99c6ff','#f7f5ff','#c6cfff','#ffe4c9','#a1edff'];
  for(let i=0;i<n;i++) {
    const {x,y}=armSite(rng), glow=rng()**6;
    const count=2+Math.floor(rng()*8),radius=.002+rng()**1.6*.068;
    for(let k=0;k<count;k++) {
      const s=.57+glow*1.04+rng()*.52;
      g.globalAlpha=(.19+rng()*.72)*(.63+.37*glow);
      g.fillStyle=colors[Math.floor(rng()*5)];
      g.fillRect((1+x+(rng()+rng()-1)*radius)*672,(1+y+(rng()+rng()-1)*radius)*672,s,s);
    }
  }
  return c;
}
export function createOptics(wake) {
  const pin=COLORS.map(c=>flare(c,false)), gem=COLORS.map(c=>flare(c,true));
  const speck=flare('#b8c8de',false),comet=flare('#b4d8ff',false);
  const fog=COLORS.map(halo);
  const mist=[];
  const copper=halo('#ffac69'),pearl=halo('#ffeed5'),ice=halo('#75beff');
  const rng=rand(3439);
  const sparks=Array.from({length:610},()=>{
    const {x,y}=armSite(rng);
    return {x,y,z:(rng()+rng()-1)*.145,s:.36+rng()**3*.87,phi:rng()*TURN};
  });
  const sky=Array.from({length:210},()=>({x:rng(),y:rng(),d:rng(),r:.35+rng()**4*.98,phase:rng()*TURN}));
  let plate=null,disposed=false,failed=false;
  function accept(image){if(disposed){image.close?.();return;}plate=image;wake();}
  function fallback(){
    if(disposed)return;
    const img=new Image();img.onload=()=>accept(img);img.onerror=()=>{failed=true;wake();};img.src=M101_IMAGE;
  }
  // The image is a bundled resource. Avoid dependence on network access,
  // file URLs or an image allow-list; release the bitmap on page disposal.
  function loadPlate(){
    mist.push(makeMist(731,2090),makeMist(5171,2800),makeMist(4717,1790));
    try {
      const text=M101_IMAGE.slice(M101_IMAGE.indexOf(',')+1);
      let data;
      if(Uint8Array.fromBase64)data=Uint8Array.fromBase64(text);
      else {
        const raw=atob(text);data=new Uint8Array(raw.length);
        for(let i=0;i<raw.length;i++)data[i]=raw.charCodeAt(i);
      }
      createImageBitmap(new Blob([data],{type:'image/webp'})).then(accept,fallback);
    } catch {fallback();}
  }
  function paintDisk(g,cam,cx,cy,t,p,focused,searching,hot) {
    if(!mist.length)loadPlate();
    const scale=cam.scale,energy=exposureFor(p.exposure,focused,searching);
    g.save();g.globalCompositeOperation='lighter';
    const layer=(image,z,alpha)=>{
      g.save();g.globalAlpha=alpha;
      g.transform(cam.a,cam.b,cam.c,cam.d,cx+cam.zx*z,cy+cam.zy*z);
      g.drawImage(image,-1,-1,2,2);g.restore();
    };
    if(p.dust)layer(mist[0],-.047,.39);
    if(plate&&energy>0)layer(plate,0,energy);
    if(p.dust) {
      layer(mist[1],-.004,.43);
      layer(mist[2],.052,.42);
      const a={},mag=clamp(Math.sqrt(scale/490),.70,1.65);
      for(const s of sparks) {
        projectToDisk(cam,s.x,s.y,s.z,a);
        const r=s.s*mag*7.2;
        g.globalAlpha=.30+.12*Math.sin(s.phi+t*.76)+.08*a.z;
        g.drawImage(speck,cx+a.x-r,cy+a.y-r,r*2,r*2);
      }
    }
    // In black-hole mode keep the spiral plate, not the artificial white bulge.
    if(p.core==='blackHole'||p.core==='lens'){g.restore();return;}
    // Round unresolved bulge above/below the foreshortened galactic plane.
    const breath=1+.035*Math.sin(t*.64);
    const r=scale*.265*breath;
    g.globalAlpha=(plate?energy:.62)*.41;g.drawImage(copper,cx-r,cy-r,r*2,r*2);
    g.globalAlpha=(plate?energy:.78)*.71;g.drawImage(pearl,cx-r*.41,cy-r*.41,r*.82,r*.82);
    if(hot) {g.globalAlpha=.44;g.drawImage(ice,cx-r*1.44,cy-r*1.44,r*2.88,r*2.88);}
    g.restore();
  }
  function paintForeground(g,w,h,px,py,yaw,pitch,t) {
    g.save();g.globalCompositeOperation='lighter';
    for(const s of sky) {
      const d=s.d*.066+.022;
      const x=((w*s.x+(px+Math.sin(yaw)*w*.43)*d)%(w+26)+w+26)%(w+26)-13;
      const y=((h*s.y+(py+pitch*h*.53)*d)%(h+26)+h+26)%(h+26)-13;
      const r=s.r*8.6;g.globalAlpha=.28+.11*Math.sin(s.phase+t*.55)+.13*s.d;
      g.drawImage(speck,x-r,y-r,r*2,r*2);
    }
    g.restore();
  }
  function paintHeart(g,x,y,scale,time,pulse,energy,focused){
    const k=(1+.04*Math.sin(time*1.4)+.12*pulse),r=scale*.29*k;
    const strength=(.32+energy*.63)*(focused?.53:1);
    g.save();g.globalCompositeOperation='lighter';
    for(const [src,s,power] of [[ice,1.25,.21+pulse*.44],[copper,.75,.31],[pearl,.28,.56],[pearl,.083,.84]]){
      const e=r*s;g.globalAlpha=clamp(power*strength,0,1);g.drawImage(src,x-e,y-e,2*e,2*e);
    }
    g.restore();
  }
  return {pin,gem,comet,fog,paintHeart,paintDisk,paintForeground,get failed(){return failed;},
    dispose(){disposed=true;plate?.close?.();plate=null;for(const c of mist)c.width=c.height=1;}};
}
