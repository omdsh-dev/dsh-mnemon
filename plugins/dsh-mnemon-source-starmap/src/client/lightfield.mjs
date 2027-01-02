// Three.js is bundled at build time. No remote modules, textures or requests.
import {WebGLRenderer,Matrix4,Scene,Camera,Points,BufferGeometry,BufferAttribute,ShaderMaterial,AdditiveBlending,DynamicDrawUsage} from 'three';
import {COLORS,TURN,clamp,rand,CAP} from './scene.mjs';
import {clipRows,projectCloud} from './universe.mjs';

const spectrum=COLORS.map(s=>[1,3,5].map(i=>parseInt(s.slice(i,i+2),16)/255));
const normal=r=>r()+r()+r()-1.5;
const particleStride=10;
// Each point stores location, tint, diameter, radiance, population and phase.
// 0 stellar dust, 1 gas knots, 2 nucleus, 3 orbital grains, 4 memory bloom.
export function makeField(scene,layout,kind) {
  const list=[],neural=layout.mode==='neural';
  const chosen=scene.nodes.filter(n=>kind===null||n.kind===kind);
  const rng=rand(44172),add=(x,y,z,c,size,power,layer,phase)=>list.push(x,y,z,c[0],c[1],c[2],size,power,layer,phase);
  const nucleus=[1,.838,.56],pale=[1,.96,.875],cool=[.55,.81,1];
  // A nearly transparent grain shell, intersected by fine, eccentric ribbons.
  for(let i=0;i<1750;i++){
    const az=rng()*TURN,lat=2*rng()-1,ring=Math.sqrt(1-lat*lat);
    const radius=.059*(i%4===0?.18+.79*rng():.91+.09*rng());
    add(radius*ring*Math.cos(az),radius*lat,radius*ring*Math.sin(az),i%5?pale:nucleus,
      .55+1.95*rng()**3,.14+.35*rng(),2,az+lat*3);
  }
  for(let j=0;j<3;j++)for(let i=0;i<390;i++) {
    const a=TURN*i/390,tilt=[-.43,.21,-.64][j],u=(.086+j*.019)*Math.cos(a),v=(.019+.017*j)*Math.sin(a);
    add(u*Math.cos(tilt)-v*Math.sin(tilt),u*Math.sin(tilt)+v*Math.cos(tilt),.086*Math.sin(a),
      j===1?cool:nucleus,.65+rng()*.86,.09+.26*rng(),3,a+j*2.1);
  }
  const nucleusEnd=list.length/particleStride;
  // Budget depends on count, but an atlas with even a handful of records has
  // intricate filamentary detail. Never synthesise a clickable placeholder.
  const total=chosen.length?Math.floor((neural?5200:15600)+Math.min(23500,Math.sqrt(chosen.length)*620)):0;
  const kinds=new Uint8Array(nucleusEnd+total);
  const branches=chosen.map(n=>{
    const r=rand(n.seed^0x5e9731),tint=spectrum[n.kind];
    const strands=Array.from({length:4},()=>({a:r()*TURN,wind:normal(r)*1.9,
      length:.65+.68*r(),tilt:normal(r)*.73,phase:r()*TURN}));
    return {n,strands,tint,p:layout.pos[n.i],spread:clamp(.68/Math.pow(chosen.length,.315),.053,.34)*(.70+.095*n.weight)*(neural?.63:1)};
  });
  for(let i=0;i<total;i++){
    // Give each emitter a contiguous run. Interleaving by node count would
    // alias with the 1/13 gas pass or the 1/7 software LOD on 13 or 7 stars.
    const owner=Math.floor(i*branches.length/total);
    const {n,p,tint,spread,strands}=branches[owner];
    kinds[i+nucleusEnd]=n.kind;
    const arm=strands[Math.floor(rng()*strands.length)],s=rng()*2-1;
    const u=spread*arm.length*s,angle=arm.a+s*arm.wind+.15*Math.sin(8*s+arm.phase);
    const width=spread*(.045+.2*rng()**2+.13*Math.abs(s));
    const x=p.x+Math.cos(angle)*u+normal(rng)*width;
    const y=p.y+Math.sin(angle)*u*.80+normal(rng)*width;
    const z=p.z+u*arm.tilt+normal(rng)*width;
    const bright=rng()**4,phase=rng()*TURN;
    const accent=rng(),association=accent<.12?pale:accent<.21?cool:tint;
    // At overview, small point sizes and low energy avoid the appearance of
    // fabricated memories. A second size band builds diffuse, asymmetric gas.
    const gain=clamp(Math.sqrt(chosen.length)*.23,.32,1);
    if(i%13===0) {
      const haze=(.036+spread*.37)*(.64+.78*rng());
      add(x,y,z,tint,haze,(.018+.021*rng())*gain*(neural?.45:1),1,phase);
    } else {
      add(x,y,z,association,.53+1.48*bright,(.13+.34*bright)*(.52+.48*gain)*(.68+n.weight*.065),0,phase);
    }
  }
  return {data:new Float32Array(list),kinds,nucleusEnd,count:list.length/particleStride};
}

