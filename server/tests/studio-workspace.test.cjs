"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = import("../../web/src/studio/media-library.js");

test("Studio keeps review scenes separate from the editable gallery after composition", async () => {
  const { reviewScenes, stageUrls, libraryGroups } = await helpers;
  const path = "/api/v1/cache/image/1/ephemeral/";
  const original = path + "input-a", reference = path + "input-b";
  const scene = path + "input-c", template = path + "result-d";
  const workspace = { pipeline: { media_lineage: {
    [original]: { original_url: original },
    [scene]: { original_url: original, reference_url: reference, result_url: scene + "?sig=new",
      versions: [{ url:scene, label:"正面" }] },
    [template]: { composed:true, original_url:original, reference_url:reference, result_url:template }
  }}};
  const draft = { gallery_image_urls:[template + "?sig=new"], detail_image_urls:[],
    sku:[{sku_id:"A", sku_image_url:template + "?sig=old"}] };
  const scenes = reviewScenes(workspace);
  assert.deepEqual(scenes, [{url:scene + "?sig=new",title:"正面"}]);
  const state = { workspace, draft, scenes, mediaMode:"review" };
  assert.deepEqual(stageUrls(state), [scene + "?sig=new"]);
  assert.deepEqual(libraryGroups(state).map(([key,list])=>[key,list.length]),
    [["套版成品",1],["场景成图",1],["商品原图",1],["场景参考",1]]);
  state.mediaMode = "assembly";
  assert.deepEqual(stageUrls(state), [template + "?sig=new"]);
});

test("Studio supports empty products and regular uploads without fabricating scene pairs", async () => {
  const { reviewScenes, libraryGroups } = await helpers;
  const url = "/api/v1/cache/image/1/ephemeral/input-x";
  const workspace = {pipeline:{media_lineage:{[url]:{result_url:url,original_url:url}}}};
  assert.deepEqual(reviewScenes(workspace), []);
  const draft = { gallery_image_urls:[], detail_image_urls:[], sku:[] };
  assert.deepEqual(libraryGroups({workspace,draft,scenes:[]}), []);
  assert.deepEqual(reviewScenes(null), []);
});
