export const DEFAULT_PROMPT_R1 = `图1是产品原图，图2是场景图，请生成一张独立的1:1方形实拍风格图片。
以图2为底图，完整移除图2原有主体饰品，同时彻底清除图2自带的水印、文字、网址及边缘无关杂物，保留干净的背景、道具、构图和光线。
将图1中的主体饰品放在图2原主体位置，严格还原轮廓、金属色泽、镶嵌结构和宝石数量颜色，避免穿模和串色。
饰品数量、款式与配色严格与图1产品原图保持一致，不增不减。让比例、透视、反光和阴影自然一致，不添加文字和边框。`;

export const WHITEBG_PROMPT = `图1是产品原图，请生成一张1688电商标准1:1纯白底商品实拍图。
严格还原图1中主体饰品的轮廓、金属色泽、镶嵌结构和宝石数量颜色，数量、款式与配色严格与图1一致，彻底去除原图背景、手部、盒子及一切杂物。
纯白背景（#FFFFFF），饰品完整居中展示并占画面约75%，底部仅保留极淡的自然接触阴影，不添加文字、边框或水印。`;

export function buildScenePrompt(comments = []) {
  const clean = comments.map(c => String(c || '').trim()).filter(Boolean);
  if (!clean.length) return DEFAULT_PROMPT_R1;
  const merged = clean.length === 1
    ? clean[0]
    : clean.map((c, i) => (
        i === clean.length - 1
          ? `${i + 1}. 最新意见（优先）：${c}`
          : `${i + 1}. 上次意见：${c}`
      )).join('\n');

  return DEFAULT_PROMPT_R1.replace('请生成一张独立的', '请重新生成一张独立的') +
    `\n\n上次生成不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}

export function buildWhiteBgPrompt(comments = []) {
  const clean = comments.map(c => String(c || '').trim()).filter(Boolean);
  if (!clean.length) return WHITEBG_PROMPT;
  const merged = clean.length === 1
    ? clean[0]
    : clean.map((c, i) => (
        i === clean.length - 1
          ? `${i + 1}. 最新意见（优先）：${c}`
          : `${i + 1}. 上次意见：${c}`
      )).join('\n');

  return WHITEBG_PROMPT.replace('请生成一张', '请重新生成一张') +
    `\n\n上次生成不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}
