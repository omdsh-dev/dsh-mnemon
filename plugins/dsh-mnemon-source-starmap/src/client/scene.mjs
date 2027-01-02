import {RIDGE_N, RIDGES} from './ridges.mjs';
// All coordinates and suggested edges are ephemeral, never written to Mnemon.
export const TYPES = ['profile','project','knowledge','rule','decision','fact'];
export const COLORS = ['#ffda87','#80bbff','#c09cff','#75ebbe','#ff9969','#e6efff'];
export const TURN = Math.PI * 2;
export const PULSE_MS = 9000;
export const CAP = 4000;
export const clamp = (v,lo,hi) => Math.min(hi,Math.max(lo,v));
export const trim = x => typeof x === 'string' ? x.trim() : '';
export const arr = x => Array.isArray(x) ? x : [];
export function sourceInfo(graph,rt,doc,tr) {
  const missing=[],queries=[],unsupported=[],pending=[];
  if(!graph)missing.push(tr('space'));
  for(const item of arr(graph?.sources)) {
    const name=trim(item?.memoryBodyName)||tr('space');
    switch(item?.status) {
      case 'ready': case 'empty': break;
      case 'query-required': queries.push(name);break;
      case 'unsupported': unsupported.push(name);break;
      case 'loading': pending.push(name);break;
      default: missing.push(name);
    }
  }
  if(!rt)missing.push(tr('runtime'));
  if(!doc)missing.push(tr('doc'));
  const warning=!graph&&!rt&&!doc ? tr('unavailable') : missing.length ? tr('partial')+missing.join(' · ') : '';
  const info=[['queryOnly',queries],['noGraph',unsupported],['notReady',pending]]
    .filter(([,names])=>names.length).map(([key,names])=>tr(key)+names.join(' · ')).join('  /  ');
  return {warning,info};
}
export function stamp(t) {
  const n = typeof t === 'number' ? t : /^\d{10,13}$/.test(t) ? +t : Date.parse(t);
  return !Number.isFinite(n) || n <= 0 || n > 8.64e15 ? 0 : Math.round(n < 1e11 ? n*1000 : n);
}
export function hash32(key) {
  let a = 2166136261;
  for(let i=0; i<key.length; ++i) a = Math.imul(a ^ key.charCodeAt(i),16777619);
  return a >>> 0;
}
export function rand(seed) {
  let a = seed >>> 0;
  return () => { a=(Math.imul(a,1664525)+1013904223)>>>0; return a/4294967296; };
}
export function category(x) {
  const type = trim(x.category).toLowerCase();
  const tags = arr(x.tags).join(' ').toLowerCase();
  if (type === 'decision' || /重要决策|决策记录|\bdecision\b/.test(tags)) return 4;
  if (type === 'rule' || /工作规则|工作约定|规范|\brules?\b|workflow-rule/.test(tags)) return 3;
  if (type === 'preference' || /用户画像|偏好|\bpreference\b|\bprofile\b/.test(tags)) return 0;
  if (type === 'insight' || /知识|经验|复盘|\b(knowledge|lesson|insight)\b/.test(tags)) return 2;
  if (type === 'context' || type === 'project' || /项目|\bproject\b/.test(tags)) return 1;
  return 5;
}
export function normalizeScene(graph, runtime, documents) {
  const all=new Map(), off = new Set(arr(graph?.memoryBodies).filter(b=>b?.active===false).map(b=>b.id));
  function add(x, source, id, key, kind, text, title, weight, tags) {
    if (!id || !text || all.has(key) || ['archived','deleted','superseded'].includes(x.status) || x.deleted || x.active===false) return;
    const time=stamp(x.createdAt ?? x.created_at);
    const last=Math.max(time,stamp(x.lastAccessedAt??x.last_accessed_at),stamp(x.updatedAt??x.updated_at));
    const words=[...new Set(tags.map(trim).filter(Boolean))].slice(0,64);
    const clean=trim(title || text).replace(/\s+/gu,' ');
    const labels = [...clean.slice(0,90)];
    all.set(key,{id, key, source, kind, text, title:labels.slice(0,18).join('')+(labels.length>18?'…':''),
      weight:clamp(Number(weight)||3,1,5), time, last, tags:words, space:trim(x.memoryBodyId), body:trim(x.memoryBodyName),
      terms:[trim(title),text,words.join(' '),trim(x.memoryBodyName)].join(' ').trim().toLowerCase(),
      related:[], seed:hash32(key)});
  }
  for (const x of arr(graph?.nodes)) {
    if (!x || x.kind && x.kind!=='memory' || off.has(x.memoryBodyId)) continue;
    const id=trim(x.id), rawKey=trim(x.graphId) || (x.memoryBodyId ? `${x.memoryBodyId}:${id}` : id);
    add(x,'space',id,'s:'+rawKey,category(x),trim(x.content),trim(x.title),x.importance,[...arr(x.entities),...arr(x.tags)]);
  }
  for(const x of arr(runtime?.entries)) {
    if (!x || !['user','memory'].includes(x.target)) continue;
    // Runtime's management snapshot has no id. Match its identity semantics:
    // two branch-specific rules may share text and even their creation time.
    const id=trim(x.id)||JSON.stringify([x.target,trim(x.content),[...arr(x.branches)].sort()]);
    add(x,'runtime',id,'r:'+id,x.target==='user'?0:3,trim(x.content),'',x.pinned||x.importance==='critical'?5:x.importance==='low'?1:3,arr(x.branches));
  }
  for(const x of arr(documents?.documents)) {
    if (!x || x.status!=='active' || x.healthy===false) continue;
    const id=trim(x.id);
    add(x,'doc',id,'d:'+id,1,trim(x.description)||trim(x.excerpt)||trim(x.title),trim(x.title),x.importance??3,arr(x.tags));
  }
  // A missing or clipped space might contain another instance of an ID. A
  // receipt without a space may only be matched against a complete inventory.
  const uniqueIds=new Map();
  if(graph?.complete!==false && arr(graph?.sources).every(s=>['ready','empty'].includes(s?.status)&&s.complete!==false)) {
    for(const n of all.values()) if(n.source==='space') uniqueIds.set(n.id,uniqueIds.has(n.id)?null:n.key);
  }
  const nodes=[...all.values()].sort((a,b)=>b.weight-a.weight || b.last-a.last || a.key.localeCompare(b.key)).slice(0,CAP);
  return {nodes, total:all.size, uniqueIds};
}
export function measureActivity(node,hit,now) {
  const t=Math.max(node.last,hit||0);
  return t ? .42+.58*Math.exp(-Math.max(0,now-t)/(32*86400000)) : .55;
}
export function matchHits(scene,hits) {
  const map=new Map();
  for(const h of arr(hits)) {
    if(!h || !Number.isFinite(h.at)) continue;
    const key=h.doc?'d:'+h.id : h.space ? 's:'+h.space+':'+h.id : scene.uniqueIds.get(h.id);
    if (scene.byKey.has(key)) map.set(key,Math.max(map.get(key)||0,h.at));
  }
  return map;
}

