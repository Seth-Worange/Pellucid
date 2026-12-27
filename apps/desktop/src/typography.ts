const enMap: Record<string, string> = {
  system: "'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Inter Variable'",
  inter: "'Inter Variable', 'Inter', 'Segoe UI Variable Text', 'Segoe UI'",
  misans: "'MiSans Latin', 'Inter Variable', 'Segoe UI'",
  google: "'Google Sans', 'Roboto', 'Segoe UI'",
  sf: "'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial",
  arial: "Arial, 'Helvetica Neue'",
  verdana: "Verdana, 'DejaVu Sans'",
  georgia: "Georgia, 'Times New Roman'",
  mono: "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', Consolas",
};
const zhMap: Record<string, string> = {
  misans: "'MiSans SC', 'Microsoft YaHei UI', 'PingFang SC', 'Noto Sans SC', sans-serif",
  yahei: "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', sans-serif",
  dengxian: "'DengXian', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', sans-serif",
  heiti: "'SimHei', 'Heiti SC', 'STHeiti', 'Microsoft YaHei', sans-serif",
  pingfang: "'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC', 'DengXian', 'Microsoft YaHei UI', sans-serif",
  noto: "'Noto Sans SC', 'Source Han Sans SC', 'DengXian', 'Microsoft YaHei UI', sans-serif",
  serif: "'Noto Serif SC', 'Source Han Serif SC', 'STSong', 'SimSun', 'NSimSun', serif",
  kaiti: "'LXGW WenKai', 'KaiTi', 'STKaiti', 'Kaiti SC', serif",
  fangsong: "'FangSong', 'STFangsong', 'Noto Serif SC', serif",
};

export const noteFonts = [
  { id: 'system', zh: '跟随系统', en: 'System default', family: 'var(--ui-font)' },
  { id: 'misans', zh: 'MiSans', en: 'MiSans', family: zhMap.misans! },
  { id: 'sans', zh: '黑体 + Inter', en: 'Inter + Hei', family: enMap.inter + ', ' + zhMap.yahei },
  { id: 'serif', zh: '宋体 + Georgia', en: 'Georgia + Song', family: enMap.georgia + ', ' + zhMap.serif },
  { id: 'kai', zh: '楷体 + Palatino', en: 'Palatino + Kai', family: "'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, " + zhMap.kaiti },
] as const;

const uiSizeKey = 'pellucid-ui-font-size';
export function currentUiFontSize() {
  const value = Number(localStorage.getItem(uiSizeKey));
  return Number.isInteger(value) && value >= 12 && value <= 18 ? value : 14;
}

export function observeFontLoads() {
  const remeasure = () => window.dispatchEvent(new Event('pellucid-typography'));
  document.fonts.addEventListener('loadingdone', remeasure);
  return () => document.fonts.removeEventListener('loadingdone', remeasure);
}

const noteScaleKey = 'pellucid-note-scale';
export function currentNoteScale() {
  const value = Number(localStorage.getItem(noteScaleKey));
  return Number.isInteger(value) && value >= 85 && value <= 120 ? value : 100;
}
export function setNoteScale(value: number) {
  localStorage.setItem(noteScaleKey, String(value));
  document.documentElement.style.setProperty('--note-scale', String(currentNoteScale() / 100));
  window.dispatchEvent(new Event('pellucid-typography'));
}

const noteFontKey = 'pellucid-note-font';
export function currentNoteFont() {
  const id = localStorage.getItem(noteFontKey);
  return noteFonts.find(font => font.id === id) ?? noteFonts[0];
}

function applyNoteFont(font: typeof noteFonts[number]) {
  document.documentElement.dataset.noteFont = font.id;
  document.documentElement.style.setProperty('--note-font', font.family);
}

export function setNoteFont(font: typeof noteFonts[number]) {
  localStorage.setItem(noteFontKey, font.id);
  applyNoteFont(font);
  window.dispatchEvent(new Event('pellucid-typography'));
}

export function applyTypography(fontEn: string, fontZh: string, uiFontSize: number) {
  applyNoteFont(currentNoteFont());
  document.documentElement.style.setProperty('--note-scale', String(currentNoteScale() / 100));
  document.documentElement.style.setProperty('--ui-font-en', enMap[fontEn] || enMap.system!);
  document.documentElement.style.setProperty('--ui-font-zh', zhMap[fontZh] || zhMap.yahei!);
  document.documentElement.style.setProperty('--ui-font-size', `${uiFontSize}px`);
  localStorage.setItem('pellucid-font-en', fontEn);
  localStorage.setItem('pellucid-font-zh', fontZh);
  localStorage.setItem(uiSizeKey, String(uiFontSize));
  window.dispatchEvent(new Event('pellucid-typography'));
}
