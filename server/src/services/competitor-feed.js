"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { publicationDate } = require("../repositories/competitor-watch.repository");
const { appError } = require("../kernel/errors");
const {
  computeCoverDhash,
  buildResonanceClusters,
  buildPulse,
  matchTenantCatalog
} = require("./competitor-radar");

const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const previousDay = (ms = Date.now()) => day(ms - 86400000);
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
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(9000) });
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
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  throw Error("format");
}

function parseOptionalInt(raw) {
  if (raw === null || raw === undefined || raw === "") return -1;
  const text = String(raw).trim();
  if (!/^\d{1,12}$/.test(text)) return -1;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

function parseOptionalMoq(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  const text = String(raw).trim();
  return /^\d{1,9}$/.test(text) ? text : "";
}

const MIGRATION_COLUMNS = [
  ["moq", "TEXT NOT NULL DEFAULT ''"],
  ["prev_moq", "TEXT NOT NULL DEFAULT ''"],
  ["sales_count", "INTEGER NOT NULL DEFAULT -1"],
  ["prev_sales_count", "INTEGER NOT NULL DEFAULT -1"],
  ["sales_delta", "INTEGER NOT NULL DEFAULT 0"],
  ["prev_price", "TEXT NOT NULL DEFAULT ''"],
  ["prev_cover", "TEXT NOT NULL DEFAULT ''"],
  ["cover_changed_at", "TEXT NOT NULL DEFAULT ''"],
  ["cover_dhash", "TEXT NOT NULL DEFAULT ''"],
  ["first_seen", "TEXT NOT NULL DEFAULT ''"]
];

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
    CREATE TABLE IF NOT EXISTS shared_1688_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      old_value TEXT NOT NULL DEFAULT '',
      new_value TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS shared_1688_time ON shared_1688_listings(published DESC,offer_id DESC);
    CREATE INDEX IF NOT EXISTS shared_1688_cover ON shared_1688_listings(cover);
    CREATE INDEX IF NOT EXISTS shared_1688_shop ON shared_1688_listings(source,published DESC);
    CREATE INDEX IF NOT EXISTS shared_1688_events_offer ON shared_1688_events(offer_id, id DESC);`);
    this._ensureColumns();
  }

  _ensureColumns() {
    const existing = new Set(
      this.db.prepare("PRAGMA table_info(shared_1688_listings)").all().map(c => c.name)
    );
    for (const [name, def] of MIGRATION_COLUMNS) {
      if (!existing.has(name)) {
        this.db.exec(`ALTER TABLE shared_1688_listings ADD COLUMN ${name} ${def}`);
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS shared_1688_prev_cover ON shared_1688_listings(prev_cover)");
  }

  async saveImage(url, old) {
    if (!url) return { image: old?.image || "", cover: old?.cover || "", dhash: old?.cover_dhash || "" };
    if (old?.image === url && old.cover && fs.existsSync(path.join(this.dir, old.cover))) {
      let dhash = old.cover_dhash || "";
      if (!dhash) {
        try {
          const bytes = await fs.promises.readFile(path.join(this.dir, old.cover));
          dhash = await computeCoverDhash(bytes).catch(() => "");
        } catch {}
      }
      return { image: old.image, cover: old.cover, dhash };
    }
    if (!this.pending.has(url)) {
      const work = this.download(url).finally(() => this.pending.delete(url));
      this.pending.set(url, work);
    }
    return this.pending.get(url);
  }

  async download(url) {
    if (this.running >= 4) await new Promise(resolve => this.waiting.push(resolve));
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
    const cover = createHash("sha256").update(bytes).digest("hex") + "." + extension(bytes);
    await fs.promises.mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, cover);
    if (!fs.existsSync(file)) {
      const tmp = file + "." + randomUUID();
      try {
        await fs.promises.writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
        // Another URL can resolve to identical bytes while this download is running.
        await fs.promises.rename(tmp, file).catch(err => {
          if (!fs.existsSync(file)) throw err;
        });
      } finally { await fs.promises.rm(tmp, { force: true }); }
    }
    const [dhash] = await Promise.all([
      computeCoverDhash(bytes).catch(() => ""),
      this.thumbnail(file, bytes).catch(() => { /* original remains available */ })
    ]);
    return { image: url, cover, dhash };
  }

  // Encode only at ingest. A request from the gallery never starts an image conversion.
  async thumbnail(file, bytes) {
    const dest = file + ".webp";
    if (bytes.length < 32768 || fs.existsSync(dest)) return;
    const { loadImage, createCanvas } = require("@napi-rs/canvas");
    const image = await loadImage(bytes);
    const scale = Math.min(1, 480 / Math.max(image.width, image.height));
    const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const preview = await canvas.encode("webp", 82);
    if (preview.length >= bytes.length) return;
    const tmp = dest + "." + randomUUID();
    try {
      await fs.promises.writeFile(tmp, preview, { flag: "wx", mode: 0o600 });
      await fs.promises.rename(tmp, dest);
    } finally { await fs.promises.rm(tmp, { force: true }); }
  }

  // Only platform listing fields enter this separate store. Never use a private template label.
  async merge(target, publicName, products, check, now = Date.now()) {
    const source = new URL(target).hostname;
    const shop = /^[^<>\r\n]{2,55}(?:公司|厂|商行|工作室|经营部|贸易部)(?:[（(][^<>()\r\n（）]{1,12}[）)])?$/.test(publicName) ? publicName : source;
    const today = day(now), yesterday = previousDay(now);
    const rows = new Map();
    const stats = { added: 0, changed: 0, missing_date: 0, pending_images: 0, pulse_events: 0 };
    for (const p of products) {
      const date = publicationDate(p.gmt_create);
      if (!date) { stats.missing_date++; continue; }
      if (date !== today && date !== yesterday) continue;
      const id = String(p.offer_id), listing = String(p.title || "").trim().slice(0, 400);
      if (!/^[1-9]\d{0,23}$/.test(id) || !listing) continue;
      const time = String(p.gmt_create).match(/^\d{4}-\d\d-\d\d[ T]([01]\d|2[0-3]):([0-5]\d)/);
      const published = date + (time ? " " + time[1] + ":" + time[2] : "");
      const price = /^\d{1,12}(\.\d{1,6})?$/.test(p.price) ? String(p.price) : "";
      const moq = parseOptionalMoq(p.moq);
      const salesCount = parseOptionalInt(p.sales_count);
      rows.set(id, {
        offer_id: id, title: listing, gmt_create: published, price, moq, sales_count: salesCount,
        image_url: coverUrl(p.image_url)
      });
    }
    const select = this.db.prepare(
      `SELECT offer_id,source,shop,published,listing,price,image,cover,updated,
              moq,prev_moq,sales_count,prev_sales_count,sales_delta,prev_price,
              prev_cover,cover_changed_at,cover_dhash,first_seen
       FROM shared_1688_listings WHERE offer_id=?`
    );
    const list = [...rows.values()], queue = [...list];
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
      while (queue.length) {
        const row = queue.shift(), prev = select.get(row.offer_id);
        try { row.file = await this.saveImage(row.image_url, prev); }
        catch { row.file = { image: prev?.image || row.image_url, cover: prev?.cover || "", dhash: prev?.cover_dhash || "" }; }
        if (!row.file.cover || (row.image_url && row.file.image !== row.image_url)) stats.pending_images++;
      }
    }));
    check();
    const put = this.db.prepare(`INSERT INTO shared_1688_listings(
        offer_id,source,shop,published,listing,price,image,cover,updated,
        moq,prev_moq,sales_count,prev_sales_count,sales_delta,prev_price,
        prev_cover,cover_changed_at,cover_dhash,first_seen
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(offer_id) DO UPDATE SET
        shop=excluded.shop, published=excluded.published, listing=excluded.listing, price=excluded.price,
        image=excluded.image, cover=excluded.cover, updated=excluded.updated,
        moq=excluded.moq, prev_moq=excluded.prev_moq,
        sales_count=excluded.sales_count, prev_sales_count=excluded.prev_sales_count, sales_delta=excluded.sales_delta,
        prev_price=excluded.prev_price, prev_cover=excluded.prev_cover, cover_changed_at=excluded.cover_changed_at,
        cover_dhash=excluded.cover_dhash,
        first_seen=CASE WHEN shared_1688_listings.first_seen='' THEN excluded.first_seen ELSE shared_1688_listings.first_seen END
      WHERE source=excluded.source AND updated<=excluded.updated AND
        (shop, published, listing, price, image, cover, moq, sales_count, cover_dhash) IS NOT
        (excluded.shop, excluded.published, excluded.listing, excluded.price, excluded.image, excluded.cover, excluded.moq, excluded.sales_count, excluded.cover_dhash)`);
    const addEvent = this.db.prepare(
      `INSERT INTO shared_1688_events(offer_id,event_type,old_value,new_value,created_at) VALUES (?,?,?,?,?)`
    );
    const nowIso = new Date(now).toISOString();

    runInTransaction(this.db, () => {
      for (const row of list) {
        const old = select.get(row.offer_id);
        const { image, cover, dhash } = row.file;
        const nextPrice = row.price || old?.price || "";
        const nextMoq = row.moq || old?.moq || "";
        const nextSales = row.sales_count >= 0 ? row.sales_count : (old ? old.sales_count : -1);
        const nextDhash = dhash || (cover === old?.cover ? (old?.cover_dhash || "") : "");

        let prevPrice = old?.prev_price || "";
        let prevMoq = old?.prev_moq || "";
        let prevSales = old ? old.prev_sales_count : -1;
        let salesDelta = old ? old.sales_delta : 0;
        let prevCover = old?.prev_cover || "";
        let coverChangedAt = old?.cover_changed_at || "";
        const events = [];

        if (old && old.source === source && old.updated <= nowIso) {
          if (old.price && nextPrice && old.price !== nextPrice) {
            prevPrice = old.price;
            const type = Number(nextPrice) < Number(old.price) ? "price_drop" : "price_up";
            events.push([type, old.price, nextPrice]);
          }
          if (old.moq && nextMoq && old.moq !== nextMoq) {
            prevMoq = old.moq;
            events.push([Number(nextMoq) < Number(old.moq) ? "moq_drop" : "moq_up", old.moq, nextMoq]);
          }
          if (old.sales_count >= 0 && nextSales >= 0 && nextSales > old.sales_count) {
            prevSales = old.sales_count;
            salesDelta = nextSales - old.sales_count;
            events.push(["sales_surge", String(old.sales_count), String(nextSales)]);
          }
          if (old.cover && cover && old.cover !== cover) {
            prevCover = old.cover;
            coverChangedAt = nowIso;
            events.push(["cover_swapped", old.cover, cover]);
          }
        }

        const result = put.run(
          row.offer_id, source, shop, row.gmt_create, row.title, nextPrice,
          image, cover, nowIso,
          nextMoq, prevMoq, nextSales, prevSales, salesDelta, prevPrice,
          prevCover, coverChangedAt, nextDhash, old?.first_seen || nowIso
        );
        if (result.changes) {
          stats[old ? "changed" : "added"]++;
          for (const [type, oldVal, newVal] of events) {
            addEvent.run(row.offer_id, type, oldVal, newVal, nowIso);
            stats.pulse_events++;
          }
        }
        delete row.file;
        row.url = "https://detail.1688.com/offer/" + row.offer_id + ".html";
      }
    });
    if (stats.added || stats.changed) this.cache.clear();
    return { stats, list };
  }

  _eventsForOffers(offerIds) {
    const map = new Map();
    if (!offerIds.length) return map;
    const placeholders = offerIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT offer_id, event_type, old_value, new_value, created_at
       FROM shared_1688_events
       WHERE offer_id IN (${placeholders})
       ORDER BY id DESC`
    ).all(...offerIds);
    for (const r of rows) {
      if (!map.has(r.offer_id)) map.set(r.offer_id, []);
      const list = map.get(r.offer_id);
      if (list.length < 6) {
        list.push({
          type: r.event_type,
          old_value: r.old_value,
          new_value: r.new_value,
          at: r.created_at
        });
      }
    }
    return map;
  }

  list({ period = "recent", days = null, date_from = "", date_to = "", source = "", q = "", page = 1, signal = "all" } = {}, now = Date.now(), options = {}) {
    const today = day(now), yesterday = previousDay(now);
    const d7Start = day(now - 6 * 86400000);
    const d30Start = day(now - 29 * 86400000);
    const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(date_from || "")) ? String(date_from) : "";
    const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(String(date_to || "")) ? String(date_to) : "";
    const customDays = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 365 ? Number(days) : null;
    const hasCustomRange = Boolean(dateFrom || dateTo || customDays);
    const hasOwnCatalog = Array.isArray(options.ownProducts);
    const key = JSON.stringify([today, period, customDays, dateFrom, dateTo, source, q, page, signal]);
    if (!hasOwnCatalog) {
      const cached = this.cache.get(key);
      if (cached && cached.expires > now) return cached.data;
    }

    const where = ["1"], args = [];
    if (q) { where.push("(instr(lower(listing),lower(?)) OR offer_id=?)"); args.push(q, q); }
    if (source) { where.push("source=?"); args.push(source); }
    const rawCounts = this.db.prepare(`SELECT count(*) AS history,
      count(*) FILTER(WHERE substr(published,1,10)=?) AS today,
      count(*) FILTER(WHERE substr(published,1,10)=?) AS yesterday,
      count(*) FILTER(WHERE substr(published,1,10)>=?) AS d7,
      count(*) FILTER(WHERE substr(published,1,10)>=?) AS d30
      FROM shared_1688_listings WHERE ${where.join(" AND ")}`).get(today, yesterday, d7Start, d30Start, ...args);
    const counts = {
      history: rawCounts.history,
      today: rawCounts.today,
      yesterday: rawCounts.yesterday,
      recent: rawCounts.today + rawCounts.yesterday
    };
    const range_counts = { d7: rawCounts.d7, d30: rawCounts.d30 };

    const periodWhere = [...where], periodArgs = [...args];
    if (dateFrom || dateTo) {
      if (dateFrom) {
        periodWhere.push("substr(published,1,10)>=?");
        periodArgs.push(dateFrom);
      }
      if (dateTo) {
        periodWhere.push("substr(published,1,10)<=?");
        periodArgs.push(dateTo);
      }
    } else if (customDays) {
      const startDay = day(now - (customDays - 1) * 86400000);
      periodWhere.push("substr(published,1,10)>=?");
      periodArgs.push(startDay);
    } else if (period === "7d") {
      periodWhere.push("substr(published,1,10)>=?");
      periodArgs.push(d7Start);
    } else if (period === "30d") {
      periodWhere.push("substr(published,1,10)>=?");
      periodArgs.push(d30Start);
    } else if (period !== "history") {
      periodWhere.push("published>=? AND published<?");
      periodArgs.push(period === "today" ? today : yesterday, period === "yesterday" ? today : day(now + 86400000));
    }

    const matchedTotal = hasCustomRange
      ? this.db.prepare(`SELECT count(*) AS n FROM shared_1688_listings WHERE ${periodWhere.join(" AND ")}`).get(...periodArgs).n
      : (period === "7d" ? range_counts.d7 : period === "30d" ? range_counts.d30 : counts[period]);

    const allRows = this.db.prepare(`SELECT offer_id,listing,price,shop,source,published,cover,image,
      moq,prev_moq,sales_count,prev_sales_count,sales_delta,prev_price,prev_cover,cover_changed_at,cover_dhash
      FROM shared_1688_listings WHERE ${periodWhere.join(" AND ")}
      ORDER BY published DESC,offer_id DESC LIMIT 600`).all(...periodArgs);

    const normalizedRows = allRows.map(row => ({
      ...row,
      url: "https://detail.1688.com/offer/" + row.offer_id + ".html",
      image: row.cover ? "/1688/new-arrivals/images/" + row.cover : row.image
    }));

    const { clusters, byOfferId: resonanceMap } = buildResonanceClusters(normalizedRows);
    const pulseOfferIds = normalizedRows
      .filter(r => r.prev_price || r.prev_moq || r.sales_delta > 0 || r.prev_cover)
      .map(r => r.offer_id);
    const eventMap = this._eventsForOffers(pulseOfferIds);

    const pulseMap = new Map();
    for (const r of normalizedRows) {
      pulseMap.set(r.offer_id, buildPulse(r, eventMap.get(r.offer_id)));
    }
    const catalogMap = matchTenantCatalog(normalizedRows, options.ownProducts || [], pulseMap);

    const signals = {
      all: matchedTotal,
      resonance: 0,
      pulse: 0,
      gap: 0,
      threat: 0,
      owned: 0,
      cover_swapped: 0,
      price_drop: 0,
      sales_surge: 0
    };

    const enriched = normalizedRows.map(r => {
      const resonance = resonanceMap.get(r.offer_id) || null;
      const pulse = pulseMap.get(r.offer_id);
      const catalog = catalogMap.get(r.offer_id) || { status: "gap", label: "本店缺口" };
      if (resonance) signals.resonance++;
      if (pulse.has_pulse) {
        signals.pulse++;
        if (pulse.types.includes("cover_swapped")) signals.cover_swapped++;
        if (pulse.types.includes("price_drop")) signals.price_drop++;
        if (pulse.types.includes("sales_surge")) signals.sales_surge++;
      }
      if (catalog.status === "gap") signals.gap++;
      else if (catalog.status === "threat") signals.threat++;
      else if (catalog.status === "owned") signals.owned++;

      return {
        offer_id: r.offer_id,
        listing: r.listing,
        price: r.price,
        moq: r.moq || "",
        sales_count: r.sales_count >= 0 ? r.sales_count : null,
        shop: r.shop,
        source: r.source,
        published: r.published,
        url: r.url,
        image: r.image,
        resonance,
        pulse,
        catalog
      };
    });

    const limit = 30;
    let filtered = enriched;
    if (signal === "resonance") filtered = enriched.filter(x => Boolean(x.resonance));
    else if (signal === "pulse") filtered = enriched.filter(x => x.pulse.has_pulse);
    else if (signal === "gap") filtered = enriched.filter(x => x.catalog.status === "gap");
    else if (signal === "threat") filtered = enriched.filter(x => x.catalog.status === "threat");
    else if (signal === "owned") filtered = enriched.filter(x => x.catalog.status === "owned" || x.catalog.status === "threat");

    let items;
    let total;
    if (signal === "all" && (page - 1) * limit >= normalizedRows.length && matchedTotal > normalizedRows.length) {
      // Beyond the 600-item radar window in deep history pagination: fall back cleanly to DB offset.
      items = this.db.prepare(`SELECT offer_id,listing,price,shop,source,published,cover,image,moq,sales_count
        FROM shared_1688_listings WHERE ${periodWhere.join(" AND ")}
        ORDER BY published DESC,offer_id DESC LIMIT ? OFFSET ?`).all(...periodArgs, limit, (page - 1) * limit)
        .map(({ cover, image, sales_count, ...row }) => ({
          ...row,
          sales_count: sales_count >= 0 ? sales_count : null,
          url: "https://detail.1688.com/offer/" + row.offer_id + ".html",
          image: cover ? "/1688/new-arrivals/images/" + cover : image,
          resonance: null,
          pulse: buildPulse({ sales_count }),
          catalog: { status: "gap", label: "本店缺口" }
        }));
      total = matchedTotal;
    } else {
      items = filtered.slice((page - 1) * limit, page * limit);
      total = signal === "all" ? matchedTotal : filtered.length;
    }

    const sources = this.db.prepare("SELECT source,shop FROM shared_1688_listings GROUP BY source ORDER BY max(published) DESC").all();
    const data = {
      today, yesterday, counts, range_counts, sources, items, page, limit, total,
      date_from: dateFrom, date_to: dateTo, days: customDays,
      signal, signals, clusters: clusters.slice(0, 12)
    };
    if (!hasOwnCatalog && !q && page === 1 && signal === "all") {
      if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(key, { expires: now + 30000, data });
    }
    return data;
  }

  file(name) {
    if (!/^[\da-f]{64}\.(jpg|png|webp)$/.test(name) ||
      !this.db.prepare("SELECT 1 FROM shared_1688_listings WHERE cover=? OR prev_cover=? LIMIT 1").get(name, name))
      throw appError("图片不存在", 404, "COVER_NOT_FOUND");
    const full = path.join(this.dir, name);
    return fs.existsSync(full + ".webp") ? full + ".webp" : full;
  }
}

module.exports = { CompetitorFeed, coverUrl, previousDay };
