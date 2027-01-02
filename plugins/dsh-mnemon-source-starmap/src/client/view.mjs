const h=React.createElement, {useRef,useState,useEffect,useLayoutEffect,useMemo,useCallback}=React;
const common = {
  title:['记忆星图','Star map'], intro:['在星团间探索记忆与关联','Explore memories and their connections'],
  mode:['星图视图','Map view'],nebula:['深空星云','Deep space'],galaxy:['银河旋臂','Spiral galaxy'],neural:['神经宇宙','Neural web'],
  core:['中心天体','Central object'],planet:['星球','Planet'],blackHole:['黑洞','Black hole'],lens:['透镜黑洞','Lensed black hole'],
  lensHint:['白金色吸积盘 · 上下拖动看远侧光弧绕过暗核，滚轮拉近看盘面流动。','White-gold disk · Drag vertically to see the far side bend around the shadow. Zoom in to see the flow.'],
  holeHint:['蓝紫色吸积盘 · 上下拖动改变倾角，滚轮缩放时星系继续转动。','Blue-violet disk · Drag vertically to tilt. Zooming keeps the galaxy turning.'],
  flatHole:['切换到立体视图后，上下拖动可改变吸积盘倾角。','Switch to 3D and drag vertically to tilt the disk.'],
  drift:['星系慢旋','Galaxy rotation'],minutes:['每圈用时','Time per turn'],minuteUnit:['分钟','min'],
  driftHint:['关掉「星团公转」可只看整片星系缓慢转动。关闭设置后开始，搜索和阅读时暂停。','Turn off orbital motion for rotation alone. Close settings to start. Search and reading pause motion.'],
  immerse:['沉浸','Immerse'],leave:['退出沉浸','Exit immersion'],
  tourHint:['静置 3 秒开始巡航 · 移动鼠标唤回控件 · Esc 退出','Tour starts in 3 s · Move to reveal controls · Esc to exit'],
  stillHint:['静置 3 秒隐藏控件 · 移动鼠标唤回 · Esc 退出','Controls hide after 3 s · Move to reveal · Esc to exit'],
  tourHold:['操作控件时巡航暂停 · 点击星空空白处继续','Controls in use · Click empty space to resume'],
  orbitHint:['公转开启时，进入沉浸模式并静置 3 秒可自动巡航。','With orbit on, immersion starts a tour after 3 seconds of inactivity.'],
  gpu:['WebGL 2 · 粒子辉光','WebGL 2 · Particle bloom'],soft:['兼容绘制 · 精简星尘','Compatibility mode · Reduced stardust'],
  cloudHint:['星云围绕真实记忆聚集。带彩色光晕的亮星可点，中心天体和星尘不计入记忆。','Clouds form around real memories. Select the bright, colored stars. The central object and dust are decorative.'],
  neuralHint:['强关联的记忆彼此靠近。悬停查看光弧，单击飞近；连线开关仍然生效。','Strongly related memories draw closer. Hover for arcs, select to approach. Your link settings still apply.'],
  expandLinks:['要查看关系，请在下方打开「记忆连线」。','Enable Connections below to see paths.'],
  liveSession:['会话运行中','Session running'],formed:['新记忆','New memories'],
  exposure:['星系亮度','Galaxy brightness'],meteors:['偶发流星','Occasional meteors'],previewMeteor:['试放一组','Preview group'],
  meteorMin:['最短间隔','Min. interval'],meteorMax:['最长间隔','Max. interval'],meteorCount:['每次数量','Per group'],
  secondsUnit:['秒','s'],countUnit:['颗',''],
  meteorHint:['每组结束后随机等待 {gap} 秒。每颗沿随机方向划过画幅的 50%–100%，与召回无关。','Random wait after each group: {gap} s. Each meteor travels 50–100% of the frame in a random direction, unrelated to recall.'],
  meteorFixed:['每组结束后固定等待 {gap} 秒。每颗沿随机方向划过画幅的 50%–100%，与召回无关。','Fixed wait after each group: {gap} s. Each meteor travels 50–100% of the frame in a random direction, unrelated to recall.'],
  meteorHeld:['流星已暂停。请先清空搜索框并取消选中的记忆，再试放。','Meteors paused. Clear the search and deselect any selected memory to preview.'],
  meteorReduced:['系统已开启「减少动态效果」，流星、公转和慢旋已暂停。','Reduced motion pauses meteors, orbit and galaxy rotation.'],
  filteredHits:['筛选隐藏','Hidden by filter'],
  plateFailed:['星系影像未能解码，仍可查看记忆星。','Galaxy image unavailable. Memory stars are still visible.'],
  lensFailed:['黑洞已切换为兼容绘制，保留粒子盘和视角变化。','Using a simpler particle disk with camera motion for the black hole.'],
  motionHeld:['关闭设置并移开星点后继续运动','Close settings and move off the star to resume'],
  manualPause:['已手动暂停。关闭设置后，点底栏播放键继续。','Paused. Close settings and press Play to resume.'],
  creditChange:['裁切、调色与分层投影','Cropped, color graded and projected in layers'],
  diskHint:['蓝色旋臂来自 M101 星系影像，带彩色光晕的亮星才是记忆。','The blue spiral arms come from M101. The brighter stars with colored halos are memories.'],
  settings:['星图设置','Map settings'],reset:['复位视角','Reset view'],refresh:['刷新','Refresh'],close:['关闭','Close'],
  search:['搜索记忆、标签或主题','Search memories, tags or topics'],next:['下一个结果','Next match'],clear:['清除搜索','Clear search'],
  profile:['用户画像','Profile'],project:['项目记忆','Project'],knowledge:['知识与经验','Knowledge'],rule:['工作规则','Rule'],decision:['重要决策','Decision'],fact:['普通事实','Fact'],
  space:['长期记忆','Memory space'],runtime:['运行时记忆','Runtime'],doc:['项目档案','Project record'],all:['全部','All'],
  lines:['记忆连线','Connections'],focus:['仅聚焦','Focus'],off:['关闭','Off'],alpha:['线条亮度','Opacity'],threshold:['最低关联度','Minimum strength'],max:['每星连线数','Links per star'],
  topics:['推算同主题关系（虚线）','Inferred topics (dashed)'],temporal:['时间相邻关系','Temporal links'],spin:['星团公转','Orbital motion'],labels:['星团名称','Group labels'],dust:['背景星尘','Star dust'],pulse:['AI 召回流光','AI recall pulses'],
  motion:['画面','Display'],resetPrefs:['恢复默认设置','Restore defaults'],linesHint:['实线来自记忆空间，虚线仅按共同标签、实体和关键词推算，不写入记忆。','Solid links come from Mnemon. Dashed links are local suggestions based on shared tags, entities and words.'],
  focusHint:['悬停或选中星星时，只显示与它相关的连线。','Hover over or select a star to see its connections.'],
  legendHint:['星越大越重要，越亮表示近期越活跃。没有访问记录时，按更新或创建时间计算。','Size reflects importance. Brightness follows recent activity, falling back to update or creation time.'],
  signalHint:['当前会话召回命中后亮起约 9 秒。不连接其他会话。','Pulses last 9 seconds after retrieval in this session only.'],
  noSession:['未绑定会话，当前不显示召回流光。','No live session. Recall pulses are unavailable.'],
  pos:['拖动旋转 · Shift 拖动平移 · 滚轮缩放','Drag to orbit · Shift-drag to pan · Scroll to zoom'],
  pan:['拖动平移 · 滚轮缩放','Drag to pan · Scroll to zoom'],pick:['单击星星看详情','Select a star for details'],
  canvas:['交互式记忆星图，使用方向键切换记忆，加减号缩放，零键复位','Interactive star map. Arrows browse, plus and minus zoom, zero resets.'],
  plus:['放大','Zoom in'],minus:['缩小','Zoom out'],expand:['全屏','Full screen'],shrink:['退出全屏','Exit full screen'],
  pause:['暂停星图运动','Pause map motion'],play:['继续星图运动','Resume map motion'],flat:['切换到平面视图','Switch to 2D'],depth:['切换到立体视图','Switch to 3D'],
  held:['搜索或查看详情时自动暂停星图运动','Motion pauses while searching or reading details'],
  matches:['条匹配，按回车定位','matches · Enter to locate'],
  bloom:['召回命中','Recalled'],stars:['颗记忆星','memories'],pairs:['条连线','links'],groups:['个星团','groups'],
  loading:['正在读取记忆…','Loading memories…'], empty:['还没有可显示的记忆','No memories to display'],
  emptyHint:['可先在「记忆空间」启用有内容的空间，再刷新星图。','Enable a populated space in Memory Spaces, then refresh.'],
  unavailable:['未能读取记忆，请检查 Mnemon 记忆源。','Unable to read memories. Check your Mnemon sources.'],
  partial:['部分记忆源不可用：','Some sources are unavailable: '], truncated:['仅展示重要度优先的 4,000 条记忆','Showing the 4,000 highest-priority entries'],
  queryOnly:['仅支持在「记忆空间」搜索：','Search only in Memory Spaces: '],noGraph:['不提供图谱：','No graph available: '],notReady:['正在准备：','Still loading: '],
  hiddenLines:['连线已关闭','Links off'],focusLines:['悬停或点选查看连线','Hover or select for links'],
  noMatches:['没有匹配的记忆','No matches'], filter:['按记忆类型筛选','Filter by memory type'],
  saveFail:['本机未能保存偏好；本次设置仍有效。','Could not save preferences. They still apply here.'],
  fullscreenFail:['当前窗口不支持全屏。','Full screen is unavailable here.'],
  details:['记忆详情','Memory details'], source:['来源','Source'], importance:['重要度','Importance'],
  created:['创建时间','Created'],active:['最近活动','Recent activity'],recalled:['本会话召回','Recalled here'], related:['关联记忆','Related memories'],
  locate:['定位','Locate'],unlinked:['暂时没有关联记忆','No related memories yet'],more:['显示更多','Show more'],
  topic:['同主题推算','Inferred'],semantic:['语义','Semantic'],causal:['因果','Causal'],entity:['实体','Entity'],temporalType:['时间','Time'],native:['已有关系','Linked'],
  tip:['按 Esc 关闭','Esc to close'], unknown:['时间未知','Unknown'],persist:['显示设置仅保存在此设备','View settings are saved on this device']
};
const NS='mnemon-source-starmap';
const SETTINGS_KEY='mnemon.source-starmap.v1';
const noStars=buildScene();
const symbols={
  immerse:'M12 3a9 9 0 1 0 9 9M12 8a4 4 0 1 0 4 4M19 2v6m-3-3h6',
  leave:'M14 5H4v14h10m-4-7h11m-4-4 4 4-4 4',
  nebula:'M12 2l2 7 7 3-7 2-2 8-2-8-8-2 8-3Zm6 1v4m-2-2h4',
  galaxy:'M11 12c1-3 6-2 5 2-1 6-12 4-11-3 1-8 12-10 16-4M13 12c-1 3-6 2-5-2 1-6 12-4 11 3-1 8-12 10-16 4',
  neural:'M5 9a3 3 0 1 0 0 .01M16 6a2.5 2.5 0 1 0 0 .01M14 18a3 3 0 1 0 0 .01M8 8l6-2m-2 10-5-5m10-3-2 7',
  settings:'M4 6h4m4 0h8M4 12h10m4 0h2M4 18h2m4 0h10M12 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M18 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0M10 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6', close:'M6 6l12 12M18 6 6 18',
  pause:'M8 5v14m8-14v14',play:'M7 4v16l12-8Z',refresh:'M20 11a8 8 0 1 0-1.9 6.1M20 4v7h-7',
  reset:'M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0M12 2v5m10 5h-5M12 22v-5M2 12h5',
  expand:'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5',shrink:'M9 4v5H4m16 0h-5V4M9 20v-5H4m16 0h-5v5',
  plus:'M5 12h14M12 5v14',minus:'M5 12h14',next:'m9 5 7 7-7 7',
  title:'M12 2c1 7 3 9 10 10-7 1-9 3-10 10-1-7-3-9-10-10 7-1 9-3 10-10ZM4 3v4M2 5h4M20 17v4m-2-2h4'
};
function icon(k){return h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:symbols[k]}));}
function getPrefs() {
  let v;try{v=JSON.parse(localStorage.getItem(SETTINGS_KEY));}catch{}
  return prefs(v,window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}
async function getLayer(ctx,endpoint,page,signal) {
  const payload={};
  if(page.workspaceId)payload.workspaceId=page.workspaceId;
  if(page.sessionId)payload.sessionId=page.sessionId;
  const conn=ctx.connection;
  // Use Mnemon's scoped, read-only routes. Do not open local stores directly.
  const local=conn.isLoopback && !/^https?:$/.test(location.protocol) && globalThis.__DSH_TRANSPORT__?.ownsHost===true;
  const result=local ? await conn.rpc.call('/dsh-mnemon-read',endpoint,payload,signal)
    :await conn.rpc.call('/api','dshMnemon/read',{args:{endpoint,payload}},signal);
  const response=local?result:result?.value;
  if(!result?.ok||!response?.ok)throw Error(endpoint);
  return response.value;
}
function useFace(face) {
  const subscribe=useCallback(fn=>face?.subscribe(fn)??(()=>{}),[face]);
  const get=useCallback(()=>face?.getSnapshot()??null,[face]);
  return React.useSyncExternalStore(subscribe,get,get);
}
function useSignal(ctx,sessionId,active) {
  // Re-bind when a retained conversation is reopened, without opening it here.
  const info=useMemo(()=>active&&sessionId?ctx.sessions.retainInfo(sessionId):null,[ctx,sessionId,active]);
  const retained=useFace(info);
  const session=useMemo(()=>{
    if(!active||!sessionId||!retained?.referenceCount)return null;
    return ctx.sessions.binding(sessionId)?.session??null;
  },[ctx,sessionId,active,retained]);
  const signal=useFace(session?.projections.faceOf('mnemonStarMapActivity'));
  const watch=useCallback(fn=>session?.subscribe(fn)??(()=>{}),[session]);
  const runningNow=useCallback(()=>{
    const snap=session?.getSnapshot();
    return Boolean(retained?.connectionCount&&snap?.openState==='open'&&!snap.removed&&snap.running);
  },[session,retained]);
  const running=React.useSyncExternalStore(watch,runningNow,runningNow);
  return {signal,running,binding:retained?.connectionCount?session:null};
}
function useScene(ctx,page,changed,tr,binding) {
  const [version,bump]=useState(0),[data,put]=useState({scene:null,warning:'',info:'',busy:true});
  const baseline=useRef(null);
  const {management,workspaceId,sessionId,refreshKey,active,locale}=page;
  const reload=useCallback(()=>bump(n=>n+1),[]);
  useEffect(()=>{
    if(active===false){baseline.current=null;return;}
    let dead=false;
    const abort=new AbortController();
    const refresh=async()=>{
      put(old=>({...old,busy:true,warning:'',info:''}));
      const [graph,rt,doc]=await Promise.allSettled([
        Promise.resolve().then(()=>management.read('graph',{})).then(r=>{
          if(!Array.isArray(r?.value?.nodes)||!Array.isArray(r?.value?.edges))throw Error('graph');return r.value;
        }),
        getLayer(ctx,'runtime-memory',page,abort.signal),getLayer(ctx,'documents',page,abort.signal)
      ]);
      if(dead)return;
      const scene=buildScene(graph.value,rt.value,doc.value);
      const info=sourceInfo(graph.value,rt.value,doc.value,tr);
      const at=Date.now(),complete=!info.warning&&!info.info&&graph.value?.complete!==false&&
        !graph.value?.sources?.some(s=>s.complete===false);
      const snapshot={binding,changed,at,scene,complete};
      const keys=newLights(baseline.current,snapshot);baseline.current=snapshot;
      put({scene,...info,busy:false,births:{at,keys}});
    };
    refresh().catch(()=>{if(!dead){baseline.current=null;put({scene:null,busy:false,info:'',warning:tr('unavailable')});}});
    return ()=>{dead=true;abort.abort();};
  },[ctx,management,workspaceId,sessionId,refreshKey,active,locale,version,changed,tr,binding]);
  return [data,reload];
}
function StarPage({ctx,page,tr}) {
  const live=page.active!==false;
  const {signal,running,binding}=useSignal(ctx,page.sessionId,live);
  const [{scene,warning,info,busy,births},reload]=useScene(ctx,page,signal?.changed||0,tr,binding);
  const [p,setPrefs]=useState(getPrefs),[error,setError]=useState(''),[paused,setPaused]=useState(false);
  const motionQuery=useMemo(()=>window.matchMedia?.('(prefers-reduced-motion: reduce)'),[]);
  const [reduced,setReduced]=useState(!!motionQuery?.matches);
  useEffect(()=>{
    const sync=()=>setReduced(!!motionQuery?.matches);sync();
    motionQuery?.addEventListener('change',sync);
    return ()=>motionQuery?.removeEventListener('change',sync);
  },[motionQuery]);
  const [kind,setKind]=useState(null),[term,changeTerm]=useState(''),[selected,select]=useState(null),[hover,setHover]=useState(null);
  const [settings,showSettings]=useState(false),[zoom,setZoom]=useState(100),[full,setFull]=useState(false),[more,setMore]=useState(5);
  const [linkCount,setLinkCount]=useState(0);
  const [renderer,setRenderer]=useState(''),[immersive,setImmersive]=useState(false),[quiet,setQuiet]=useState(false),[tourHold,setTourHold]=useState(false);
  const backdrop=useRef(null),surface=useRef(null),idle=useRef(0),ownFull=useRef(false),immersiveBtn=useRef(null);
  const root=useRef(null),canvas=useRef(null),controller=useRef(null),input=useRef(null),settingsBtn=useRef(null),closePanel=useRef(null);
  const detailTitle=useRef(null),focusRelated=useRef(false);
  const query=term.trim().toLowerCase();
  const selection=scene?.byKey.get(selected);
  const current=scene?.byKey.get(hover?.key);
  const hits=useMemo(()=>scene?matchHits(scene,signal?.hits):new Map(),[scene,signal]);
  const [expired,setExpired]=useState(0);
  const now=Date.now(),recent=[...hits].filter(([,at])=>now-at>=0&&now-at<PULSE_MS);
  const hiddenHits=kind===null?0:recent.filter(([key])=>scene?.byKey.get(key)?.kind!==kind).length;
  const newCount=births?.keys.size&&now-births.at<3800?[...births.keys].filter(k=>kind===null||scene.byKey.get(k)?.kind===kind).length:0;
  useEffect(()=>{
    const next=Math.min(Math.min(...recent.map(([,at])=>at))+PULSE_MS,newCount?births.at+3800:Infinity)-Date.now();
    if(!Number.isFinite(next))return;
    const timer=setTimeout(()=>setExpired(v=>v+1),Math.max(16,next+1));return ()=>clearTimeout(timer);
  },[hits,expired,births,newCount]);
  const matches=useMemo(()=>scene?.nodes.filter(n=>(kind==null||n.kind===kind)&&(!query||n.terms.includes(query)||tr(TYPES[n.kind]).toLowerCase().includes(query)))||[],[scene,kind,query,tr,page.locale]);
  const matching=useMemo(()=>query?new Set(matches.map(n=>n.key)):null,[query,matches]);
  const index=matches.indexOf(selection);
  const pick=useCallback(key=>{select(key);setMore(5);showSettings(false);setHover(null);},[]);
  function locate(key){pick(key);controller.current?.center(key);}
  function next(){if(matches.length)locate(matches[(index+1)%matches.length].key);}
  function search(v){changeTerm(v);pick(null);controller.current?.home();}
  function save(settings){
    const next=prefs(settings);setPrefs(next);setError('');
    try {localStorage.setItem(SETTINGS_KEY,JSON.stringify(next));} catch {setError(tr('saveFail'));}
  }
  function update(k,v){if(k==='spin'||k==='drift')setPaused(false);save(changeViewPref(p,k,v));}
  function cancelPanel(){showSettings(false);(immersive?canvas:settingsBtn).current?.focus({preventScroll:true});}
  const reveal=useCallback(()=>{
    clearTimeout(idle.current);setQuiet(false);setTourHold(false);
    if(!live||!immersive||settings||selection||query||error||warning)return;
    idle.current=setTimeout(()=>{
      const focused=document.activeElement;
      if(root.current?.contains(focused)&&focused!==canvas.current&&focused!==root.current){setTourHold(true);return;}
      setQuiet(true);
    },3000);
  },[live,immersive,settings,selection,query,error,warning]);
  function returnCanvas(e){
    if(!immersive||!e.detail||settings||selection)return;
    const button=e.target.closest?.('.ms-mode button,.ms-tools button,.ms-head button');
    if(button&&button!==settingsBtn.current&&button!==immersiveBtn.current&&!button.closest('.ms-search')){
      canvas.current?.focus({preventScroll:true});reveal();
    }
  }
  useEffect(()=>{
    reveal();return ()=>clearTimeout(idle.current);
  },[reveal]);
  useLayoutEffect(()=>{
    const el=root.current;if(!el||!immersive)return;
    const above=Array.from(el.querySelectorAll(':scope > .ms-head, :scope > .ms-notice'));
    const below=Array.from(el.querySelectorAll(':scope > .ms-tools, :scope > .ms-credit'));
    const measure=()=>{
      const need=rows=>rows.reduce((s,n)=>s+n.offsetHeight+6,14)+'px';
      el.style.setProperty('--headroom',need(above));el.style.setProperty('--footroom',need(below));
    };
    const ro=new ResizeObserver(measure);[...above,...below].forEach(n=>ro.observe(n));measure();
    return ()=>{ro.disconnect();el.style.removeProperty('--headroom');el.style.removeProperty('--footroom');};
  },[immersive,p.mode,warning,error,info,scene]);
  function leaveImmersion(){
    setQuiet(false);setImmersive(false);clearTimeout(idle.current);
    if(ownFull.current&&document.fullscreenElement===root.current)document.exitFullscreen().catch(()=>{});
    ownFull.current=false;immersiveBtn.current?.focus({preventScroll:true});
  }
  function toggleImmersion(){
    if(immersive){leaveImmersion();return;}
    showSettings(false);setImmersive(true);setQuiet(false);canvas.current?.focus({preventScroll:true});
    if(!full&&root.current?.requestFullscreen){
      ownFull.current=true;
      root.current.requestFullscreen().catch(()=>{ownFull.current=false;});
    }
  }
  function escape(e){
    if(e.key!=='Escape')return;
    if(settings) cancelPanel();else if(selection){pick(null);canvas.current?.focus({preventScroll:true});}
    else if(immersive)leaveImmersion();else if(query)search('');else if(kind!==null)setKind(null);else if(!full)return;
    e.stopPropagation();
  }
  async function toggleFull(){
    try {
      if(document.fullscreenElement===root.current)await document.exitFullscreen();
      else await root.current.requestFullscreen();
    } catch {setError(tr('fullscreenFail'));}
  }
  useEffect(()=>{
    const fn=()=>{
      const current=document.fullscreenElement===root.current;setFull(current);
      if(!current){ownFull.current=false;setImmersive(false);setQuiet(false);}
    };document.addEventListener('fullscreenchange',fn);
    return ()=>document.removeEventListener('fullscreenchange',fn);
  },[]);
  useLayoutEffect(()=>{
    if(!live||!canvas.current)return;
    const c=createStarCanvas(canvas.current,pick,setHover,setZoom,setLinkCount,(key='plateFailed')=>setError(tr(key)),backdrop.current,surface.current,setRenderer);controller.current=c;
    return ()=>{c.dispose();controller.current=null;};
  },[live,pick,tr]);
  useLayoutEffect(()=>{
    controller.current?.update({scene:scene||noStars,p,selection:selection?.key,kind,matching,hits,tr,matches,reduced,births,immersive,quiet,panel:settings,running,paused});
  },[live,scene,p,selection,kind,matching,hits,tr,matches,page.locale,reduced,expired,births,immersive,quiet,settings,running,paused]);
  useEffect(()=>{if(settings)closePanel.current?.focus({preventScroll:true});},[settings]);
  useLayoutEffect(()=>{
    if(focusRelated.current)detailTitle.current?.focus({preventScroll:true});
    focusRelated.current=false;
  },[selected]);
  useEffect(()=>{if(!selection&&selected)pick(null);},[selection,selected,pick]);
  const b=(key,click,children=icon(key),extra={})=>h('button',{type:'button',className:'ms-btn',onClick:click,title:tr(key),'aria-label':tr(key),...extra},children);
  const dot=i=>h('span',{className:'ms-dot',style:{'--star':COLORS[i]},'aria-hidden':true});
  const group=(key,options)=>h('div',{className:'ms-seg',role:'group','aria-label':tr(key)},options.map(v=>b(v,()=>update(key,v),tr(v),{key:v,'aria-pressed':p[key]===v})));
  const toggle=k=>{
    const disabled=(k==='spin'||k==='drift')&&reduced,checked=!disabled&&p[k];
    return h('label',{key:k,className:'ms-line'},tr(k),h('input',{type:'checkbox',role:'switch','aria-checked':checked,checked,disabled,onChange:e=>update(k,e.target.checked)}));
  };
  const range=(k,lo,hi,unit=k==='max'?'':'%')=>{
    const value=String(p[k])+(unit&&unit!=='%'?' ':'')+unit;
    return h('label',{key:k,className:'ms-line'},tr(k),h('input',{type:'range',min:lo,max:hi,step:1,value:p[k],
      'aria-label':tr(k),'aria-valuetext':value,onChange:e=>update(k,Number(e.target.value))}),h('output',{'aria-hidden':true},value));
  };
  const tip=key=>h('p',{className:'ms-tip'},tr(key));
  const meteorPaused=Boolean(query||selection);
  const fixed=p.meteorMin===p.meteorMax;
  const gap=fixed?String(p.meteorMin):`${p.meteorMin}–${p.meteorMax}`;
  function tryMeteor(){
    cancelPanel();controller.current?.previewMeteor();
  }
  const settingsPanel=settings&&h('aside',{className:'ms-panel',role:'region','aria-label':tr('settings')},
    h('div',{className:'ms-row'},h('strong',null,tr('settings')),b('close',cancelPanel,icon('close'),{ref:closePanel})),
    h('h4',null,tr('mode')),group('mode',MODES),tip(p.mode==='galaxy'?'diskHint':p.mode==='neural'?'neuralHint':'cloudHint'),
    p.mode==='neural'&&p.lines==='off'&&tip('expandLinks'),
    h('h4',null,tr('core')),group('core',['planet','blackHole','lens']),p.core!=='planet'&&tip(p.flat?'flatHole':p.core==='lens'?'lensHint':'holeHint'),
    h('h4',null,tr('motion')),range('exposure',0,100),
    toggle('spin'),toggle('drift'),p.drift&&!reduced&&h(React.Fragment,null,range('minutes',2,30,tr('minuteUnit')),tip(paused?'manualPause':'driftHint')),
    h('div',{className:'ms-weather',role:'group','aria-label':tr('meteors')},
      h('div',{className:'ms-row ms-meteor'},h('label',{className:'ms-line'},tr('meteors'),
        h('input',{type:'checkbox',role:'switch','aria-checked':p.meteors&&!reduced,disabled:reduced,checked:p.meteors&&!reduced,onChange:e=>update('meteors',e.target.checked)})),
        p.meteors&&!reduced&&b('previewMeteor',tryMeteor,tr('previewMeteor'),{disabled:meteorPaused})),
      reduced?tip('meteorReduced'):p.meteors&&h(React.Fragment,null,
        range('meteorMin',1,METEOR_SECONDS,tr('secondsUnit')),range('meteorMax',1,METEOR_SECONDS,tr('secondsUnit')),
        range('meteorCount',1,METEOR_COUNT,tr('countUnit')),
        h('p',{className:'ms-tip'},tr(fixed?'meteorFixed':'meteorHint',{gap})),meteorPaused&&tip('meteorHeld'))),
    ['labels','dust','pulse'].map(toggle),
    h('h4',null,tr('lines')),group('lines',['all','focus','off']),p.lines==='focus'&&tip('focusHint'),
    p.lines!=='off'&&h(React.Fragment,null,range('alpha',10,100),range('threshold',0,100),range('max',1,12),toggle('topics'),toggle('temporal')),
    tip('linesHint'),tip('orbitHint'),tip(signal?'signalHint':'noSession'),tip('legendHint'),renderer&&p.mode!=='galaxy'&&renderer!=='galaxy'&&tip(renderer),h('div',{className:'ms-row'},b('resetPrefs',()=>{setPaused(false);save(prefs(null,reduced));},tr('resetPrefs')),h('small',null,tr('persist'))));
  const time=at=>at?new Date(at).toLocaleDateString(page.locale||undefined):tr('unknown');
  const field=(k,value)=>h('div',{className:'ms-line',key:k},h('span',null,tr(k)),h('span',null,value));
  const links=selection?.related.filter(e=>(p.topics||e.type!=='topic')&&(p.temporal||e.type!=='temporal'))||[];
  const detail=selection&&!settings&&h('aside',{key:selection.key,className:'ms-panel ms-detail',role:'region','aria-label':tr('details')},
    h('div',{className:'ms-row'},h('strong',{tabIndex:-1,ref:detailTitle,'aria-label':tr(TYPES[selection.kind])+' · '+selection.title},dot(selection.kind),tr(TYPES[selection.kind])),b('close',()=>{pick(null);canvas.current?.focus({preventScroll:true});})),
    selection.source==='doc'&&h('h4',null,selection.title),h('p',{className:'ms-summary'},selection.text),
    selection.tags.length>0&&h('div',{className:'ms-tags'},selection.tags.slice(0,12).map(s=>h('span',{key:s},s))),
    field('source',selection.body||tr(selection.source)),field('importance',selection.weight+' / 5'),field('created',time(selection.time)),
    field('active',time(Math.max(selection.last,hits.get(selection.key)||0))),hits.has(selection.key)&&field('recalled',new Date(hits.get(selection.key)).toLocaleString()),
    h('h4',null,tr('related')+' · '+links.length),!links.length&&tip('unlinked'),
    links.slice(0,more).map(e=>{
      const target=e.a===selection?e.b:e.a;
      return h('button',{key:target.key,type:'button',className:'ms-relation',title:target.title,onClick:()=>{focusRelated.current=true;setKind(null);changeTerm('');locate(target.key);}},
        dot(target.kind),h('span',null,target.title),h('small',null,tr(e.type==='temporal'?'temporalType':e.type)),icon('next'));
    }),links.length>more&&b('more',()=>setMore(m=>m+10),tr('more')));
  const starCount=scene?.nodes.length||0;
  const groupCount=useMemo(()=>!scene?0:kind===null?scene.clusters.length:scene.clusters.filter(g=>g.nodes.some(n=>n.kind===kind)).length,[scene,kind]);
  const linkStatus=p.lines==='off'?tr('hiddenLines'):p.lines==='focus'&&!selection&&!current?tr('focusLines'):linkCount+' '+tr('pairs');
  const notice=[info,scene?.total>CAP?tr('truncated'):''].filter(Boolean).join(' · ');
  const playing=(p.spin||p.drift)&&!paused,held=Boolean(selection||query||playing&&(settings||hover));
  const quietView=immersive&&quiet&&!selection&&!settings&&!query&&!warning&&!error;
  const home=()=>controller.current?.home();
  const immersionKey=immersive?'leave':'immerse';
  return h('section',{className:'ms-map',ref:root,onKeyDown:escape,'aria-label':tr('title'),'data-ms-build':'2.3.0',
      'data-immersive':immersive,'data-quiet':quietView,'data-mode':p.mode,'data-core':p.core,'data-renderer':renderer,
      onPointerMove:immersive?reveal:undefined,onPointerDownCapture:immersive?reveal:undefined,onFocusCapture:immersive?reveal:undefined,
      onKeyDownCapture:immersive?reveal:undefined,onClick:immersive?returnCanvas:undefined,onWheelCapture:immersive?reveal:undefined},
    h('style',null,styles),
    h('header',{className:'ms-head'},h('strong',{className:'ms-brand'},icon('title'),tr('title')),
      h('div',{className:'ms-seg ms-mode',role:'group','aria-label':tr('mode')},MODES.map(k=>b(k,()=>update('mode',k),h(React.Fragment,null,icon(k),tr(k)),{key:k,'aria-pressed':p.mode===k}))),
      h('div',{className:'ms-search'},icon('search'),h('input',{ref:input,value:term,placeholder:tr('search'),'aria-label':tr('search'),maxLength:120,
        onChange:e=>search(e.target.value),onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();next();}}}),
        query&&h('output',{'aria-live':'polite'},index<0?matches.length:`${index+1}/${matches.length}`),query&&b('next',next,icon('next'),{disabled:!matches.length}),term&&b('clear',()=>{search('');input.current?.focus();},icon('close'))),
      b('refresh',reload,icon('refresh'),{disabled:busy}),b('settings',()=>showSettings(v=>!v),[h('span',{key:'i',className:'ms-icon'},icon('settings')),h('span',{key:'s',className:'ms-wide'},tr('settings'))],{ref:settingsBtn,'aria-expanded':settings}),
      b(immersionKey,toggleImmersion,h(React.Fragment,null,icon(immersionKey),tr(immersionKey)),{ref:immersiveBtn,'aria-pressed':immersive}),
      !immersive&&b(full?'shrink':'expand',toggleFull)),
    notice&&h('div',{className:'ms-notice ms-info',role:'status'},h('span',null,notice)),
    warning&&h('div',{className:'ms-notice',role:'status'},h('span',null,warning),b('refresh',reload,tr('refresh'),{disabled:busy})),
    error&&h('div',{className:'ms-notice',role:'status'},h('span',null,error),b('close',()=>setError(''))),
    h('div',{className:'ms-space','aria-busy':busy},
      h('canvas',{ref:backdrop,className:'ms-sky','aria-hidden':true}),
      h('canvas',{ref:surface,className:'ms-field','aria-hidden':true}),
      h('canvas',{ref:canvas,className:'ms-input',tabIndex:0,'aria-label':tr('canvas')}),
      busy&&h('progress',{'aria-label':tr('loading'),className:'ms-progress'}),
      !starCount&&!settings&&h('div',{className:'ms-empty',role:'status'},h('strong',null,busy?tr('loading'):warning===tr('unavailable')?warning:tr('empty')),!busy&&!warning&&!info&&tip('emptyHint')),
      starCount>0&&h('div',{className:'ms-count'},h('span',null,(kind===null?starCount:scene.counts[kind])+' '+tr('stars')+'  ·  '+groupCount+' '+tr('groups')+'  ·  '+linkStatus),
        running&&h('span',{className:'ms-active'},tr('liveSession')),
        newCount>0&&h('span',{className:'ms-new',role:'status'},'✧ '+tr('formed')+' +'+newCount),
        p.pulse&&recent.length>0&&h('span',{className:'ms-live',role:'status'},'✦ '+tr('bloom')+' '+recent.length+(hiddenHits?' · '+tr('filteredHits')+' '+hiddenHits:''))),
      starCount>0&&!selection&&!settings&&h('div',{className:'ms-help'},query?(matches.length?matches.length+' '+tr('matches'):tr('noMatches')):immersive?tr(tourHold?'tourHold':!reduced&&p.spin&&!paused?'tourHint':'stillHint'):h(React.Fragment,null,h('span',{className:'ms-wide'},tr(p.flat?'pan':'pos')+' · '),tr('pick'))),
      current&&!settings&&!quietView&&h('div',{className:'ms-tooltip',style:{left:clamp(hover.x+14,6,Math.max(6,hover.width-235)),top:clamp(hover.y-51,6,hover.height-56)}},dot(current.kind),current.title),
      settingsPanel,detail),
    h('div',{className:'ms-tools'},
      h('div',{className:'ms-legend',role:'group','aria-label':tr('filter')},
        b('all',()=>{setKind(null);pick(null);controller.current?.home();},tr('all'),{'aria-pressed':kind===null}),
        TYPES.map((k,i)=>b(k,()=>{setKind(kind===i?null:i);pick(null);controller.current?.home();},h(React.Fragment,null,dot(i),tr(k)),{key:k,'aria-pressed':kind===i,title:tr(k)+' · '+(scene?.counts[i]||0),disabled:!scene?.counts[i]}))),
      h('div',{className:'ms-nav'},b(p.flat?'depth':'flat',()=>{controller.current?.home();update('flat',!p.flat);},p.flat?'2D':'3D'),
        b(reduced?'meteorReduced':held?(selection||query?'held':'motionHeld'):playing?'pause':'play',()=>p.spin||p.drift?setPaused(!paused):update('spin',true),icon(playing&&!held&&!reduced?'pause':'play'),{disabled:held||reduced}),
        b('minus',()=>controller.current?.zoom(.8)),b('reset',home,zoom+'%'),b('plus',()=>controller.current?.zoom(1.25)),b('reset',home))),
    p.mode==='galaxy'&&h('div',{className:'ms-credit'},h('a',{href:'https://esahubble.org/images/heic0602a/',target:'_blank',rel:'noopener noreferrer'},'M101 · Image: European Space Agency & NASA'),
      h('a',{href:'https://creativecommons.org/licenses/by/4.0/',target:'_blank',rel:'noopener noreferrer'},'CC BY 4.0'),h('span',null,tr('creditChange'))),
    h('span',{className:'ms-sr',role:'status'},selection?.title||''));
}
function installMap(ctx) {
  for(const [i,lang] of ['zh','en'].entries()) {
    const dict=Object.fromEntries(Object.entries(common).map(([key,v])=>[key,v[i]]));
    ctx.effect(()=>ctx.locale.register(NS,lang,dict));
  }
  const tr=ctx.locale.bind(NS);
  function MapSlot(page) {
    const key=JSON.stringify([page.workspaceId,page.sessionId,page.sourceInstanceKey]);
    return h(StarPage,{key,ctx,page,tr});
  }
  // A second primary page keeps the native space overview and search intact.
  installMemorySourceUI(ctx,{sourceTypeId:'memory-spaces',pages:[{
    id:'star-map',order:356,label:()=>tr('title'),component:MapSlot,
    navigation:{primary:true,group:'tools',glyph:'✧',stickyHeader:false,detail:()=>tr('intro')}
  }]});
}
