const uiExample = `<!-- title: 注意力权重与温度缩放 -->
<style>
.kv-box{fill:var(--card-bg);stroke:var(--divider);stroke-width:1.25}
.kv-lbl{font-size:12px;font-weight:600;fill:var(--ink)}
.kv-sub{font-size:11px;font-family:var(--ui-font-mono);fill:var(--ink-muted)}
.ch-bg{fill:none;stroke:var(--divider);stroke-width:1.3;opacity:.48}
.ch-fg{fill:none;stroke-linecap:round;transition:opacity 180ms ease}
.ctrl-t{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--ink-secondary);margin-left:auto}
.ctrl-t input{width:96px}
.ctrl-t output{font-family:var(--ui-font-mono);font-weight:600;color:var(--ink);min-width:30px;text-align:right}
</style>
<div class="ui-shell">
  <div class="ui-bar">
    <div class="ui-seg" role="group" aria-label="温度预设">
      <button type="button" data-temp="0.35">聚焦 $T=0.35$</button>
      <button type="button" data-temp="0.8" class="is-active">均衡 $T=0.8$</button>
      <button type="button" data-temp="2.0">平缓 $T=2.0$</button>
    </div>
    <label class="ctrl-t">$T$ <input type="range" data-t min="0.25" max="2.4" step="0.05" value="0.8"><output data-tv>0.80</output></label>
  </div>
  <div class="ui-canvas-wrap">
    <svg viewBox="0 0 540 198" role="img" aria-label="可拖拽打分与可点击聚焦的注意力权重图解">
      <path id="p0" class="ch-bg" d="M198 39 C268 39, 290 99, 356 99"/>
      <path id="p1" class="ch-bg" d="M198 99 C268 99, 290 99, 356 99"/>
      <path id="p2" class="ch-bg" d="M198 159 C268 159, 290 99, 356 99"/>
      <path id="f0" class="ch-fg" stroke="var(--sky)" d="M198 39 C268 39, 290 99, 356 99"/>
      <path id="f1" class="ch-fg" stroke="var(--sage)" d="M198 99 C268 99, 290 99, 356 99"/>
      <path id="f2" class="ch-fg" stroke="var(--amber)" d="M198 159 C268 159, 290 99, 356 99"/>
      <circle id="d0" r="4" fill="var(--sky)"/>
      <circle id="d1" r="4" fill="var(--sage)"/>
      <circle id="d2" r="4" fill="var(--amber)"/>
      <g class="ui-hit" data-tok="0" role="button" tabindex="0" aria-pressed="false" aria-label="聚焦 K1">
        <rect class="kv-box" x="14" y="14" width="184" height="50" rx="10"/>
        <circle cx="27" cy="28" r="3.5" fill="var(--sky)"/>
        <text class="kv-lbl" x="37" y="32">$K_1, V_1$</text>
        <text class="kv-sub" x="186" y="32" text-anchor="end" data-meta="0">s=2.4 · 0%</text>
        <line x1="30" y1="50" x2="178" y2="50" stroke="var(--track)" stroke-width="4.5" stroke-linecap="round"/>
        <line id="sb0" x1="30" y1="50" x2="130" y2="50" stroke="var(--sky)" stroke-width="4.5" stroke-linecap="round"/>
        <circle id="h0" class="ui-handle" data-idx="0" cx="130" cy="50" r="6.5" fill="var(--card-bg)" stroke="var(--sky)" stroke-width="2.4" aria-label="调节 s1"/>
      </g>
      <g class="ui-hit" data-tok="1" role="button" tabindex="0" aria-pressed="false" aria-label="聚焦 K2">
        <rect class="kv-box" x="14" y="74" width="184" height="50" rx="10"/>
        <circle cx="27" cy="88" r="3.5" fill="var(--sage)"/>
        <text class="kv-lbl" x="37" y="92">$K_2, V_2$</text>
        <text class="kv-sub" x="186" y="92" text-anchor="end" data-meta="1">s=1.1 · 0%</text>
        <line x1="30" y1="110" x2="178" y2="110" stroke="var(--track)" stroke-width="4.5" stroke-linecap="round"/>
        <line id="sb1" x1="30" y1="110" x2="92" y2="110" stroke="var(--sage)" stroke-width="4.5" stroke-linecap="round"/>
        <circle id="h1" class="ui-handle" data-idx="1" cx="92" cy="110" r="6.5" fill="var(--card-bg)" stroke="var(--sage)" stroke-width="2.4" aria-label="调节 s2"/>
      </g>
      <g class="ui-hit" data-tok="2" role="button" tabindex="0" aria-pressed="false" aria-label="聚焦 K3">
        <rect class="kv-box" x="14" y="134" width="184" height="50" rx="10"/>
        <circle cx="27" cy="148" r="3.5" fill="var(--amber)"/>
        <text class="kv-lbl" x="37" y="152">$K_3, V_3$</text>
        <text class="kv-sub" x="186" y="152" text-anchor="end" data-meta="2">s=0.3 · 0%</text>
        <line x1="30" y1="170" x2="178" y2="170" stroke="var(--track)" stroke-width="4.5" stroke-linecap="round"/>
        <line id="sb2" x1="30" y1="170" x2="68" y2="170" stroke="var(--amber)" stroke-width="4.5" stroke-linecap="round"/>
        <circle id="h2" class="ui-handle" data-idx="2" cx="68" cy="170" r="6.5" fill="var(--card-bg)" stroke="var(--amber)" stroke-width="2.4" aria-label="调节 s3"/>
      </g>
      <rect class="kv-box" x="356" y="34" width="170" height="130" rx="12"/>
      <text class="kv-lbl" x="372" y="58">$O = \\sum w_i V_i$</text>
      <rect x="372" y="74" width="102" height="10" rx="5" fill="var(--track)"/>
      <rect id="b0" x="372" y="74" width="60" height="10" rx="5" fill="var(--sky)"/>
      <text class="kv-sub" id="bp0" x="514" y="83" text-anchor="end">0%</text>
      <rect x="372" y="104" width="102" height="10" rx="5" fill="var(--track)"/>
      <rect id="b1" x="372" y="104" width="24" height="10" rx="5" fill="var(--sage)"/>
      <text class="kv-sub" id="bp1" x="514" y="113" text-anchor="end">0%</text>
      <rect x="372" y="134" width="102" height="10" rx="5" fill="var(--track)"/>
      <rect id="b2" x="372" y="134" width="12" height="10" rx="5" fill="var(--amber)"/>
      <text class="kv-sub" id="bp2" x="514" y="143" text-anchor="end">0%</text>
    </svg>
  </div>
  <div class="ui-eq" data-eq></div>
</div>
<script>
const scores=[2.1, 1.4, 0.6], xMin=30, xMax=178, sMin=-1, sMax=4;
let T=0.8, focus=-1;
const tokEls=[0,1,2].map(i=>root.querySelector('[data-tok="'+i+'"]'));
const paths=[0,1,2].map(i=>root.querySelector('#p'+i));
const flows=[0,1,2].map(i=>root.querySelector('#f'+i));
const dots=[0,1,2].map(i=>root.querySelector('#d'+i));
const sbars=[0,1,2].map(i=>root.querySelector('#sb'+i));
const handles=[0,1,2].map(i=>root.querySelector('#h'+i));
const bars=[0,1,2].map(i=>root.querySelector('#b'+i));
const bps=[0,1,2].map(i=>root.querySelector('#bp'+i));
const metas=[0,1,2].map(i=>root.querySelector('[data-meta="'+i+'"]'));
const eqEl=root.querySelector('[data-eq]');
const slider=root.querySelector('[data-t]'), tv=root.querySelector('[data-tv]');
const sw=[0,1,2].map(()=>P.spring(0.33,{stiffness:16}));
const sToX=s=>P.remap(s,sMin,sMax,xMin,xMax);
const xToS=x=>P.remap(x,xMin,xMax,sMin,sMax);
function softmax(){
  const mx=Math.max(...scores);
  const ex=scores.map(s=>Math.exp((s-mx)/T));
  const sum=ex.reduce((a,b)=>a+b,0);
  return ex.map(v=>v/sum);
}
function syncTargets(immediate){
  const w=softmax();
  w.forEach((wi,i)=>{
    if(immediate) sw[i].jump(wi); else sw[i].set(wi);
    const x=sToX(scores[i]);
    handles[i].setAttribute('cx',x.toFixed(1));
    sbars[i].setAttribute('x2',x.toFixed(1));
    metas[i].textContent='s='+scores[i].toFixed(1)+' · '+Math.round(wi*100)+'%';
    const dim=focus>=0&&focus!==i;
    tokEls[i].classList.toggle('is-selected',focus===i);
    tokEls[i].classList.toggle('is-dim',dim);
    tokEls[i].setAttribute('aria-pressed',String(focus===i));
  });
  if(focus>=0){
    const k=focus+1, sk=scores[focus].toFixed(2), wk=(w[focus]*100).toFixed(1);
    P.math(eqEl,'w_'+k+' = \\\\frac{e^{'+sk+'/'+T.toFixed(2)+'}}{\\\\sum_{j=1}^{3} e^{s_j/'+T.toFixed(2)+'}} = '+wk+'\\\\%');
  }else{
    P.math(eqEl,'w_i = \\\\frac{e^{s_i/'+T.toFixed(2)+'}}{\\\\sum_j e^{s_j/'+T.toFixed(2)+'}} \\\\;\\\\Rightarrow\\\\; w = ['+w.map(v=>v.toFixed(2)).join(',\\\\,')+']');
  }
}
P.drag('.ui-handle',{
  xRange:[xMin,xMax],
  onDrag({x,el}){
    const i=+el.dataset.idx;
    scores[i]=Math.round(xToS(x)*10)/10;
    syncTargets(false);
  },
});
tokEls.forEach((el,i)=>{
  const toggle=()=>{ focus=focus===i?-1:i; syncTargets(false); };
  el.addEventListener('click',toggle);
  el.addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key===' '){ e.preventDefault(); toggle(); } });
});
P.tip('[data-tok]',el=>{
  const i=+el.dataset.tok, w=softmax();
  return '$K_'+(i+1)+':\\\\; s_'+(i+1)+'='+scores[i].toFixed(1)+',\\\\; w_'+(i+1)+'='+(w[i]*100).toFixed(1)+'\\\\%$';
});
function setTemp(v,immediate){
  T=P.clamp(v,0.25,2.4);
  slider.value=T.toFixed(2);
  tv.textContent=T.toFixed(2);
  root.querySelectorAll('[data-temp]').forEach(b=>b.classList.toggle('is-active',Math.abs(+b.dataset.temp-T)<0.12));
  syncTargets(immediate);
}
slider.addEventListener('input',()=>setTemp(+slider.value,false));
root.querySelectorAll('[data-temp]').forEach(b=>b.addEventListener('click',()=>setTemp(+b.dataset.temp,false)));
setTemp(0.8,true);
P.loop((dt,elapsed)=>{
  sw.forEach((sp,i)=>{
    const wi=sp.step(dt);
    const dim=focus>=0&&focus!==i;
    flows[i].setAttribute('stroke-width',(1.5+wi*6.5).toFixed(2));
    flows[i].setAttribute('opacity',(dim?0.12:0.26+wi*0.74).toFixed(2));
    const pt=P.svgPt(paths[i],(elapsed*(0.28+wi*0.42)+i*0.33)%1);
    dots[i].setAttribute('cx',pt.x.toFixed(1));
    dots[i].setAttribute('cy',pt.y.toFixed(1));
    dots[i].setAttribute('r',(2.4+wi*4.2).toFixed(1));
    dots[i].setAttribute('opacity',(dim?0.12:0.35+wi*0.65).toFixed(2));
    bars[i].setAttribute('width',Math.max(4,wi*102).toFixed(1));
    bars[i].setAttribute('opacity',dim?'0.28':'1');
    bps[i].textContent=Math.round(wi*100)+'%';
  });
});
</script>`;

