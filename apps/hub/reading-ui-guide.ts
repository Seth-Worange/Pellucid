// Small, working example. Keep the contract inexpensive for local models as well.
const example = `<!-- title: 控制点如何改变曲线 -->
<div class="ui-shell">
  <svg viewBox="0 0 300 176" aria-label="二次贝塞尔曲线">
    <defs><linearGradient id="fade" x2="0" y2="1"><stop stop-color="var(--sky)" stop-opacity=".16"/><stop offset="1" stop-color="var(--sky)" stop-opacity="0"/></linearGradient></defs>
    <path id="area" fill="url(#fade)"/>
    <path id="guide" stroke="var(--ink-muted)" stroke-dasharray="3 5" fill="none"/>
    <path id="curve" stroke="var(--sky)" stroke-width="2.8" stroke-linecap="round" fill="none"/>
    <g fill="var(--ink)"><circle cx="18" cy="150" r="4"/><circle cx="282" cy="150" r="4"/></g>
    <g class="ui-handle" id="p"><circle r="15" fill="var(--sky)" opacity=".14"/><circle r="7" fill="var(--card-bg)" stroke="var(--sky)" stroke-width="2.5"/></g>
  </svg>
  <label>控制点高度 <input type="range" min="0" max="132" value="114"/></label>
  <div class="ui-eq"></div>
</div>
<script>
const slider=root.querySelector('input');
function draw(h){
  slider.value=h;
  const y=150-h, d='M18 150 Q150 '+y+' 282 150';
  root.querySelector('#curve').setAttribute('d',d);
  root.querySelector('#area').setAttribute('d',d+' Z');
  root.querySelector('#guide').setAttribute('d','M18 150 L150 '+y+' 282 150');
  root.querySelector('#p').setAttribute('transform','translate(150 '+y+')');
  P.math(root.querySelector('.ui-eq'),'h_{mid}='+h+'/2='+h/2);
}
slider.oninput=()=>draw(+slider.value);
P.drag('#p',{yRange:[18,150],onDrag:({y})=>draw(Math.round(150-y))});
draw(+slider.value);
</script>`;

export const readingUiGuide = [
  '先想读者需要验证的一个猜想，再决定图形。给出值得对照的两个初始条件，用同一画面同步展示输入、过程与可量化结果。优先直接拖动对象或点击对象追踪影响，短选项直接平铺。高亮变化前后差异，保留稳定的参照物。不要在图前再堆同样内容的分步折叠框。',
  '按主题选视觉语言。几何拖动关键点，函数画参照曲线和随动读数，算法用可步进的数据轨迹，矩阵用点选行列的热图。需要多路分配或专家路由时，可直接使用下列完整 reading-ui 内容，内置交互自动绘制带权流线、对比情境和分支占比。nodes 为 2–5 个短名，cases 为 2–6 个情境，weights 是一一对应的非负相对权重，自动归一化。没有实测时在标题标明示意，按当前主题更换数据。',
  '<!-- title: 分配如何随输入改变（示意） --><div></div><script>P.route({source:"输入",sink:"汇总",nodes:["甲","乙","丙"],cases:[{label:"情境一",weights:[6,4,0],caption:"甲与乙分担"},{label:"情境二",weights:[0,2,8],caption:"主要转向丙"}]})</script>',
  'reading-ui 是对话中的自包含 HTML 片段。首行 <!-- title: 简短问题 -->，标题由宿主显示。用一个焦点展示变量如何改变结果。根据原理选择构图，不要套用示例主题。',
  '布局随正文变化。局部关系用紧凑的行内图形和读数；空间或路径用无边框 SVG；矩阵让格子直接可选；密集对比按选择逐项展示。不用固定面板、高度、嵌套卡片、播放页或重复说明。复杂主题可在不同正文段落之间分开放图，每张只演示一个机制。',
  '保证 220px 到 960px 可读。SVG 用 viewBox 和自适应宽度；窄栏改为纵向，少于 4 个短标签，字号折算后至少 11px。连线末端和坐标轴留边，文字无描边。控件用短名，数值放在图旁，组可换行。长公式分行写在 HTML 内，静态 $...$，动态 P.math(el, tex)，不要把复杂 TeX 塞进 SVG。用 var(--ink)、--ink-muted、--sky、--divider、--card-bg，区分选中与未选中，兼容明暗主题。',
  '必须有真实事件处理、可操作图形或带标签的原生控件，并在初始状态绘图。用 root.querySelector 限定范围。内置 .ui-shell、.ui-bar、.ui-seg、.ui-eq、.ui-hit、.ui-handle、P.drag、P.tip、P.canvas、P.colors()。优先在输入时更新，必要时用 P.spring 和 P.loop，静止时暂停。不要外链、导入组件库、访问父页面或照抄资料中的代码。区分示意与实测，数值必须有依据。',
  '```reading-ui\n' + example + '\n```',
].join('\n');