// Ignore ubiquitous terms. Explicit tags/entities outrank tokens found in text.
const stopWords = new Set('用户 项目 规则 偏好 事实 工作 记忆 系统 经验 重要 通用 长期 文档 知识 记录 文件 需要 使用 默认 相关 一个 不要 每次 给我 当前 所有 设计 要求 信息 内容 格式 显示 任务 希望 插件 方式 添加 生成 preference decision project general user memory fact insight workflow rules with that the this should for use and from https http com'.split(' '));
function tokens(n) {
  const bag=new Map();
  function put(s,weight) {
    const k=trim(s).toLowerCase();
    if(k.length>=2 && k.length<=36 && !stopWords.has(k) && !/^\d+$/.test(k) && !bag.has(k)) bag.set(k,{label:s,weight});
  }
  for(const s of n.tags) put(s,1);
  for(const m of n.terms.slice(0,300).matchAll(/《([^》]{2,18})》|「([^」]{2,18})」|\b[a-z][a-z0-9_+.#-]{2,24}\b/giu)) put(m[1]||m[2]||m[0],m[1]?1:.75);
  for(const s of n.terms.slice(0,180).match(/[\u3400-\u9fff]{2,}/gu)||[]) {
    for(let i=0;i+2<=s.length&&bag.size<84;i++) put(s.slice(i,i+2),.21);
  }
  return bag;
}
const relationWeight = {causal:.99,semantic:.94,entity:.76,temporal:.33};
const pairKey=(i,j)=>Math.min(i,j)*CAP+Math.max(i,j);
export function buildScene(graph={},runtime={},documents={}) {
  const {nodes,total,uniqueIds}=normalizeScene(graph,runtime,documents);
  const byKey = new Map(), buckets = new Map(), links=new Map(), textBags=[];
  const counts=TYPES.map(()=>0);
  for(const [i,n] of nodes.entries()) {
    n.i=i; counts[n.kind]++; byKey.set(n.key,n);
    const bag=tokens(n); textBags.push(bag);
    for(const key of bag.keys()) {
      const list=buckets.get(key)||[];
      list.push(i); buckets.set(key,list);
    }
  }
  for(const raw of arr(graph?.edges)) {
    if(!raw || raw.type==='scope') continue;
    const a=byKey.get('s:'+raw.sourceId),b=byKey.get('s:'+raw.targetId);
    if(!a||!b||a===b) continue;
    const type=Object.hasOwn(relationWeight,raw.type)?raw.type:'native';
    const score=clamp(Number.isFinite(raw.weight)?raw.weight:(relationWeight[type]??.7),.05,1);
    const key=pairKey(a.i,b.i);
    if(!links.has(key)||score>links.get(key).score) links.set(key,{a,b,score,type,label:trim(raw.label)});
  }
  // Bounded inverted index: short CJK overlaps need corroborating words, never
  // infer a relationship simply because two memories were created together.
  const maxBucket=clamp(Math.ceil(nodes.length*.36),5,40);
  for (const a of nodes) {
    const scores=new Map();
    for(const [key,tag] of textBags[a.i]) {
      const bucket=buckets.get(key);
      if(bucket.length<2 || bucket.length>maxBucket) continue;
      for(const index of bucket) {
        if(index<=a.i) continue;
        const w=Math.min(tag.weight,textBags[index].get(key).weight);
        const row=scores.get(index) || {sum:0, best:0, label:''};
        if(w>row.best) { row.label=tag.label; row.best=w; }
        row.sum+=w;
        scores.set(index,row);
      }
    }
    const best=[...scores.entries()].filter(([,s])=>s.sum>=.73).sort((a,b)=>b[1].sum-a[1].sum).slice(0,8);
    for(const [j,s] of best) {
      const b=nodes[j], k=pairKey(a.i,j), existing=links.get(k);
      const score=clamp(.22+.27*s.sum+(a.time&&b.time&&Math.abs(a.time-b.time)<21600000?.04:0),.3,.87);
      if(existing) existing.affinity=Math.max(score,existing.score);
      else links.set(k,{a,b,score,type:'topic',label:s.label});
    }
  }
  const edges=[...links.values()].sort((a,b)=>b.score-a.score||a.a.i-b.a.i||a.b.i-b.b.i);
  for(const e of edges) { e.a.related.push(e); e.b.related.push(e); }
  // The most specific recurring label provides a stable cluster anchor. Use
  // actual close neighbours for untagged items, then fall back to category.
  const groups = new Map();
  const spaces = new Set(nodes.filter(n=>n.source==='space'&&n.space).map(n=>n.space));
  for(const n of nodes) {
    let best=0,topic='',label='';
    for(const [key,token] of textBags[n.i]) {
      const size=buckets.get(key).length;
      // A whole project can exceed the pairwise candidate limit. Retain its
      // explicit tag as a cluster, without materialising a quadratic edge set.
      if(size<2||size>maxBucket&&token.weight<1||token.weight<.5) continue;
      const score=token.weight*(1+Math.log(Math.min(size,40))) / (size>nodes.length*.6?3:1);
      if(score>best) { best=score; topic='t:'+key; label=token.label; }
    }
    if(!topic) {
      const edge=n.related.find(e=>e.score>=.65);
      if(edge) {
        const other=edge.a===n?edge.b:edge.a;
        topic=other.group?.id || 'p:'+Math.min(n.i,other.i);
        label=other.group?.label || (edge.type==='topic'?edge.label:'');
      }
    }
    if(!topic&&n.space&&spaces.size>1) {topic='s:'+n.space;label=n.body;}
    if(!topic) topic='k:'+n.kind;
    let group=groups.get(topic);
    if(!group) {
      group={id:topic,label,kind:n.kind,nodes:[],seed:hash32(topic)};
      groups.set(topic,group);
    }
    group.nodes.push(n); n.group=group;
  }
  const clusters=[...groups.values()].sort((a,b)=>b.nodes.length-a.nodes.length||a.seed-b.seed);
  positionClusters(clusters,nodes,edges);
  return {nodes, edges, total, clusters, counts, byKey, uniqueIds};
}
export function armLight(x,y) {
  const ix=Math.floor((x+1)*RIDGE_N/2), iy=Math.floor((y+1)*RIDGE_N/2);
  if(ix<0||ix>=RIDGE_N||iy<0||iy>=RIDGE_N)return 0;
  return RIDGES[iy*RIDGE_N+ix]/255;
}
// Sample the photographed star-forming regions, not an Archimedean spinner.
// The lookup is shared by the memory layout and the non-interactive star mist.
export function armSite(rng) {
  let x,y;
  for(let n=0;n<50;n++) {
    x=rng()*1.76-.88;y=rng()*1.60-.80;
    const q=x*x+y*y;
    if(q<.047||q>.748)continue;
    if(rng()<armLight(x,y)*(.56+q*1.34)+.012)return {x,y};
  }
  const a=rng()*TURN;
  return {x:.52*Math.cos(a),y:.52*Math.sin(a)};
}
export const DISK_RATE=.014;
function positionClusters(groups,nodes,edges) {
  // Choose separated, luminous nurseries along the actual arms. Limit the
  // neighbour count even when every memory has a different project tag.
  const count=groups.length, places=[], occupied=new Map();
  const gap=clamp(.78/Math.sqrt(nodes.length),.014,.18);
  const gridKey=(x,y)=>Math.floor(x/gap)*1024+Math.floor(y/gap);
  const nearest=(x,y)=>{
    const id=gridKey(x,y);let d=gap;
    for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++) {
      const list=occupied.get(id+i*1024+j);
      if(list)for(const p of list)d=Math.min(d,Math.hypot(p.x-x,p.y-y));
    }
    return d;
  };
  for(const [j,g] of groups.entries()) {
    const r=rand(g.seed), members=g.nodes, share=members.length/nodes.length;
    let best=-1, cx=0, cy=0;
    for(let s=0;s<(j<32?42:12);s++) {
      const {x,y}=armSite(r);
      let room=1.2;
      for(const p of places)room=Math.min(room,Math.hypot(p.x-x,p.y-y));
      const merit=(.38+armLight(x,y)*.62)*Math.min(1,room/(.95/Math.sqrt(j+1))) * (.42+.58*nearest(x,y)/gap);
      if(merit>best){cx=x;cy=y;best=merit;}
    }
    if(j<64)places.push({x:cx,y:cy});
    g.angle=Math.atan2(cy,cx);g.orbit=Math.hypot(cx,cy);
    g.speed=DISK_RATE+.0016*((j+.5)/(count+1)-.5);
    g.drift=.014+.015*r();g.z=(r()-.5)*.085;
    g.wrap=count===1&&members.length>=2;
    g.radius=clamp(.03+.45*Math.sqrt(share),.035,.36);
    const axis=g.angle+1.12, cos=Math.cos(axis),sin=Math.sin(axis);
    for(const [k,n] of members.entries()) {
      let x=cx,y=cy,score=-1;
      if(k>0||nearest(cx,cy)<gap*.62)for(let s=0;s<16;s++) {
        let px,py;
        if(g.wrap || share>.35&&k%5===0) {
          const site=armSite(r);px=site.x;py=site.y;
        } else {
          const theta=r()*TURN, radius=g.radius*(.1+Math.pow(r(),.66));
          const u=Math.cos(theta)*radius*1.45,v=Math.sin(theta)*radius*.87;
          px=cx+cos*u-sin*v;py=cy+sin*u+cos*v;
        }
        const rad=px*px+py*py;
        if(rad<.028||rad>.792)continue;
        const space=nearest(px,py)/gap;
        const merit=(.46+.54*armLight(px,py))*space**1.75;
        if(merit>score){x=px;y=py;score=merit;}
      }
      const id=gridKey(x,y);if(!occupied.has(id))occupied.set(id,[]);
      occupied.get(id).push({x,y});
      n.u=x-cx;n.v=y-cy;n.w=(r()+r()+r()-1.5)*.067;
      n.sx=n.u; n.sy=n.v; n.sz=n.w;
    }
  }
  // Short spring relaxation on the strongest neighbours; cores of unrelated
  // topics stay apart. The display's line filter never changes the layout.
  const springs=edges.filter(e=>(e.affinity??e.score)>.36).slice(0,nodes.length*5);
  for(let iter=0;iter<14;iter++) {
    for(const {a,b,score,affinity} of springs) {
      const w=affinity??score;
      if(a.group!==b.group) {
        const dx=Math.cos(b.group.angle)*b.group.orbit-Math.cos(a.group.angle)*a.group.orbit;
        const dy=Math.sin(b.group.angle)*b.group.orbit-Math.sin(a.group.angle)*a.group.orbit;
        const pull=.004*w;
        a.u+=dx*pull/Math.sqrt(a.related.length); a.v+=dy*pull/Math.sqrt(a.related.length);
        b.u-=dx*pull/Math.sqrt(b.related.length); b.v-=dy*pull/Math.sqrt(b.related.length);
      } else {
        const x=b.u-a.u,y=b.v-a.v,z=b.w-a.w;
        const dist=Math.hypot(x,y,z)||.001, target=Math.max(gap*.82,a.group.radius*(.83-w*.65));
        const f=.065*(dist-target)/dist/Math.sqrt(Math.max(1,a.related.length,b.related.length));
        a.u+=x*f; a.v+=y*f; a.w+=z*f; b.u-=x*f; b.v-=y*f; b.w-=z*f;
      }
    }
    for(const n of nodes) {
      n.u+=(n.sx-n.u)*.12; n.v+=(n.sy-n.v)*.12; n.w+=(n.sz-n.w)*.12;
      const length=Math.hypot(n.u-n.sx,n.v-n.sy,n.w-n.sz);
      const cap=Math.min(.048,n.group.radius*.28);
      if(length>cap) {
        const f=cap/length;
        n.u=n.sx+(n.u-n.sx)*f;n.v=n.sy+(n.v-n.sy)*f;n.w=n.sz+(n.w-n.sz)*f;
      }
    }
  }
}
// Keep the phase difference bounded, so neighbouring groups never lap each
// other and merge into a single pile after the map has been left open.
export function clusterAngle(group,t) {
  return group.angle+DISK_RATE*t+group.drift*Math.sin((group.speed-DISK_RATE)*t/group.drift);
}
export const METEOR_SECONDS=120, METEOR_COUNT=12;
export const defaults = {mode:'nebula',core:'planet',drift:false,minutes:6,lines:'all',alpha:55,threshold:15,max:6,topics:true,temporal:true,spin:true,dust:true,labels:false,pulse:true,flat:false,exposure:80,meteors:true,meteorMin:12,meteorMax:28,meteorCount:1};
export function prefs(raw, reduced=false) {
  const p={...defaults,spin:!reduced,meteors:!reduced};
  if(!raw || typeof raw!=='object') return p;
  if(['all','focus','off'].includes(raw.lines)) p.lines=raw.lines;
  if(['nebula','galaxy','neural'].includes(raw.mode)) p.mode=raw.mode;
  if(raw.core==='blackHole'||raw.core==='lens')p.core=raw.core;
  if(Number.isFinite(raw.minutes))p.minutes=clamp(Math.round(raw.minutes),2,30);
  for(const k of Object.keys(p)) if(typeof p[k]==='boolean' && typeof raw[k]==='boolean') p[k]=raw[k];
  for(const [k,lo,hi] of [['threshold',0,100],['alpha',10,100],['max',1,12],['exposure',0,100],['meteorMin',1,METEOR_SECONDS],['meteorMax',1,METEOR_SECONDS],['meteorCount',1,METEOR_COUNT]]) if(Number.isFinite(raw[k])) p[k]=clamp(Math.round(raw[k]),lo,hi);
  if(p.meteorMin>p.meteorMax)[p.meteorMin,p.meteorMax]=[p.meteorMax,p.meteorMin];
  return p;
}
// Crossing an endpoint moves the other endpoint too; never swap the thumb
// being dragged or leave a contradictory interval in storage.
export function changeViewPref(p,key,value) {
  const next={...p,[key]:value};
  if(key==='meteorMin'&&value>p.meteorMax) next.meteorMax=value;
  if(key==='meteorMax'&&value<p.meteorMin) next.meteorMin=value;
  return next;
}
export function visibleEdges(scene,p,focus,kind) {
  if (p.lines==='off' || p.lines==='focus' && !focus) return [];
  const degree=new Uint8Array(scene.nodes.length), result=[];
  // Reserve capacity for the selected subject before unrelated nodes consume
  // the degree budget. An edge must still satisfy every user filter.
  const ordered=focus&&p.lines==='all'?[...focus.related,...scene.edges.filter(e=>e.a!==focus&&e.b!==focus)]:p.lines==='focus'?focus.related:scene.edges;
  for(const e of ordered) {
    const {a,b}=e;
    if(kind!=null && (kind!==a.kind || kind!==b.kind)) continue;
    if(!p.topics && e.type==='topic' || !p.temporal && e.type==='temporal' || e.score*100<p.threshold) continue;
    if(degree[a.i]>=p.max || degree[b.i]>=p.max) continue;
    degree[a.i]++;degree[b.i]++;result.push(e);
  }
  return result;
}
