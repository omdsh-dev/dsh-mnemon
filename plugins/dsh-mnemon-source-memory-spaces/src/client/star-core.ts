export interface CoreCamera { yaw: number; pitch: number }
export interface CorePose { angle: number; elevation: number; yaw: number }
const TURN = Math.PI * 2
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
function rand(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

// Radius on screen is in units of the critical impact parameter, not Rs.
const critical=1.5*Math.sqrt(3), rayWidth=1024, rayHeight=512, raySpan=5;
// Schwarzschild null orbits, u=Rs/r, d²u/dφ² = 1.5u²-u. Trace from the
// observer at infinity. Escaped rays stay at zero, captured rays at one.
// Store inverse radius rather than brightness: the view, disk and light are
// evaluated afresh on the GPU. Two 8-bit channels allow linear filtering.
export function orbitTable(): Uint8Array {
  const bytes=new Uint8Array(rayWidth*rayHeight*2),step=3*Math.PI/(rayHeight-1);
  const acc=(u:number)=>u*(1.5*u-1);
  for(let x=0;x<rayWidth;x++){
    let u=0,v=(rayWidth-1)/(critical*raySpan*Math.max(.1,x));
    for(let y=1;y<rayHeight;y++){
      if(v!==0){
        const a=acc(u),b=acc(u+step*v*.5),c=acc(u+step*(v+a*step*.5)*.5),d=acc(u+step*(v+b*step*.5));
        u+=step*(v+step*(a+b+c)/6);v+=step*(a+2*b+2*c+d)/6;
        if(u>=1||u<=0){u=clamp(u,0,1);v=0;}
      }
      const i=(y*rayWidth+x)*2,n=Math.round(65535*u);bytes[i]=n>>8;bytes[i+1]=n&255;
    }
  }
  return bytes;
}

export function coreRadius(scale: number, short: number, lens: boolean): number {
  return clamp(Math.min(scale * (lens ? 58 : 44), short * 0.055), 7, Math.max(7, short * 0.17))
}
export function rotateOrbit<T extends { x: number; y: number; z: number }>(point: T, angle: number): T {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return { ...point, x: point.x * cos - point.z * sin, z: point.x * sin + point.z * cos }
}
export function corePose(camera: CoreCamera, lens: boolean): CorePose {
  const angle = (lens ? 0.135 : -0.255) + 0.28 * Math.sin(camera.yaw) + 0.13 * Math.sin(camera.pitch)
  const elevation = clamp((lens ? 0.158 : 0.43) + 0.88 * camera.pitch + 0.22 * Math.sin(camera.yaw), -1.48, 1.48)
  return { angle, elevation, yaw: camera.yaw }
}

const rayVertex=`#version 300 es
out vec2 screen;
void main(){
  vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2))*2.-1.;
  screen=vec2(p.x,-p.y)*5.; gl_Position=vec4(p,0.,1.);
}`;
const rayFragment=`#version 300 es
precision highp float;
in vec2 screen;
out vec4 color;
uniform highp sampler2D paths, grains;
uniform vec4 view; // elevation, orbital phase, time, lens style
uniform vec3 light; // radiance, pulse, pixel footprint
const float PI=3.14159265359;
float gaussian(float a){return exp(-a*a);}
float noiseAt(vec2 p,float lod){return textureLod(grains,p/256.,lod).r;}
float orbit(float b,float phi){
  vec2 uv=vec2(b/5.,phi/(3.*PI));
  vec2 texel=1./vec2(textureSize(paths,0));
  vec2 code=textureLod(paths,uv*(1.-texel)+.5*texel,0.).rg;
  return dot(code,vec2(256.,1.)/257.);
}
// Crossfade two staggered flow fields before shear compresses the texture
// below a pixel. Each phase wraps only while its own contribution is zero.
float plasma(float r,float phase,float lod){
  float shear=log(r)*5.2;
  vec2 curl=vec2(cos(phase+shear),sin(phase+shear));
  float swirl=noiseAt(curl*3.2+vec2(4.1*r,2.7*r),0.);
  float lane=r+.038*swirl+.009*sin(4.*phase+shear);
  float grain=noiseAt(vec2(lane*74.,swirl*2.)+curl*1.5,lod);
  float mist=noiseAt(curl*7.+vec2(lane*18.,lane*5.),lod*.52);
  float threads=.5+.5*cos(159.*lane+swirl*4.);
  return .12+1.23*grain*grain+.89*mist+.41*threads/(1.+lod);
}
vec4 gas(float u,vec2 dir,float phi,float el,float side){
  float r=.38490018/max(.0001,u);
  if(r<1.04 || r>4.38)return vec4(0.);
  float d=sin(phi);
  vec2 pos=vec2(dir.x*d,dir.y*d*sin(el)+cos(phi)*cos(el));
  float a=atan(pos.y,pos.x)+view.y;
  float speed=1.38*pow(1.3/r,1.5);
  float lod=clamp(log2(50.*light.z),0.,3.);
  float t=mod(view.z,8.);
  float filament=mix(plasma(r,a+mod(t+4.,8.)*speed,lod),plasma(r,a+(t-4.)*speed+2.1,lod),.5-.5*cos(t*PI*.25));
  float doppler=1.-.47*pos.x*cos(el)*sqrt(1.25/r);
  float edge=smoothstep(1.04,1.34,r)*(1.-smoothstep(2.55,4.38,r));
  float power=edge*pow(1.29/r,2.5)*filament*doppler*doppler;
  float crest=gaussian((r-1.375)/.147)+.35*gaussian((r-1.73)/.062);
  power*=1.13+.51*crest+.38*light.y;
  float heat=clamp(.18+.79*(2.05-r)+.41*(doppler-1.)+.08*filament,0.,1.);
  vec3 warm=mix(vec3(1.,.205,.056),vec3(1.,.89,.68),heat);
  vec3 cool=mix(vec3(.31,.17,.77),vec3(.62,.91,1.),heat);
  vec3 emission=mix(cool,warm,view.w)*power*mix(1.8,2.3,view.w);
  return vec4(emission*side,edge*clamp(.26+.33*filament,.2,.92));
}
vec4 diskImage(float b,vec2 dir,float el){
  float px=light.z, edge=b-1.;
  float phi=atan(sin(el),cos(el)*dir.y);
  // Three successive plane crossings: direct image, lensed underside,
  // then a thin higher-order image compressed against the photon ring.
  vec4 back=vec4(0.);
  if(b>.965 && b<2.1){
    back=gas(orbit(b,phi+PI),dir,phi+PI,el,.47);
    if(b<1.13)back.rgb+=gas(orbit(b,phi+2.*PI),dir,phi+2.*PI,el,.28).rgb;
  }
  vec4 front=gas(orbit(b,phi),dir,phi,el,1.);
  // Intersect each ray with two flared surfaces n·p/|p|=±0.026.
  float delta=asin(.026/length(vec2(sin(el),cos(el)*dir.y)));
  for(int j=-1;j<=1;j+=2){
    float p=phi+delta*float(j);
    front+=.34*gas(orbit(b,p),dir,p,el,.77);
  }
  front/=1.54;
  float beam=1.-.36*dir.x*cos(el);
  vec3 tint=mix(vec3(.34,.62,1.),vec3(1.,.48,.19),view.w);
  float rim=gaussian(edge/max(.014,px*.7))*.96+.34*exp(-abs(edge)*21.);
  float outside=smoothstep(-.03,.08,edge);
  vec3 glow=tint*(rim*beam+.19*outside*exp(-max(edge,0.)*2.3));
  float height=dir.y*b-sin(el)*1.54;
  glow+=tint*.22*gaussian(height/(.14+.096*abs(screen.x)))*gaussian(screen.x/2.6)*(1.-sin(el));
  vec3 radiance=(front.rgb+(back.rgb+glow)*(1.-front.a*.62))*light.x;
  vec3 rgb=1.-exp(-radiance);
  float fade=1.-smoothstep(4.15,4.96,b);
  float shadow=1.-smoothstep(1.+px,1.72,b);
  float alpha=max(shadow,max(max(rgb.r,rgb.g),max(rgb.b,front.a*.45)));
  return vec4(rgb,alpha)*fade;
}
void main(){
  float b=length(screen); if(b>=4.98){color=vec4(0.);return;}
  vec2 dir=screen/max(.00001,b);
  float el=max(abs(view.x),.04);
  if(view.x<0.)dir.y=-dir.y;
  color=diskImage(b,dir,el);
  if(abs(view.x)<.04){
    vec4 underside=diskImage(b,vec2(dir.x,-dir.y),el);
    color=mix(underside,color,smoothstep(-.04,.04,abs(view.x)));
  }
}`;

// Only the central region is shaded. A private, transparent drawing buffer
// keeps WebGL's normal alpha separate from the star field's screen blending.
function createRayPass(wake: () => void): {
  dispose: () => void
  draw: (
    g: CanvasRenderingContext2D,
    r: number,
    dpr: number,
    pose: CorePose,
    time: number,
    pulse: number,
    gain: number,
    lens: boolean,
  ) => boolean
} | null {
  const canvas=document.createElement('canvas');
  const gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,antialias:false,depth:false,stencil:false});
  if(!gl)return null;
  const context: WebGL2RenderingContext = gl
  const program=context.createProgram()!
  const textures: WebGLTexture[] = []
  function lost(){wake();}
  function dispose(): void {
    canvas.removeEventListener('webglcontextlost',lost);
    for(const texture of textures)context.deleteTexture(texture);
    context.deleteProgram(program);canvas.width=canvas.height=1;
  }
  function compile(type: number, source: string): void {
    const shader=context.createShader(type)!;context.shaderSource(shader,source);context.compileShader(shader);
    context.attachShader(program,shader);context.deleteShader(shader);
  }
  function bind(name: string, unit: number, w: number, h: number, bytes: Uint8Array, noise: boolean): void {
    const texture=context.createTexture()!;textures.push(texture);context.activeTexture(context.TEXTURE0+unit);context.bindTexture(context.TEXTURE_2D,texture);
    context.texImage2D(context.TEXTURE_2D,0,noise?context.R8:context.RG8,w,h,0,noise?context.RED:context.RG,context.UNSIGNED_BYTE,bytes);
    context.texParameteri(context.TEXTURE_2D,context.TEXTURE_MIN_FILTER,noise?context.LINEAR_MIPMAP_LINEAR:context.LINEAR);
    context.texParameteri(context.TEXTURE_2D,context.TEXTURE_MAG_FILTER,context.LINEAR);
    if(noise)context.generateMipmap(context.TEXTURE_2D);
    else for(const axis of [context.TEXTURE_WRAP_S,context.TEXTURE_WRAP_T])context.texParameteri(context.TEXTURE_2D,axis,context.CLAMP_TO_EDGE);
    context.uniform1i(context.getUniformLocation(program,name),unit);
  }
  try{
    compile(context.VERTEX_SHADER,rayVertex);compile(context.FRAGMENT_SHADER,rayFragment);context.linkProgram(program);
    if(!context.getProgramParameter(program,context.LINK_STATUS))throw Error('Ray shader unavailable');
    context.useProgram(program);bind('paths',0,rayWidth,rayHeight,orbitTable(),false);
    const random=rand(3871);bind('grains',1,256,256,Uint8Array.from({length:65536},()=>random()*256),true);
    if(context.getError()!==context.NO_ERROR)throw Error('Optical data unavailable');
    const view=context.getUniformLocation(program,'view'),light=context.getUniformLocation(program,'light');
    canvas.addEventListener('webglcontextlost',lost);
    return {dispose,draw(g: CanvasRenderingContext2D, r: number, dpr: number, pose: CorePose, time: number, pulse: number, gain: number, lens: boolean): boolean {
      if(context.isContextLost())return false;
      const size=clamp(Math.ceil(r*10*dpr/64)*64,192,960);
      if(canvas.width!==size||canvas.height!==size){canvas.width=canvas.height=size;context.viewport(0,0,size,size);}
      context.uniform4f(view,pose.elevation,pose.yaw%TURN,time%8,lens?1:0);
      context.uniform3f(light,gain,pulse,10/size);context.drawArrays(context.TRIANGLES,0,3);
      g.drawImage(canvas,-5*r,-5*r,10*r,10*r);return true;
    }};
  }catch{dispose();return null;}
}