export const particleVertex=`
  uniform mat4 atlas;
  uniform float clockTime, pixelRatio, sceneScale, density, pulse, isFlat;
  attribute vec3 tint;
  attribute vec4 spec;
  varying vec3 hue;
  varying vec3 shape;
  void main(){
    vec3 p=position;
    float layer=spec.z;
    float phase=spec.w;
    float gain=spec.y;
    if(layer>1.5 && layer<3.5){
      float a=clockTime*(layer<2.5?.26:.038);
      p.xz=mat2(cos(a),sin(a),-sin(a),cos(a))*p.xz;
      p*=1.0+.035*sin(clockTime*1.31)+.14*pulse;
      gain*=.73+.24*sin(phase*4.0+clockTime*1.9)+.62*pulse;
    } else if(layer<1.5){
      gain*=density*(.91+.09*sin(phase+clockTime*.55));
    }
    if(isFlat>.5)p.z=0.0;
    vec4 clip=atlas*vec4(p,1.0);
    gl_Position=clip;
    float depthScale=1.0/max(clip.w,.4);
    float diameter=spec.x;
    if(layer<3.5){
      diameter*=layer>.5 && layer<1.5?sceneScale:clamp(sqrt(sceneScale/340.0),.69,2.25);
      diameter*=depthScale;
      gain*=clamp(depthScale*depthScale,.45,1.55);
    }
    gl_PointSize=clamp(diameter*pixelRatio,1.,220.);
    hue=tint;
    shape=vec3(gain,layer,phase);
  }`;
export const particleFragment=`
  varying vec3 hue;
  varying vec3 shape;
  void main(){
    vec2 p=gl_PointCoord*2.-1.;
    float rr=dot(p,p);
    if(rr>1.)discard;
    float power=shape.x,kind=shape.y;
    float fog=1.-smoothstep(.43,1.,rr);
    if(kind>3.5){
      // Analytic selective bloom, only around luminous memory sources. Two
      // diffusion lobes; faint orthogonal diffraction for the brightest ones.
      float streak=exp(-min(abs(p.x),abs(p.y))*96.-sqrt(rr)*5.5);
      power*=.26*exp(-rr*27.)+.067*exp(-rr*4.2)+shape.z*streak*.59;
    }else if(kind>.5 && kind<1.5){
      power*=exp(-rr*4.7);
    }else{
      power*=exp(-rr*2.1);
    }
    gl_FragColor=vec4(hue,clamp(power*fog,0.,1.));
  }`;

function geometry(data,dynamic=false){
  const capacity=data.length/particleStride,geo=new BufferGeometry();
  for(const [name,n,offset] of [['position',3,0],['tint',3,3],['spec',4,6]]){
    const buf=new BufferAttribute(new Float32Array(n*capacity),n);
    if(dynamic)buf.setUsage(DynamicDrawUsage);
    else for(let i=0;i<capacity;i++)for(let j=0;j<n;j++)buf.array[i*n+j]=data[i*particleStride+j+offset];
    geo.setAttribute(name,buf);
  }
  return geo;
}
function putBloom(geo,layout,visible,focus,matching){
  const {position,tint,spec}=geo.attributes;let i=0;
  for(const v of visible){
    const node=v.node,lit=focus===node||v.hot||v.born||matching?.has(node.key);
    if(!lit&&(v.dim||node.weight<3&&v.alpha<.72))continue;
    const p=layout.pos[node.i],c=spectrum[node.kind];
    position.setXYZ(i,p.x,p.y,p.z);tint.setXYZ(i,...c);
    spec.setXYZW(i,v.rad*(lit?27:19),lit?1.4:v.alpha*.70,4,lit||node.weight===5?.91:.08);i++;
  }
  for(const b of [position,tint,spec]){b.clearUpdateRanges();if(i)b.addUpdateRange(0,i*b.itemSize);b.needsUpdate=true;}
  geo.setDrawRange(0,i);
}

// The original globe and orbits occupy a contiguous prefix. Hide just that
// prefix, preserving the same stars, random sequence and fallback dust sample.
export function fieldRange(field,{blackHole,dust,energy},coreStep=1){
  const end=dust&&energy>0?field.count:field.nucleusEnd;
  const start=blackHole?Math.min(end,Math.ceil(field.nucleusEnd/coreStep)*coreStep):0;
  return {start,end};
}

