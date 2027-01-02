// Data-only 3D atlas. Each member retains the original node index. Dust is
// computed afterwards, never inserted into the graph or the picking grid.
import {clamp,rand,TURN} from './scene.mjs';

export const MODES=['nebula','galaxy','neural'];
const noise=r=>r()+r()+r()-1.5;
const norm=v=>Math.hypot(v.x,v.y,v.z);
function bound(v,r){
  const mag=norm(v);
  if(mag>r){const k=r/mag;v.x*=k;v.y*=k;v.z*=k;}
  return v;
}

// The large associations get first choice of separated sites. Small groups
// occupy the interstices, not a second copy of a fixed six-colour wheel.
export function cloudLayout(scene,mode) {
  const neural=mode==='neural',size=scene.nodes.length;
  const sites=[],pos=Array(size),members=scene.clusters;
  for(const [j,g] of members.entries()) {
    const r=rand(g.seed^(neural?0x9d074b:0x61523f));
    const share=g.nodes.length/size;
    const radius=Math.min(.64,.045+.64*Math.sqrt(share));
    let best=-1,site;
    for(let i=0;i<(j<40?34:5);i++) {
      const a=r()*TURN,rad=.23+Math.sqrt(r())*(.64-.25*share);
      const x=Math.cos(a)*rad,y=Math.sin(a)*rad,z=noise(r)*.46;
      let room=Math.min(1.45,rad/(.20+radius*.44));
      for(let k=0;k<Math.min(j,50);k++){
        const p=sites[k];room=Math.min(room,Math.hypot(x-p.x,y-p.y,(z-p.z)*.34)/(.22+radius+p.radius));
      }
      const merit=room*(1-.21*Math.abs(z))*(1-.22*Math.max(0,rad-.68));
      if(merit>best){best=merit;site={x,y,z,radius};}
    }
    if(members.length===1&&g.nodes.length>=2)site={x:.04,y:-.035,z:.02,radius:.72};
    site.axis=members.length===1?-.56+.22*r():Math.atan2(site.y,site.x)+1.15+r()*.86;
    sites.push(site);
    const ca=Math.cos(site.axis),sa=Math.sin(site.axis);
    // Form knotted, curved ridges with variable cross sections. Multiple
    // strands in one theme are still coupled by its actual relationships.
    for(const [k,n] of g.nodes.entries()) {
      const q=rand(n.seed^g.seed^0x5723), l=g.nodes.length;
      const t=l===1?0:((k+.2+.6*q())/l-.5)*2;
      const band=k%3-1,angle=site.axis+band*1.7+t*3.4;
      const a=site.radius*(t*1.04+.22*noise(q)), b=site.radius*(.26*Math.sin(angle)+noise(q)*(members.length===1?.87:.52));
      let pt={x:site.x+ca*a-sa*b,y:site.y+sa*a+ca*b,z:site.z+site.radius*(.39*Math.cos(angle)+noise(q)*.57)};
      if(neural){
        const lon=TURN*q(),lat=2*q()-1,planar=Math.sqrt(1-lat*lat);
        const reach=.87-.40*(1-Math.exp(-n.related.length/5));
        pt.x=pt.x*.48+reach*Math.cos(lon)*planar*.78;
        pt.y=pt.y*.48+reach*Math.sin(lon)*planar*.78;
        pt.z=pt.z*.48+reach*lat*.80;
      }
      bound(pt,.94);pos[n.i]=pt;
    }
  }
  const original=pos.map(p=>({...p}));
  // Elastic relaxation on a bounded link set. A weak spatial tether prevents
  // hubs collapsing into one bright knot. No all-pairs force computation.
  const springs=scene.edges.filter(e=>e.type!=='temporal'||e.affinity>.52).slice(0,size*5);
  const count=neural?17:8;
  for(let iteration=0;iteration<count;iteration++) {
    for(const e of springs) {
      const a=pos[e.a.i],b=pos[e.b.i],dx=b.x-a.x,dy=b.y-a.y,dz=b.z-a.z;
      const length=Math.max(.0001,Math.hypot(dx,dy,dz)),weight=e.affinity??e.score;
      const target=(neural?.53:.37)*(1.08-weight*.83)*(e.a.group===e.b.group?.55:1);
      const pull=(neural?.24:.105)*weight*clamp(1-target/length,-1.5,1);
      const ka=pull/Math.sqrt(e.a.related.length),kb=pull/Math.sqrt(e.b.related.length);
      a.x+=dx*ka;a.y+=dy*ka;a.z+=dz*ka;b.x-=dx*kb;b.y-=dy*kb;b.z-=dz*kb;
    }
    const tether=neural?.063:.16;
    for(let i=0;i<size;i++){
      const a=pos[i],o=original[i];a.x+=(o.x-a.x)*tether;a.y+=(o.y-a.y)*tether;a.z+=(o.z-a.z)*tether;
    }
  }
  // Keep the opening composition legible even when a large number of edges
  // have pulled nodes together. Bounded best-candidate sampling in screen XY.
  const gap=clamp(.72/Math.sqrt(Math.max(1,size)),.015,.165),grid=new Map();
  const key=(x,y)=>Math.floor(x/gap)*4096+Math.floor(y/gap);
  for(const [i,p] of pos.entries()) {
    const r=rand(scene.nodes[i].seed^0x7c33),o={...p};let score=-1;
    for(let trial=0;trial<15;trial++){
      const d=gap*Math.sqrt(trial)*.49,a=r()*TURN;
      const v=bound({x:o.x+Math.cos(a)*d,y:o.y+Math.sin(a)*d,z:o.z},.94);
      const l=Math.hypot(v.x,v.y);
      if(l<.13){const t=l>.0001?Math.atan2(v.y,v.x):a;v.x=.145*Math.cos(t);v.y=.145*Math.sin(t);bound(v,.94);}
      let near=gap;const cell=key(v.x,v.y);
      for(let row=-1;row<=1;row++)for(let col=-1;col<=1;col++){
        const prev=grid.get(cell+row*4096+col);
        if(prev)near=Math.min(near,Math.hypot(v.x-prev.x,v.y-prev.y));
      }
      const merit=near-.045*d;
      if(merit>score){score=merit;Object.assign(p,v);}
      if(near>=gap*.98)break;
    }
    grid.set(key(p.x,p.y),p);
  }
  for(const [j,g] of members.entries()) {
    const m=sites[j];m.x=m.y=m.z=0;
    for(const n of g.nodes){const v=pos[n.i];m.x+=v.x;m.y+=v.y;m.z+=v.z;}
    m.x/=g.nodes.length;m.y/=g.nodes.length;m.z/=g.nodes.length;
  }
  return {mode,pos,sites};
}

