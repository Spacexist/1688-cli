"use strict";

// These categories share the 颜色 / 纯度 sales axes and a fifth white-image slot.
// Extend only after checking the seller's form, not just the attribute catalog.
const categories=new Set(["1037268","1037271","1037275","122700006","122700007"]);
const supportsSkuDraft=cat=>categories.has(String(cat));
module.exports={supportsSkuDraft};
