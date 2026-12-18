export const DEFAULT_PROMPTS = {
  scene: `图1是产品原图，图2是场景图，请生成一张独立的1:1方形实拍风格图片。
以图2为底图，完整移除图2原有主体饰品，同时彻底清除图2自带的水印、文字、网址及边缘无关杂物，保留干净的背景、道具、构图和光线。
将图1中的主体饰品放在图2原主体位置，严格还原轮廓、金属色泽、镶嵌结构和宝石数量颜色，避免穿模和串色。
饰品数量、款式与配色严格与图1产品原图保持一致，不增不减。让比例、透视、反光和阴影自然一致，不添加文字和边框。`,

  whiteBg: `图1是产品原图，请生成一张1688电商标准1:1纯白底商品实拍图。
严格还原图1中主体饰品的轮廓、金属色泽、镶嵌结构和宝石数量颜色，数量、款式与配色严格与图1一致，彻底去除原图背景、手部、盒子及一切杂物。
纯白背景（#FFFFFF），饰品完整居中展示并占画面约75%，底部仅保留极淡的自然接触阴影，不添加文字、边框或水印。`,

  skuAnalyze: `你是1688饰品电商选品视觉分析助手。请仔细观察图片中的所有饰品，判断一共包含几个不同的独立SKU，并按从左到右、从上到下的顺序逐一列出。

拆分规则：
1. 颜色、电镀色、宝石色或款式不同的饰品，分别算作独立SKU（例如金白、金粉、金绿、银白、银粉、银绿共6个SKU）。
2. 两只完全同款同色的成对耳饰算作1个SKU（不要把一对拆成左右两只）。
3. 忽略纯背景道具（如托盘、盒子、纸张、手部）。

只返回严格JSON，不要输出任何额外解释文字，格式如下：
{
  "total": 6,
  "items": [
    {
      "sku_name": "金色白钻",
      "position": "上排最左侧",
      "desc": "金色链条配金色底座白色水滴宝石蝴蝶项链",
      "unit": "单条"
    }
  ]
}`,

  skuSplit: `图1是多款饰品合照，请从中拆出一张独立的1:1方形单品SKU实拍图。
只保留图1中位于【{{position}}】的【{{desc}}】（{{unit}}），严格还原该件饰品的轮廓造型、金属色泽、链条结构、宝石颗数和颜色，不能串色或变形。
彻底移除图1中其余所有饰品、吊坠和多余链条，用原背景材质自然无缝补齐空位。
完整保留图1原有的背景材质、道具、光线和阴影质感不变；将保留的这一件目标饰品自然放到画面居中并适度放大至单品展示合适比例，避免空旷偏边。不添加文字、水印或边框。`
};

export function getEffectivePrompts(customPrompts = {}) {
  const src = customPrompts || {};
  return {
    scene: (src.scene && String(src.scene).trim()) ? String(src.scene).trim() : DEFAULT_PROMPTS.scene,
    whiteBg: (src.whiteBg && String(src.whiteBg).trim()) ? String(src.whiteBg).trim() : DEFAULT_PROMPTS.whiteBg,
    skuAnalyze: (src.skuAnalyze && String(src.skuAnalyze).trim()) ? String(src.skuAnalyze).trim() : DEFAULT_PROMPTS.skuAnalyze,
    skuSplit: (src.skuSplit && String(src.skuSplit).trim()) ? String(src.skuSplit).trim() : DEFAULT_PROMPTS.skuSplit
  };
}

function formatCommentChain(comments = []) {
  const clean = (comments || []).map(c => String(c || '').trim()).filter(Boolean);
  if (!clean.length) return '';
  if (clean.length === 1) return clean[0];
  return clean.map((c, i) => (
    i === clean.length - 1
      ? `${i + 1}. 最新意见（优先）：${c}`
      : `${i + 1}. 上次意见：${c}`
  )).join('\n');
}

export function buildScenePrompt(comments = [], customPrompts = {}) {
  const base = getEffectivePrompts(customPrompts).scene;
  const merged = formatCommentChain(comments);
  if (!merged) return base;
  return base.replace('请生成一张独立的', '请重新生成一张独立的') +
    `\n\n上次生成不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}

export function buildWhiteBgPrompt(comments = [], customPrompts = {}) {
  const base = getEffectivePrompts(customPrompts).whiteBg;
  const merged = formatCommentChain(comments);
  if (!merged) return base;
  return base.replace('请生成一张', '请重新生成一张') +
    `\n\n上次生成不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}

export function buildSkuAnalyzePrompt(customPrompts = {}) {
  return getEffectivePrompts(customPrompts).skuAnalyze;
}

export function buildSkuSplitPrompt(item = {}, comments = [], customPrompts = {}) {
  const tpl = getEffectivePrompts(customPrompts).skuSplit;
  const filled = tpl
    .replaceAll('{{position}}', String(item.position || '目标位置'))
    .replaceAll('{{desc}}', String(item.desc || item.skuName || '目标饰品'))
    .replaceAll('{{unit}}', String(item.unit || '单件'))
    .replaceAll('{{sku_name}}', String(item.skuName || ''));
  const merged = formatCommentChain(comments);
  if (!merged) return filled;
  return filled +
    `\n\n上次拆分不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}
