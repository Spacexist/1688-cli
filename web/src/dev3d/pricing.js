function roundMoney(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

/**
 * Deterministic BOM & pricing calculator (mirrors server/src/services/dev3d.service.js
 * and original zip parts-pricing.js multi-pendant series/parallel tree logic).
 */
export function calculateBom(catalog, selection = {}, overrides = {}, draft = null) {
  const parts = Array.isArray(catalog?.parts) ? catalog.parts : [];
  const platings = Array.isArray(catalog?.platings) ? catalog.platings : [];
  const stones = Array.isArray(catalog?.stones) ? catalog.stones : [];
  const defaults = catalog?.pricing_defaults || {};

  if (draft && draft.master) {
    const masterPart = parts.find(p => p.id === draft.master.partId && p.slot === "master")
      || parts.find(p => p.slot === "master")
      || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, layers: ["metal"] };
    const pendantNodes = Array.isArray(draft.pendants) ? draft.pendants : [];
    const byUid = new Map(pendantNodes.map(n => [n.uid, n]));
    const resolvedPendants = pendantNodes.map(n => ({
      node: n,
      part: parts.find(p => p.id === n.partId && p.slot === "pendant")
        || parts.find(p => p.slot === "pendant")
        || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, layers: ["metal"] },
      connector: parts.find(p => p.id === n.connectorId && p.slot === "connector")
        || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } }
    }));

    const allEntries = [
      { label: "A", node: draft.master, part: masterPart, connector: null },
      ...resolvedPendants.map((r, i) => ({ label: String.fromCharCode(66 + i), ...r }))
    ];

    const prices = allEntries.map(e => {
      const hasCustom = e.node.quote_price !== undefined && e.node.quote_price !== null && String(e.node.quote_price) !== "";
      const amount = roundMoney(hasCustom ? Number(e.node.quote_price) : Number(e.part.base_cost || 0) + Number(e.connector?.base_cost || 0));
      return { uid: e.node.uid, label: e.label, name: e.part.name || e.node.partId, amount };
    });
    const baseCost = roundMoney(prices.reduce((s, p) => s + p.amount, 0));

    let extraLayers = 0;
    for (const p of pendantNodes) {
      let depth = 0;
      let cur = byUid.get(p.parentUid);
      while (cur && depth < pendantNodes.length) {
        depth += 1;
        cur = byUid.get(cur.parentUid);
      }
      extraLayers = Math.max(extraLayers, depth);
    }

    const recolored = allEntries.filter(e => {
      const partLayers = Array.isArray(e.part.layers) ? e.part.layers : ["metal", "stone", "accent"];
      const st = e.node.colors?.stoneId || "white-zircon";
      const ac = e.node.colors?.accentId || "white-zircon";
      const stones = e.node.colors?.stones;
      const accents = e.node.colors?.accents;
      const changed = id => id !== "white-zircon";
      return (partLayers.includes("stone") && (stones?.length ? stones.some(changed) : changed(st)))
        || (partLayers.includes("accent") && (accents?.length ? accents.some(changed) : changed(ac)));
    }).length;

    const platingRate = Number(overrides.plating ?? defaults.plating ?? 0.35);
    const recolorRate = Number(overrides.recolor ?? defaults.recolor ?? 0.15);
    const assemblyRate = Number(overrides.assembly ?? overrides.assembly_cost ?? defaults.assembly ?? defaults.assembly_cost ?? 0.45);
    const serialRate = Number(overrides.serial ?? defaults.serial ?? 0.30);
    const packingRate = Number(overrides.packing ?? overrides.packing_cost ?? defaults.packing ?? defaults.packing_cost ?? 0.35);
    const lossPct = overrides.loss !== undefined ? Number(overrides.loss) : (Number(overrides.loss_rate ?? defaults.loss_rate ?? 0.05) * 100);
    const lossRate = Math.max(0, Math.min(0.8, (Number.isFinite(lossPct) ? lossPct : 5) / 100));
    const wholesaleMult = Math.max(1, Number(overrides.wholesale ?? overrides.wholesale_multiplier ?? defaults.wholesale ?? 1.6));
    const retailMult = Math.max(1, Number(overrides.retail ?? overrides.retail_multiplier ?? defaults.retail ?? 2.8));

    const platingCost = roundMoney(platingRate * allEntries.length);
    const recolorCost = roundMoney(recolorRate * recolored);
    const assemblyCost = roundMoney(assemblyRate * pendantNodes.length);
    const serialCost = roundMoney(serialRate * extraLayers);
    const packingCost = roundMoney(packingRate);
    const lossCost = roundMoney(baseCost * lossRate);
    const processCost = roundMoney(platingCost + recolorCost + assemblyCost + serialCost + packingCost + lossCost);
    const totalCost = roundMoney(baseCost + processCost);
    const wholesalePrice = roundMoney(totalCost * wholesaleMult);
    const retailPrice = roundMoney(totalCost * retailMult);
    const weightG = roundMoney(allEntries.reduce((s, e) => s + Number(e.part.weight_g || 0) + Number(e.connector?.weight_g || 0), 0));

    return {
      masterPart,
      resolvedPendants,
      prices,
      charges: [
        { name: `电镀加工 · ${allEntries.length} 件`, amount: platingCost },
        { name: `锆石换色 · ${recolored} 件`, amount: recolorCost },
        { name: `组装手工 · ${pendantNodes.length} 挂件`, amount: assemblyCost },
        { name: `串联加价 · ${extraLayers} 加挂层`, amount: serialCost },
        { name: `包装 · 1 套`, amount: packingCost },
        { name: `配件损耗 · ${Math.round(lossRate * 10000) / 100}%`, amount: lossCost }
      ].filter(c => c.amount > 0),
      base_cost: baseCost,
      plating_cost: platingCost,
      recolor_cost: recolorCost,
      assembly_cost: assemblyCost,
      serial_cost: serialCost,
      packing_cost: packingCost,
      loss_cost: lossCost,
      process_cost: processCost,
      loss_rate: lossRate,
      extra_layers: extraLayers,
      recolored_count: recolored,
      total_cost: totalCost,
      wholesale_price: wholesalePrice,
      retail_price: retailPrice,
      total_weight_g: weightG
    };
  }

  const master = parts.find(p => p.id === selection.masterId && p.slot === "master")
    || parts.find(p => p.slot === "master")
    || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } };
  const connector = parts.find(p => p.id === selection.connectorId && p.slot === "connector")
    || parts.find(p => p.slot === "connector")
    || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } };
  const pendant = selection.pendantId === "pendant-none"
    ? { id: "pendant-none", base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, renderer: { kind: "procedural", primitive: "none" } }
    : (parts.find(p => p.id === selection.pendantId && p.slot === "pendant")
      || parts.find(p => p.slot === "pendant")
      || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } });
  const plating = platings.find(p => p.id === selection.platingId) || platings[0] || { extra_cost: 0 };
  const stone = stones.find(s => s.id === selection.stoneId) || stones[0] || { extra_cost: 0 };

  const hasPendant = Boolean(pendant && pendant.renderer?.primitive !== "none" && pendant.id !== "pendant-none");
  const partCount = hasPendant ? 2 : 1;

  const baseCost = roundMoney(Number(master.base_cost || 0) + (hasPendant ? Number(connector.base_cost || 0) + Number(pendant.base_cost || 0) : 0));
  const platingCost = roundMoney(Number(plating.extra_cost || 0) * partCount);
  const recolorCost = roundMoney(Number(stone.extra_cost || 0));
  const assemblyCost = roundMoney(hasPendant ? Number(overrides.assembly_cost ?? defaults.assembly_cost ?? 0.45) : 0);
  const packingCost = roundMoney(Number(overrides.packing_cost ?? defaults.packing_cost ?? 0.35));
  const lossRate = Math.max(0, Math.min(0.8, Number(overrides.loss_rate ?? defaults.loss_rate ?? 0.05)));
  const wholesaleMult = Math.max(1, Number(overrides.wholesale_multiplier ?? defaults.wholesale_multiplier ?? 1.6));
  const retailMult = Math.max(1, Number(overrides.retail_multiplier ?? defaults.retail_multiplier ?? 2.8));

  const processCost = roundMoney(platingCost + recolorCost + assemblyCost + packingCost);
  const totalCost = roundMoney((baseCost + processCost) * (1 + lossRate));
  const wholesalePrice = roundMoney(totalCost * wholesaleMult);
  const retailPrice = roundMoney(totalCost * retailMult);

  const heightMm = roundMoney(Number(master.dimensions_mm?.height || 0) + (hasPendant ? Number(connector.dimensions_mm?.height || 0) + Number(pendant.dimensions_mm?.height || 0) : 0));
  const weightG = roundMoney(Number(master.weight_g || 0) + (hasPendant ? Number(connector.weight_g || 0) + Number(pendant.weight_g || 0) : 0));

  return {
    master,
    connector,
    pendant,
    plating,
    stone,
    hasPendant,
    base_cost: baseCost,
    plating_cost: platingCost,
    recolor_cost: recolorCost,
    assembly_cost: assemblyCost,
    packing_cost: packingCost,
    process_cost: processCost,
    loss_rate: lossRate,
    wholesale_multiplier: wholesaleMult,
    retail_multiplier: retailMult,
    total_cost: totalCost,
    wholesale_price: wholesalePrice,
    retail_price: retailPrice,
    dimensions_summary_mm: {
      width: Math.max(Number(master.dimensions_mm?.width || 0), hasPendant ? Number(pendant.dimensions_mm?.width || 0) : 0),
      height: heightMm,
      depth: Math.max(Number(master.dimensions_mm?.depth || 0), hasPendant ? Number(pendant.dimensions_mm?.depth || 0) : 0)
    },
    total_weight_g: weightG
  };
}