// No WebGL: project real orbiting grains, with a separate far-side arc and
// an opaque occluder between the near and far populations. No image plate.
function paintOrbits(g: CanvasRenderingContext2D, r: number, pose: CorePose, time: number, gain: number, lens: boolean): void {
  const tilt=pose.elevation,side=clamp(tilt/.07,-1,1),opening=Math.sin(Math.abs(tilt));
  const color=lens?'#ff9447':'#799bff',hot=lens?'#fff1c8':'#cefaff';
  g.scale(r,r);const glow=g.createRadialGradient(0,0,.9,0,0,3.6);
  glow.addColorStop(0,color+'bc');glow.addColorStop(.2,color+'42');glow.addColorStop(1,color+'00');
  g.globalAlpha=gain;g.fillStyle=glow;g.fillRect(-3.6,-3.6,7.2,7.2);
  for(let pass=0;pass<2;pass++){
    if(pass){
      g.globalAlpha=1;g.fillStyle='#000005';g.beginPath();g.arc(0,0,1,0,TURN);g.fill();
      g.globalAlpha=gain;g.lineWidth=Math.max(.023,.8/r);g.strokeStyle=hot;g.stroke();
    }
    const random=rand(6039);
    for(let i=0;i<3700;i++){
      const radius=1.21+2.7*random()**2,phase=random()*TURN+pose.yaw+time*1.7/radius**1.5;
      const depth=Math.cos(phase),noise=(random()+random()-1)*.09;
      if((depth>0)!==!!pass)continue;
      const x=radius*Math.sin(phase),bend=pass?0:.97*(1-opening)*Math.exp(-x*x*.67);
      const y=side*(depth*radius*opening-bend)+noise;
      const size=Math.max(.014,.82/r)*(1.05+.42*Math.sin(radius*80));
      g.globalAlpha=clamp(gain*(.84-.27*x/radius)/radius**2,0,1);
      g.fillStyle=radius<1.63?hot:color;g.fillRect(x,y,size,size);
    }
  }
}
export function createHorizon(wake: () => void, onFailure?: () => void) {
  let pass: ReturnType<typeof createRayPass> | undefined
  let reported = false
  function paint(g: CanvasRenderingContext2D, cx: number, cy: number, r: number, cam: CoreCamera, time: number, pulse: number, exposure: number, focused: boolean, lens: boolean, dpr: number): void {
    const pose=corePose(cam,lens),gain=(.72+.47*exposure+.19*pulse)*(focused?.48:1);
    g.save();g.globalCompositeOperation='source-over';g.globalAlpha=1;
    g.translate(cx,cy);g.rotate(pose.angle);
    try{
      if(pass===undefined)pass=createRayPass(wake);
      if(pass?.draw(g,r,dpr,pose,time,pulse,gain,lens))return;
    }catch{/* A lost context must not take the memory map down with it. */}
    finally{g.restore();}
    pass?.dispose();pass=null;
    if(!reported){reported=true;onFailure?.();}
    g.save();g.globalCompositeOperation='source-over';g.translate(cx,cy);g.rotate(pose.angle);paintOrbits(g,r,pose,time,Math.min(1,gain),lens);g.restore();
  }
  return {paint,dispose(){pass?.dispose();pass=null;}};
}