// Perspective eye at +Z. Rotate within a sphere, then fit the resulting
// silhouette to the viewport. The GPU uses the identical coefficients below.
export function cloudCamera(w,h,t,yaw,pitch,flat,zoom=1,turn=0) {
  const a=flat?0:yaw+t*.028, b=flat?0:pitch+.13*Math.sin(t*.045);
  const stretch=clamp(w/h, .74,1.57), lens=flat?0:1/3.15;
  const scale=Math.max(1,Math.min((w-28)/stretch,h-Math.min(76,h*.20))*.476)*zoom;
  return {scale,ax:scale*stretch,ay:scale,lens,ca:Math.cos(a),sa:Math.sin(a),cb:Math.cos(b),sb:Math.sin(b),flat,ct:Math.cos(turn),st:Math.sin(turn)};
}
export function projectCloud(cam,p,out={}) {
  const u=cam.ct*p.x-cam.st*p.y,v=cam.st*p.x+cam.ct*p.y;
  const x=u*cam.ca+p.z*cam.sa,z0=cam.ca*p.z-cam.sa*u;
  const y=cam.cb*v-cam.sb*z0,z=cam.flat?0:cam.sb*v+cam.cb*z0;
  const lens=1/(1-cam.lens*z);
  out.x=x*cam.ax*lens;out.y=y*cam.ay*lens;out.z=z;out.depth=lens;
  return out;
}
export function clipRows(c,w,h,cx,cy){
  const row=(u,v,z)=>[u*c.ct+v*c.st,v*c.ct-u*c.st,z];
  const x=row(c.ca,0,c.sa),y=row(c.sa*c.sb,c.cb,-c.ca*c.sb),z=row(-c.sa*c.cb,c.sb,c.ca*c.cb);
  const d=z.map(v=>-v*c.lens),sx=cx*2/w-1,sy=1-cy*2/h;
  return [...x.map((v,i)=>v*c.ax*2/w+sx*d[i]),sx,...y.map((v,i)=>-v*c.ay*2/h+sy*d[i]),sy,0,0,0,0,...d,1];
}
export function tourPose(layout,scene,kind,time,cam) {
  const route=[];
  for(const [i,g] of scene.clusters.entries()) {
    if(kind===null)route.push(layout.sites[i]);
    else {
      const match=g.nodes.find(n=>n.kind===kind);
      if(match)route.push(layout.pos[match.i]);
    }
    if(route.length===12)break;
  }
  if(!route.length)return {x:0,y:0,zoom:1};
  const k=time/16,j=Math.floor(k),s=Math.sin((k-j)*Math.PI)**2;
  const pt=projectCloud(cam,route[j%route.length]);
  return {x:-pt.x*s*.86,y:-pt.y*s*.86,zoom:1+s*.91};
}
export function cable(a,b,seed,mode,focus){
  const dx=b.x-a.x,dy=b.y-a.y;
  const bend=((seed&1)?1:-1)*(focus?.185:mode==='neural'?.145:.069)*(.6+((seed>>>3)%37)/63);
  return {x:(a.x+b.x)*.5-dy*bend,y:(a.y+b.y)*.5+dx*bend};
}

// Keep the selected subject locked when a second star is hovered.
export function focusNode(scene,selection,hover){return scene.byKey.get(selection)||scene.byKey.get(hover);}

export function flightPose(from,to,elapsed,reduced){
  const u=reduced?1:clamp(elapsed/(to.back?540:780),0,1),s=u*u*(3-2*u);
  return {zoom:from.zoom+(to.zoom-from.zoom)*s,panX:from.panX+(to.panX-from.panX)*s,
    panY:from.panY+(to.panY-from.panY)*s,done:u===1};
}

// Use a complete before/after pair for this exact borrowed session only.
// A write can be an edit or a deletion. Require a new identity AND fresh
// creation time; partial reads, page loads and reconnects are not additions.
export function newLights(previous,current) {
  const out=new Set();
  if(!previous?.complete||!current?.complete||!current.binding||current.binding!==previous.binding||
    !Number.isFinite(current.changed)||!Number.isFinite(previous.changed)||current.changed<=previous.changed||
    current.scene.total>current.scene.nodes.length||previous.scene.total>previous.scene.nodes.length)return out;
  for(const n of current.scene.nodes){
    if(n.source==='runtime'&&current.scene.nodes.length<=previous.scene.nodes.length)continue;
    if(!previous.scene.byKey.has(n.key)&&n.time>previous.at&&n.time<=current.at+1000)out.add(n.key);
  }
  return out;
}
