"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { publicationDate } = require("../repositories/competitor-watch.repository");
const { appError } = require("../kernel/errors");
const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,10);
const previousDay = (ms=Date.now()) => day(ms-86400000);
const MAX_BYTES = 8 * 1024 * 1024;

// No session headers, redirects or signed query strings on the public image path.
function coverUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" && !u.username && !u.password && !u.port &&
        /^(?:cbu\d+|img|img\d+|gw|gw\d+)\.alicdn\.com$/.test(u.hostname) &&
        /^\/img\/[\w.!/-]+\.(?:jpg|jpeg|png|webp)$/i.test(u.pathname)) return u.origin + u.pathname;
  } catch {}
  return "";
}

async function fetchCover(url) {
  const r = await fetch(url, {redirect:"error", signal:AbortSignal.timeout(9000)});
  if (!r.ok || Number(r.headers.get("content-length")) > MAX_BYTES) {
    await r.body?.cancel();
    throw Error("image");
  }
  const chunks = [];
  let size = 0;
  for await (const buf of r.body) {
    if ((size += buf.length) > MAX_BYTES) throw Error("image");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function extension(bytes) {
  if (bytes.subarray(0,3).toString("hex")==="ffd8ff") return "jpg";
  if (bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a") return "png";
  if (bytes.toString("ascii",0,4)==="RIFF" && bytes.toString("ascii",8,12)==="WEBP") return "webp";
  throw Error("format");
}

class CompetitorFeed {
  constructor(store, read = fetchCover) {
    this.db = store.db;
    this.dir = path.join(path.dirname(store.dbFilePath), "competitor-covers");
    this.read = read;
    this.running = 0;
    this.waiting = [];
    this.pending = new Map();
    this.cache = new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS shared_1688_listings (
      offer_id TEXT PRIMARY KEY, source TEXT NOT NULL, shop TEXT NOT NULL,
      published TEXT NOT NULL, listing TEXT NOT NULL, price TEXT NOT NULL,
      image TEXT NOT NULL, cover TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS shared_1688_time ON shared_1688_listings(published DESC,offer_id DESC);
    CREATE INDEX IF NOT EXISTS shared_1688_cover ON shared_1688_listings(cover);
    CREATE INDEX IF NOT EXISTS shared_1688_shop ON shared_1688_listings(source,published DESC);`);
  }

  async saveImage(url, old) {
    if (!url) return {image:old?.image || "",cover:old?.cover || ""};
    if (old?.image===url && old.cover && fs.existsSync(path.join(this.dir,old.cover))) return old;
    if (!this.pending.has(url)) {
      const work=this.download(url).finally(()=>this.pending.delete(url));
      this.pending.set(url,work);
    }
    return this.pending.get(url);
  }

  async download(url) {
    if(this.running>=4) await new Promise(resolve=>this.waiting.push(resolve));
    else this.running++;
    try { return await this.writeCover(url); }
    finally {
      if (this.waiting.length) this.waiting.shift()();
      else this.running--;
    }
  }

  async writeCover(url) {
    const bytes = await this.read(url);
    if (bytes.length > MAX_BYTES) throw Error("size");
    const cover = createHash("sha256").update(bytes).digest("hex")+"."+extension(bytes);
    await fs.promises.mkdir(this.dir,{recursive:true});
    const file=path.join(this.dir,cover);
    if (!fs.existsSync(file)) {
      const tmp=file+"."+randomUUID();
      try {
        await fs.promises.writeFile(tmp,bytes,{flag:"wx",mode:0o600});
        // Another URL can resolve to identical bytes while this download is running.
        await fs.promises.rename(tmp,file).catch(err=>{
          if (!fs.existsSync(file)) throw err;
        });
      } finally { await fs.promises.rm(tmp,{force:true}); }
    }
    await this.thumbnail(file,bytes).catch(()=>{ /* original remains available */ });
    return {image:url,cover};
  }

  // Encode only at ingest. A request from the gallery never starts an image conversion.
  async thumbnail(file,bytes) {
    const dest=file+".webp";
    if (bytes.length<32768 || fs.existsSync(dest)) return;
    const {loadImage,createCanvas}=require("@napi-rs/canvas");
    const image=await loadImage(bytes);
    const scale=Math.min(1,480/Math.max(image.width,image.height));
    const canvas=createCanvas(Math.max(1,Math.round(image.width*scale)),Math.max(1,Math.round(image.height*scale)));
    const ctx=canvas.getContext("2d");
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    const preview=await canvas.encode("webp",82);
    if(preview.length>=bytes.length) return;
    const tmp=dest+"."+randomUUID();
    try {
      await fs.promises.writeFile(tmp,preview,{flag:"wx",mode:0o600});
      await fs.promises.rename(tmp,dest);
    } finally {await fs.promises.rm(tmp,{force:true});}
  }

  // Only platform listing fields enter this separate store. Never use a private template label.
  async merge(target, publicName, products, check, now = Date.now()) {
    const source = new URL(target).hostname;
    const shop = /^[^<>\r\n]{2,55}(?:公司|厂|商行)$/.test(publicName) ? publicName : source;
    const today=day(now), yesterday=previousDay(now);
    const rows=new Map();
    const stats={added:0,changed:0,missing_date:0,pending_images:0};
    for (const p of products) {
      const date=publicationDate(p.gmt_create);
      if (!date) { stats.missing_date++; continue; }
      if (date!==today && date!==yesterday) continue;
      const id=String(p.offer_id), listing=String(p.title||"").trim().slice(0,400);
      if (!/^[1-9]\d{0,23}$/.test(id) || !listing) continue;
      const time=String(p.gmt_create).match(/^\d{4}-\d\d-\d\d[ T]([01]\d|2[0-3]):([0-5]\d)/);
      const published=date+(time?" "+time[1]+":"+time[2]:"");
      const price=/^\d{1,12}(\.\d{1,6})?$/.test(p.price) ? String(p.price) : "";
      rows.set(id,{offer_id:id,title:listing,gmt_create:published,price,image_url:coverUrl(p.image_url)});
    }
    const select=this.db.prepare("SELECT image,cover,price FROM shared_1688_listings WHERE offer_id=?");
    const list=[...rows.values()], queue=[...list];
    await Promise.all(Array.from({length:Math.min(4,list.length)},async()=>{
      while(queue.length) {
        const row=queue.shift(), prev=select.get(row.offer_id);
        try { row.file=await this.saveImage(row.image_url,prev); }
        catch { row.file={image:prev?.image || row.image_url,cover:prev?.cover || ""}; }
        if (!row.file.cover || (row.image_url && row.file.image!==row.image_url)) stats.pending_images++;
      }
    }));
    check();
    const put=this.db.prepare(`INSERT INTO shared_1688_listings(offer_id,source,shop,published,listing,price,image,cover,updated)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(offer_id) DO UPDATE SET
      shop=excluded.shop, published=excluded.published, listing=excluded.listing, price=excluded.price,
      image=excluded.image, cover=excluded.cover, updated=excluded.updated
      WHERE source=excluded.source AND updated<=excluded.updated AND
        (shop, published, listing, price, image, cover) IS NOT
        (excluded.shop, excluded.published, excluded.listing, excluded.price, excluded.image, excluded.cover)`);
    runInTransaction(this.db,()=>{
      for(const row of list) {
        const old=select.get(row.offer_id);
        const {image,cover}=row.file;
        const result=put.run(row.offer_id,source,shop,row.gmt_create,row.title,row.price || old?.price || "",
          image,cover,new Date(now).toISOString());
        if (result.changes) stats[old?"changed":"added"]++;
        delete row.file;
        row.url="https://detail.1688.com/offer/"+row.offer_id+".html";
      }
    });
    if(stats.added || stats.changed) this.cache.clear();
    return {stats,list};
  }

  list({period="recent",source="",q="",page=1}={},now=Date.now()) {
    const today=day(now), yesterday=previousDay(now);
    const key=JSON.stringify([today,period,source,q,page]);
    const cached=this.cache.get(key);
    if (cached && cached.expires>now) return cached.data;
    const where=["1"],args=[];
    if (q) {where.push("(instr(lower(listing),lower(?)) OR offer_id=?)");args.push(q,q);}
    if (source) {where.push("source=?");args.push(source);}
    const counts=this.db.prepare(`SELECT count(*) AS history,
      count(*) FILTER(WHERE substr(published,1,10)=?) AS today,
      count(*) FILTER(WHERE substr(published,1,10)=?) AS yesterday
      FROM shared_1688_listings WHERE ${where.join(" AND ")}`).get(today,yesterday,...args);
    counts.recent=counts.today+counts.yesterday;
    if (period!=="history") {
      where.push("published>=? AND published<?");
      args.push(period==="today"?today:yesterday,period==="yesterday"?today:day(now+86400000));
    }
    const limit=30;
    const items=this.db.prepare(`SELECT offer_id,listing,price,shop,source,published,cover,image
      FROM shared_1688_listings WHERE ${where.join(" AND ")}
      ORDER BY published DESC,offer_id DESC LIMIT ? OFFSET ?`).all(...args,limit,(page-1)*limit)
      .map(({cover,image,...row})=>({...row,url:"https://detail.1688.com/offer/"+row.offer_id+".html",
        image:cover?"/1688/new-arrivals/images/"+cover:image}));
    const sources=this.db.prepare("SELECT source,shop FROM shared_1688_listings GROUP BY source ORDER BY max(published) DESC").all();
    const data={today,yesterday,counts,sources,items,page,limit,total:counts[period]};
    if (!q && page===1) {
      if(this.cache.size>=32) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(key,{expires:now+30000,data});
    }
    return data;
  }

  file(name) {
    if(!/^[\da-f]{64}\.(jpg|png|webp)$/.test(name) ||
      !this.db.prepare("SELECT 1 FROM shared_1688_listings WHERE cover=? LIMIT 1").get(name))
      throw appError("图片不存在",404,"COVER_NOT_FOUND");
    const full=path.join(this.dir,name);
    return fs.existsSync(full+".webp") ? full+".webp" : full;
  }
}

module.exports={CompetitorFeed,coverUrl,previousDay};
