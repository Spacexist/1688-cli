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
完整保留图1原有的背景材质、道具、光线和阴影质感不变；将保留的这一件目标饰品自然放到画面居中并适度放大至单品展示合适比例，避免空旷偏边。不添加文字、水印或边框。`,

  pinban: `你是专业珠宝饰品电商产品摄影师。请将输入的多张白底独立饰品配件，严格按照从上到下的垂直顺序，用【{{metal}}】金属椭圆开口连接环自然扣接，合成一张独立的1:1纯白底（#FFFFFF）高清商业产品实拍图。

零件顺序与对应关系：
{{parts_desc}}

组装要求：
1. 严格还原每张输入零件图本身的轮廓造型、宝石切面、镶爪结构、颗数与颜色细节，绝对不得篡改配件形状或遗漏部件；
2. 所有金属结构及连接环统一呈现【{{metal}}】电镀质感，各层之间通过圆环自然物理穿扣连接，不得悬空或错位穿模；
3. 底部吊坠相对顶部主件的比例协调（相对比例约 {{scale}}%），整件成品垂直居中摆放，占画面约 78%，纯白背景（#FFFFFF）影棚柔光，不添加文字、边框或水印。`,

  recolorDetect: `你是专业珠宝饰品视觉分析助手。请仔细观察图1中的白底饰品，识别出所有可独立改色的「宝石/锆石/装饰主石」位置和「金属电镀」区域，并返回它们在图片中的精确百分比中心坐标（x: 0-100 从左到右，y: 0-100 从上到下）。

识别规则：
1. 每颗肉眼可独立区分的主宝石/花瓣宝石单独列一项，按从上到下、从左到右编号（例如四瓣花列出4颗：上、左、右、下；单颗方钻只列1颗）。
2. 细碎密镶微钻如果成排/成圈不可单颗区分，可合并为一个区域说明。
3. 金属电镀区列出1~2处主要金属结构（如主体耳扣环、花爪底座/蛇身托）。
4. x、y 坐标尽量精确落在对应宝石或金属区域的视觉中心。

只返回严格JSON，不要输出任何额外解释文字，格式如下：
{
  "gemZones": [
    { "label": "上", "position": "花朵正上方花瓣宝石", "shape": "圆形切面", "current": "白钻", "x": 50, "y": 42 }
  ],
  "metalZones": [
    { "label": "耳扣环", "position": "饰品外框金属环", "current": "银色", "x": 38, "y": 24 }
  ]
}`,

  recolorGen: `图1是白底饰品原图，请严格以图1为唯一基准，生成一张独立的1:1纯白底（#FFFFFF）商业产品实拍图。
严格保持图1中饰品的整体轮廓、视角透视、尺寸比例、金属结构、宝石颗数、镶爪细节、光影反光与纯白背景 100% 不变，仅执行以下精确的电镀层与宝石改色/换材质操作：
{{instructions}}
严格遵守：不得增减宝石颗数，不得改变饰品造型；未要求改色的部位必须严格保持图1原有颜色与通透度，绝不串色。不添加文字、边框或水印。`
};