// Visible GPU layer below the input/HUD canvas. CSS pixels and camera rows
// are shared, so background bloom never changes a hit target or a link.
export function gpuField(surface,wake){
  if(!surface)return null;
  let renderer,material,staticPoints,lights,cached,broken=false,closed=false;
  function lost(e){e.preventDefault();broken=true;surface.style.visibility='hidden';wake();}
  function dispose(){
    if(closed)return;closed=true;
    surface.removeEventListener('webglcontextlost',lost);
    staticPoints?.geometry.dispose();lights?.geometry.dispose();material?.dispose();renderer?.dispose();
    cached=null;surface.style.visibility='hidden';
  }
  try {
    const gl=surface.getContext('webgl2',{alpha:true,antialias:false,depth:false,stencil:false,premultipliedAlpha:true});
    if(!gl||gl.isContextLost())return null;
    surface.addEventListener('webglcontextlost',lost);
    renderer=new WebGLRenderer({canvas:surface,context:gl,alpha:true,antialias:false});
    // Screen compositing treats black as transparent. An opaque target avoids
    // losing dim additions to alpha rounding during browser compositing.
    renderer.setClearColor(0x000000,1);
    renderer.debug.onShaderError=()=>{broken=true;};
    const scene=new Scene(),eye=new Camera();
    const values={atlas:new Matrix4(),clockTime:0,pixelRatio:1,sceneScale:1,density:1,pulse:0,isFlat:0};
    const uniforms=Object.fromEntries(Object.entries(values).map(([k,value])=>[k,{value}]));
    material=new ShaderMaterial({vertexShader:particleVertex,fragmentShader:particleFragment,uniforms,
      blending:AdditiveBlending,transparent:true,depthTest:false,depthWrite:false,toneMapped:false});
    lights=new Points(geometry(new Float32Array(CAP*particleStride),true),material);
    lights.frustumCulled=false;scene.add(lights);
    function render(field,layout,frame){
      if(broken||closed)return false;
      try{
        const {w,h,dpr,cx,cy,cam,visible,focus,matching,energy,clockTime,pulse}=frame;
        const ratio=Math.min(dpr,Math.sqrt(4000000/(w*h))),width=Math.round(w*ratio),height=Math.round(h*ratio);
        if(surface.width!==width||surface.height!==height)renderer.setSize(width,height,false);
        if(cached!==field){
          if(staticPoints){scene.remove(staticPoints);staticPoints.geometry.dispose();}
          staticPoints=new Points(geometry(field.data),material);staticPoints.frustumCulled=false;scene.add(staticPoints);cached=field;
        }
        const {start,end}=fieldRange(field,frame);
        staticPoints.geometry.setDrawRange(start,end-start);
        uniforms.atlas.value.set(...clipRows(cam,w,h,cx,cy));
        uniforms.clockTime.value=clockTime;uniforms.pixelRatio.value=ratio;
        uniforms.sceneScale.value=cam.scale;uniforms.isFlat.value=cam.flat?1:0;
        uniforms.density.value=energy*clamp(cam.scale/320,.38,1.08);uniforms.pulse.value=pulse;
        putBloom(lights.geometry,layout,visible,focus,matching);
        renderer.render(scene,eye);
        if(broken)throw Error('WebGL program unavailable');
        surface.style.visibility='visible';return true;
      } catch {broken=true;dispose();return false;}
    }
    return {render,dispose,hide(){surface.style.visibility='hidden';}};
  } catch {dispose();return null;}
}

// A bounded 2D path for devices with WebGL disabled, context loss or failed
// shaders. It uses the same 3D coordinates, controls and projected memories.
export function paintSoftField(g,field,frame,optics){
  const {cam,cx,cy,w,h,energy,pulse,clockTime}=frame;
  const data=field.data,pt={},pos={};
  const coreStep=3,{start,end}=fieldRange(field,frame,coreStep);
  const ca=Math.cos(clockTime*.24),sa=Math.sin(clockTime*.24);
  g.save();g.globalCompositeOperation='lighter';
  for(let i=start;i<end;i+=i<field.nucleusEnd?coreStep:7){
    const k=i*particleStride,layer=data[k+8],core=i<field.nucleusEnd;
    pos.x=data[k];pos.y=data[k+1];pos.z=data[k+2];
    if(layer===2){pos.x=data[k]*ca+data[k+2]*sa;pos.z=data[k+2]*ca-data[k]*sa;}
    projectCloud(cam,pos,pt);
    const x=cx+pt.x,y=cy+pt.y;if(x< -60||x>w+60||y< -60||y>h+60)continue;
    const radius=data[k+6]*pt.depth*(layer===1?cam.scale*.54:.59);
    g.globalAlpha=clamp(data[k+7]*(core?1+pulse:energy)*(layer===1?6:1.5),0,1);
    if(layer===1) {
      const index=field.kinds[i];
      g.drawImage(optics.fog[index],x-radius,y-radius,radius*2,radius*2);
    }else{
      g.fillStyle=core?'#ffe7be':COLORS[field.kinds[i]];
      const s=clamp(radius*1.55,.64,2.15);g.fillRect(x,y,s,s);
    }
  }
  g.restore();
}