// A shaded sphere with a tilted ring, drawn only when the planet core is
// chosen. No texture fetch or image asset; the same canvas size as the hole.
export function paintPlanet(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  time: number,
  exposure: number,
  focused: boolean,
): void {
  const gain = (0.68 + 0.42 * exposure) * (focused ? 0.55 : 1)
  const ringTilt = -0.34
  const ringWidth = r * 2.05
  const ringHeight = r * 0.58
  g.save()
  g.translate(cx, cy)
  g.globalCompositeOperation = 'source-over'
  g.globalAlpha = 1
  const halo = g.createRadialGradient(0, 0, r * 0.78, 0, 0, r * 4.2)
  halo.addColorStop(0, '#e8ad6860')
  halo.addColorStop(0.34, '#c7773a20')
  halo.addColorStop(1, '#6a351a00')
  g.fillStyle = halo
  g.fillRect(-r * 4.2, -r * 4.2, r * 8.4, r * 8.4)
  const ring = (front: boolean) => {
    g.save()
    g.rotate(ringTilt)
    g.globalCompositeOperation = 'lighter'
    g.strokeStyle = '#ffdca3'
    for (let i = 0; i < 3; i++) {
      g.globalAlpha = gain * (0.30 - i * 0.07)
      g.lineWidth = r * (0.055 + i * 0.09)
      g.beginPath()
      g.ellipse(0, 0, ringWidth * (0.86 + i * 0.07), ringHeight * (0.86 + i * 0.07), 0, front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2)
      g.stroke()
    }
    g.restore()
  }
  ring(false)
  const body = g.createRadialGradient(-r * 0.38, -r * 0.42, r * 0.08, 0, 0, r * 1.08)
  body.addColorStop(0, '#fff3d6')
  body.addColorStop(0.28, '#e9bc82')
  body.addColorStop(0.62, '#a56642')
  body.addColorStop(1, '#2c1628')
  g.globalAlpha = gain
  g.fillStyle = body
  g.beginPath()
  g.arc(0, 0, r, 0, TURN)
  g.fill()
  g.save()
  g.clip()
  g.globalCompositeOperation = 'lighter'
  g.rotate(-0.22 + 0.04 * Math.sin(time * 0.3))
  for (let i = 0; i < 5; i++) {
    const y = -r * 0.7 + i * r * 0.33 + Math.sin(time * 0.16 + i) * r * 0.03
    const band = g.createLinearGradient(-r, y, r, y)
    band.addColorStop(0, '#ffe8b800')
    band.addColorStop(0.45, '#ffdbad38')
    band.addColorStop(1, '#8b4a2200')
    g.fillStyle = band
    g.globalAlpha = gain * (0.38 + 0.14 * Math.sin(time * 0.24 + i))
    g.beginPath()
    g.ellipse(0, y, r * 1.18, r * 0.1, 0, 0, TURN)
    g.fill()
  }
  g.restore()
  ring(true)
  g.restore()
}