export function getEffectivePrompts(customPrompts = {}) {
  const src = customPrompts || {};
  const pick = (k) => (src[k] && String(src[k]).trim()) ? String(src[k]).trim() : DEFAULT_PROMPTS[k];
  return {
    scene: pick('scene'),
    whiteBg: pick('whiteBg'),
    skuAnalyze: pick('skuAnalyze'),
    skuSplit: pick('skuSplit'),
    pinban: pick('pinban'),
    recolorDetect: pick('recolorDetect'),
    recolorGen: pick('recolorGen')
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

export function buildPinbanPrompt({ metal = '银色', scale = 100, partsDesc = '', hasDraft = false, hasRef = false, jointDesc = '' } = {}, comments = [], customPrompts = {}) {
  let filled;
  if (hasDraft) {
    const refLine = hasRef
      ? `图2仅作为【真实珠宝扣环的 3D 穿插工艺与金属光泽示范】（严禁抄袭图2的耳饰款式或宝石，成图里的所有饰品零件必须 100% 严格来自图1）。`
      : '';
    filled = `图1是本次需要拼装的饰品零件竖排分解图（零件已按精确比例沿中轴线排好，彼此间留有干净白缝，造型 100% 完整无遮挡）。${refLine}
请严格以图1中的零件为唯一造型基准，将这些竖排的零件沿垂直中轴线自然收拢、消除白缝，扣接成一件完整的 1:1 纯白底（#FFFFFF）商业珠宝成品实拍图：
1. 【零件 100% 保真】严格保持图1中上、中、下每一个饰品零件的外形轮廓、钻石切面、镶爪数量与相对大小比例完全不变，绝不重画变形，也绝不混入图2的造型；
2. 【严格按物理扣环规则合扣】${hasRef ? '参考图2真实珠宝扣环的 3D 前后穿插遮挡、环壁粗细与圆润倒角质感，' : ''}将图1中各零件收拢扣接：
${jointDesc}
3. 【统一电镀与光泽】全件所有金属主体、镶爪与连接环统一电镀为【${metal}】高光镜面质感，反光自然连贯；
4. 【纯净白底】背景为绝对纯白（#FFFFFF），构图垂直居中，无多余杂物、无文字水印、无穿模畸形。`;
  } else {
    const tpl = getEffectivePrompts(customPrompts).pinban;
    filled = tpl
      .replaceAll('{{metal}}', String(metal || '银色'))
      .replaceAll('{{scale}}', String(scale || 100))
      .replaceAll('{{parts_desc}}', String(partsDesc || ''));
  }
  const merged = formatCommentChain(comments);
  if (!merged) return filled;
  return filled +
    `\n\n上次拼版不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}

export function buildRecolorDetectPrompt(customPrompts = {}) {
  return getEffectivePrompts(customPrompts).recolorDetect;
}

function areaFromXY(x, y) {
  const col = x < 38 ? '左侧' : (x > 62 ? '右侧' : '中部');
  const row = y < 38 ? '上方' : (y > 62 ? '下方' : '中间');
  if (col === '中部' && row === '中间') return '画面中心';
  if (col === '中部') return `正${row}`;
  if (row === '中间') return `正${col}`;
  return `${col.replace('侧', '')}${row.replace('方', '')}`;
}

function matDesc(mat) {
  if (mat === '蛋面') return '不透明光滑圆润蛋面宝石质感（无切面折光，类似绿松石/玛瑙平滑高亮弧面）';
  if (mat === '珍珠') return '不透明温润淡水珍珠质感（柔和珠光晕彩）';
  if (mat === '猫眼') return '半透明猫眼石质感（带柔和流动猫眼丝光）';
  return '高折射通透切面锆石质感（保留清晰璀璨切面火彩）';
}

function finishDesc(fin) {
  if (fin === '拉丝哑光') return '细腻金属拉丝哑光表面';
  if (fin === '喷砂磨砂') return '柔和磨砂微颗粒表面';
  if (fin === '复古做旧') return '复古做旧氧化暗影金属质感';
  return '高光镜面抛光电镀质感';
}

export function buildRecolorPrompt(col = {}, prod = {}, comments = [], customPrompts = {}, opts = {}) {
  const tpl = getEffectivePrompts(customPrompts).recolorGen;
  const recipe = col.recipe || {};
  const hasGuideImage = Boolean(opts.hasGuideImage);
  const lines = [];
  let step = 1;

  // 1. Metal plating instructions (pen spine paths with visual guide / whole / legacy per-zone)
  const pathEntries = Array.isArray(recipe.metalPaths) ? recipe.metalPaths.filter(p => !p.isKeep && Array.isArray(p.points) && p.points.length >= 2) : [];
  const metalEntries = Array.isArray(recipe.metalZones) ? recipe.metalZones : [];

  if (hasGuideImage && pathEntries.length) {
    lines.push(`${step++}. 【双图说明】图1是干净的产品白底原图（严格保持图1的造型、透视、光泽与纯白背景）；图2仅用作位置指示图，上面的高饱和彩色钢笔连线标出了需要电镀改色的完整金属骨架路径；`);
    for (const mp of pathEntries) {
      const hexTxt = mp.hex ? `（参考色值 ${mp.hex}）` : '';
      const markerName = mp.markerName || '亮红色粗实线路径';
      lines.push(`${step++}. 【钢笔路径电镀】请仔细查看图2中【${markerName}】所穿过并串联起来的整条连续金属结构（包含该线条经过的完整耳扣环、卡扣、耳针、弯弧、铰链或链条的整个连通金属本体与边缘，必须从头到尾完整一体电镀，严禁只变一小截或出现半截断层），将其整体统一电镀为【${mp.name}${hexTxt}】，呈现${finishDesc(mp.finish)}；`);
    }
    lines.push(`${step++}. 【锁定未连线金属】图2中未被彩色钢笔路径穿过的其他金属部件（如正面包裹宝石的镶爪、中心圆珠与底托等）严格保持图1原有金属电镀色不变；`);
    lines.push(`${step++}. 【严禁残留线条】最终生成的成图必须像图1一样100%纯净，绝对不能出现图2中的任何彩色线条、箭头、圆点或辅助标记；`);
  } else if (metalEntries.length) {
    const keptMetals = [];
    for (const m of metalEntries) {
      if (m.isKeep) {
        keptMetals.push(m.label || `位置(${m.x}%,${m.y}%)`);
      } else {
        const loc = m.position || `${areaFromXY(m.x, m.y)}（画面约 x=${m.x}%, y=${m.y}%）`;
        const hexTxt = m.hex ? `，参考色值 ${m.hex}` : '';
        lines.push(`${step++}. 【局部电镀】将位于【${loc}】的完整连通金属部位电镀为【${m.name}${hexTxt}】，呈现${finishDesc(m.finish)}；`);
      }
    }
    if (keptMetals.length) {
      lines.push(`${step++}. 【锁定原电镀】其余金属部位（${keptMetals.join('、')}）严格保持图1原有金属电镀色不变；`);
    }
  } else if (recipe.metal && !recipe.metal.isKeep) {
    const hexTxt = recipe.metal.hex ? `（参考色值 ${recipe.metal.hex}）` : '';
    lines.push(`${step++}. 【整体电镀层】将饰品全部金属部分（包含耳扣环、左卡扣、直耳针、顶弧、右铰链、底座与镶爪，所有金属件完整一体）统一电镀为【${recipe.metal.name}${hexTxt}】，呈现${finishDesc(recipe.metal.finish)}，严禁出现银金断层；`);
  } else {
    lines.push(`${step++}. 【电镀层保持不变】饰品全部金属部分严格保持图1原有的金属颜色与高光质感，不要发黄或变暗；`);
  }

  // 2. Gemstone instructions (custom per-zone / rule-based / uniform)
  const prodGemZones = Array.isArray(prod.zones) ? prod.zones : [];
  const customGemEntries = Array.isArray(recipe.gemZones) ? recipe.gemZones : [];

  if (customGemEntries.length) {
    const keptGems = [];
    for (const g of customGemEntries) {
      if (g.isKeep) {
        keptGems.push(g.position || `${areaFromXY(g.x, g.y)}(x=${g.x}%,y=${g.y}%)`);
      } else {
        const loc = g.position || `${areaFromXY(g.x, g.y)}（画面约 x=${g.x}%, y=${g.y}%）`;
        const hexTxt = g.hex ? `，色值参考 ${g.hex}` : '';
        lines.push(`${step++}. 【局部宝石改色】仅将位于【${loc}】的这颗宝石改为【${g.name}${hexTxt}】，材质呈现${matDesc(g.mat)}；`);
      }
    }
    if (keptGems.length) {
      lines.push(`${step++}. 【锁定其余宝石不变】位于 ${keptGems.join('、')} 的宝石必须严格保持图1原有的颜色与透明度，绝对不要染上其他颜色；`);
    }
  } else if (recipe.rule === 'one' && recipe.gem && !recipe.gem.isKeep) {
    const target = prodGemZones[2] || prodGemZones[0];
    const targetDesc = target
      ? `${target.position || areaFromXY(target.x, target.y)}（约 x=${target.x}%, y=${target.y}%）`
      : '右侧或主焦点位置的 1 颗主宝石';
    lines.push(`${step++}. 【点睛只换1颗】只将【${targetDesc}】这一颗宝石改为【${recipe.gem.name}${recipe.gem.hex ? ` (${recipe.gem.hex})` : ''}】，材质为${matDesc(recipe.gem.mat)}；其余所有宝石严格保持图1原有透明白钻色不变，不要串色；`);
  } else if (recipe.rule === 'grad' && Array.isArray(recipe.palette) && recipe.palette.length >= 2) {
    if (prodGemZones.length >= 2) {
      prodGemZones.forEach((z, idx) => {
        const p = recipe.palette[idx % recipe.palette.length];
        const loc = z.position || `${areaFromXY(z.x, z.y)}（约 x=${z.x}%, y=${z.y}%）`;
        lines.push(`${step++}. 将【${loc}】的宝石改为【${p.name}${p.hex ? ` (${p.hex})` : ''}】，${matDesc(p.mat || recipe.mat)}；`);
      });
    } else {
      const names = recipe.palette.map(p => p.name).join(' → ');
      lines.push(`${step++}. 将饰品上的多颗宝石按从左到右呈现自然撞色/渐变配色：【${names}】（例如左侧偏浅/白、上下过渡浅色、右侧深色），每颗宝石边界分明不晕染，材质为${matDesc(recipe.mat)}；`);
    }
  } else if (recipe.rule === 'contrast' && Array.isArray(recipe.palette) && recipe.palette.length >= 2) {
    if (prodGemZones.length >= 2) {
      prodGemZones.forEach((z, idx) => {
        const p = recipe.palette[idx % recipe.palette.length];
        const loc = z.position || `${areaFromXY(z.x, z.y)}（约 x=${z.x}%, y=${z.y}%）`;
        lines.push(`${step++}. 将【${loc}】的宝石改为【${p.name}${p.hex ? ` (${p.hex})` : ''}】，${matDesc(p.mat || recipe.mat)}；`);
      });
    } else {
      const names = recipe.palette.map(p => p.name).join('、');
      lines.push(`${step++}. 将饰品上的多颗宝石分别独立配成多色撞色组合：【${names}】，每颗宝石颜色纯净分明，互不串色，材质为${matDesc(recipe.mat)}；`);
    }
  } else if (recipe.gem && !recipe.gem.isKeep) {
    const hexTxt = recipe.gem.hex ? `（参考色值 ${recipe.gem.hex}）` : '';
    lines.push(`${step++}. 【全部宝石改色】将饰品上所有宝石统一改为【${recipe.gem.name}${hexTxt}】，材质呈现${matDesc(recipe.gem.mat)}；`);
  } else if (recipe.customInstruction) {
    lines.push(`${step++}. ${recipe.customInstruction}`);
  } else {
    lines.push(`${step++}. 【宝石保持不变】所有宝石严格保持图1原有颜色与通透度不变。`);
  }

  const filled = tpl.replaceAll('{{instructions}}', lines.join('\n'));
  const merged = formatCommentChain(comments);
  if (!merged) return filled;
  return filled +
    `\n\n上次换色不满意，本次必须严格按以下修改意见调整（若与上述默认要求冲突，以修改意见为准）：\n${merged}`;
}