export const readingUiGuide = [
  '当讲解概念、架构、算法机制、内存/数据流、注意力、概率分布、数学公式或物理过程时，优先输出一个自包含的 reading-ui 围栏（沙箱 HTML/CSS/SVG/Canvas/JS 直接操纵交互图解）。纯简单一维单变量曲线可用 reading-widget。',
  '【核心铁律：直接操纵交互（ChatGPT / Gemini 范式），双重禁止“文字卡片 PPT”与“纯自动播放视频”】',
  '1. 用户必须能直接动手操作图形本身（Direct Manipulation）：严禁做一个只能干看、最多只带一个播放/暂停键的被动循环动画！画布里的核心元素必须“可点、可拖、可悬停、可调参”——用户拖动图形手柄、点击节点/Tile/Token、悬停查看数值、滑动关键参数或切换对比方案时，几何图形、连线、计量条与带入实时数值的 KaTeX 公式立即同步响应，并配合平滑阻尼过渡动效（`P.spring` / `P.loop`）。',
  '2. 严禁图内堆砌解说文字：禁止放底部 `.ui-detail` 长段解说框，禁止在节点/卡片里写多行解释句子。图内文字严格限于「1–4 字短标签 / 数学符号」+「实时带入数值的 KaTeX 公式（`.ui-eq`）」+「悬停浮窗数值（`P.tip`）」+「参数/计量条」。完整文字解释全部写在围栏外 1–3 句精炼 Markdown 正文中并附 [E1]/[W1] 证据编号，做到“正文给结论、图解让用户亲手试出原理、互不复述”。',
  '3. 按题目选择最贴合的交互形态（不套固定模板，超过 70% 面积留给核心 `<svg>` / `<canvas>` 舞台 `.ui-canvas-wrap`）：',
  '   - **范式 A｜参数与公式实验室**（数学、物理、缩放律、分布、损失函数）：在 SVG/Canvas 中放可直接拖拽的控制点/手柄（`P.drag`）+ 1–3 个与图形/公式同色的参数滑块（`.ui-params` / `.ui-param`，用 `--param-color` 同色联动）+ 预设对比（`.ui-seg`）+ 实时代入参数的 KaTeX 公式（`.ui-eq`）。',
  '   - **范式 B｜可点击机制沙盒**（算法、架构、显存分块、数据流、状态机）：SVG 中每个关键模块、矩阵 Tile、Token 或阶段都设为可点击（`.ui-hit`）与可悬停（`P.tip`）——点击任意节点/Tile 即以平滑响应动画演示它触发的数据流与计算，并配方案对比开关（如「朴素 vs 优化」）或核心参数（如块大小 $B$）；若需要串联回放，可额外附一个「单步 / 演示」辅助按钮，但绝不能只有播放键。',
  '   - **范式 C｜交互式矩阵 / 热力图 / 注意力浏览器**（Attention、卷积核、混淆矩阵、特征映射）：点击或悬停任意 Token、行或网格即高亮对应权重连线、感受野或归一化项，支持切换遮罩/核/温度等开关并实时更新 KaTeX 与数值条。',
  '4. 响应式动效优先于被动轮播：优先使用 `P.spring(init)` + `P.loop((dt, elapsed) => ...)` 让每次点击、拖拽或切模式都产生丝滑的物理过渡，可叠加轻量的实时权重流粒子，使界面既鲜活又完全由用户掌控。',
  '5. 公式排版（内置离线 KaTeX 引擎）：HTML 文本中的 `$...$` / `$$...$$` / `\\(...\\)` 会自动渲染为高清 KaTeX 公式；动态代入数值更新公式请调用 `P.math(el, tex)` 或 `P.math(el, tex, true)`（带缓存零闪烁，放入 `.ui-eq`）。SVG `<text>` 中优先放极短符号（支持 `$Q_i$` / `$S_{ij}$` 自动转上下标 `<tspan>`），分式/求和/矩阵放 `.ui-eq` 或 `P.tip` 中。',
  '6. 内置沙箱样式原语与微运行时 `P`（已直接注入脚本作用域，与 `root`、`math`、`renderMath`、`katex` 同级，严禁加载任何外链脚本/样式/图片/iframe）：',
  '   - 样式类：`.ui-shell`、`.ui-bar`、`.ui-seg`、`.ui-canvas-wrap`、`.ui-eq`、`.ui-params` / `.ui-param`（含 `.ui-param-head` / `.ui-param-val`，支持 `--param-color`）、`.ui-meters`、`.ui-hit`（可点击 SVG/HTML 元素，支持 `.is-selected` / `.is-dim`）、`.ui-handle`（可拖拽手柄）；',
  '   - `P.drag(sel, { xRange, yRange, onStart, onDrag, onEnd })`：直接在 SVG/Canvas 上拖拽控制点/滑条（自动转换 SVG `viewBox` 坐标并处理指针捕获）；',
  '   - `P.tip(sel, (el) => "...")`：悬停或聚焦任意图元时显示智能防裁切浮动检查卡（自动渲染 `$...$` KaTeX）；',
  '   - `P.spring(init, { stiffness, damping })`：响应点击/拖拽的平滑阻尼插值器（`.set(v)`、`.jump(v)`、`.step(dt)`、`.value`）；',
  '   - `P.loop((dt, elapsed) => ...)`、`P.canvas(sel, (ctx, w, h, colors) => ...)`、`P.svgPt(pathEl, t)`、`P.ease.*`、`P.lerp`、`P.clamp`、`P.remap`、`P.colors()`、`P.timeline(...)`（仅作辅助回放，不得单独构成全部交互）。',
  '7. 主题、防重叠与极简协议：首行写 `<!-- title: 短标题 -->`（外层标题栏由宿主渲染，图内勿重复写标题）；严禁硬编码 `#fff`/`#000` 等固定明暗色，全部使用主题 CSS 变量或 `P.colors()`；SVG 留足安全边距且严禁文字压线出框；不写“点击试试”“拖动滑块”等操作提示语，用清晰的视觉手柄与控件自解释；适配 300px 侧栏与 960px 放大窗口且无滚动条；仅使用实证数据或明确定性示意。',
  '以下示例展示了「画布直接拖拽手柄 + 点击聚焦节点 + 悬停 KaTeX 检查卡 + 温度预设/滑块 + 响应式平滑动效」范式，真实回答请结合当前题目量身设计专属交互舞台：',
  '```reading-ui\n' + uiExample + '\n```',
].join('\n');
