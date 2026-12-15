"use strict";

const { randomBytes } = require("node:crypto");
const { requireTenantId } = require("../db/tenant-context");
const { runInTransaction } = require("../db/sqlite");

const STUDIO_STEPS = Object.freeze(["images", "sku", "listing", "detail", "compose", "upload"]);

function defaultStages() {
  const out = {};
  for (const step of STUDIO_STEPS) {
    out[step] = { status: "idle", updated_at: null, product_version: null, summary: "" };
  }
  return out;
}

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function hydratePipeline(row) {
  if (!row) {
    return {
      stages: defaultStages(),
      media_lineage: {},
      compose_options: {},
      updated_at: null
    };
  }
  const savedStages = parseJson(row.stages_json, {});
  const stages = defaultStages();
  for (const step of STUDIO_STEPS) {
    if (savedStages[step] && typeof savedStages[step] === "object") {
      stages[step] = Object.assign({}, stages[step], savedStages[step]);
    }
  }
  return {
    platform: row.platform,
    platform_id: row.platform_id,
    stages,
    media_lineage: parseJson(row.media_lineage_json, {}),
    compose_options: parseJson(row.compose_options_json, {}),
    updated_at: row.updated_at || null
  };
}

function hydrateRevision(row) {
  if (!row) return null;
  return {
    id: row.id,
    platform: row.platform,
    platform_id: row.platform_id,
    step: row.step,
    base_version: Number(row.base_version || 1),
    decision: row.decision,
    status: row.status,
    summary: row.summary || "",
    items: parseJson(row.items_json, []),
    actor_user_id: row.actor_user_id ? Number(row.actor_user_id) : null,
    created_at: row.created_at,
    resolved_at: row.resolved_at || null,
    resolution_note: row.resolution_note || ""
  };
}

/** Tenant-isolated SQLite persistence for Studio 6-step pipelines and structured revision tickets. */
class StudioRepository {
  constructor(db) {
    this.db = db;
  }

  transaction(fn) {
    return runInTransaction(this.db, fn);
  }

  getPipeline(platform, platformId, tenantId) {
    const tenant = requireTenantId(tenantId);
    const row = this.db.prepare(
      "SELECT platform, platform_id, stages_json, media_lineage_json, compose_options_json, updated_at "
      + "FROM studio_pipelines WHERE tenant_id = ? AND platform = ? AND platform_id = ?"
    ).get(tenant, String(platform), String(platformId));
    return hydratePipeline(row);
  }

  listPipelines(tenantId) {
    const tenant = requireTenantId(tenantId);
    const rows = this.db.prepare(
      "SELECT platform, platform_id, stages_json, media_lineage_json, compose_options_json, updated_at "
      + "FROM studio_pipelines WHERE tenant_id = ? ORDER BY updated_at DESC"
    ).all(tenant);
    const map = new Map();
    for (const row of rows) {
      map.set(row.platform + ":" + row.platform_id, hydratePipeline(row));
    }
    return map;
  }

  savePipeline(platform, platformId, data, tenantId) {
    const tenant = requireTenantId(tenantId);
    const now = new Date().toISOString();
    const stages = data.stages || defaultStages();
    const mediaLineage = data.media_lineage || {};
    const composeOptions = data.compose_options || {};
    this.db.prepare(
      "INSERT INTO studio_pipelines (tenant_id, platform, platform_id, stages_json, media_lineage_json, compose_options_json, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?) "
      + "ON CONFLICT(tenant_id, platform, platform_id) DO UPDATE SET "
      + "stages_json = excluded.stages_json, media_lineage_json = excluded.media_lineage_json, "
      + "compose_options_json = excluded.compose_options_json, updated_at = excluded.updated_at"
    ).run(
      tenant,
      String(platform),
      String(platformId),
      JSON.stringify(stages),
      JSON.stringify(mediaLineage),
      JSON.stringify(composeOptions),
      now
    );
    return {
      platform: String(platform),
      platform_id: String(platformId),
      stages,
      media_lineage: mediaLineage,
      compose_options: composeOptions,
      updated_at: now
    };
  }

  createRevision(payload, tenantId) {
    const tenant = requireTenantId(tenantId);
    const id = "rev_" + randomBytes(8).toString("hex");
    const now = new Date().toISOString();
    const status = payload.decision === "approved" ? "resolved" : "open";
    const resolvedAt = status === "resolved" ? now : null;
    this.db.prepare(
      "INSERT INTO studio_revisions "
      + "(id, tenant_id, platform, platform_id, step, base_version, decision, status, summary, items_json, actor_user_id, created_at, resolved_at, resolution_note) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      tenant,
      String(payload.platform),
      String(payload.platform_id),
      String(payload.step),
      Number(payload.base_version || 1),
      String(payload.decision),
      status,
      String(payload.summary || ""),
      JSON.stringify(Array.isArray(payload.items) ? payload.items : []),
      payload.actor_user_id ? Number(payload.actor_user_id) : null,
      now,
      resolvedAt,
      ""
    );
    return this.getRevision(id, tenant);
  }

  getRevision(id, tenantId) {
    const tenant = requireTenantId(tenantId);
    const row = this.db.prepare(
      "SELECT * FROM studio_revisions WHERE tenant_id = ? AND id = ?"
    ).get(tenant, String(id));
    return hydrateRevision(row);
  }

  listRevisions(filter = {}, tenantId) {
    const tenant = requireTenantId(tenantId);
    const where = ["tenant_id = ?"];
    const params = [tenant];
    if (filter.platform) {
      where.push("platform = ?");
      params.push(String(filter.platform));
    }
    if (filter.platform_id) {
      where.push("platform_id = ?");
      params.push(String(filter.platform_id));
    }
    if (filter.step) {
      where.push("step = ?");
      params.push(String(filter.step));
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(String(filter.status));
    }
    if (filter.decision) {
      where.push("decision = ?");
      params.push(String(filter.decision));
    }
    const limit = Math.max(1, Math.min(100, Number(filter.limit || 30)));
    params.push(limit);
    const rows = this.db.prepare(
      "SELECT * FROM studio_revisions WHERE " + where.join(" AND ") + " ORDER BY created_at DESC LIMIT ?"
    ).all(...params);
    return rows.map(hydrateRevision);
  }

  countOpenRevisionsByProduct(tenantId) {
    const tenant = requireTenantId(tenantId);
    const rows = this.db.prepare(
      "SELECT platform, platform_id, COUNT(*) AS cnt FROM studio_revisions "
      + "WHERE tenant_id = ? AND status = 'open' AND decision = 'changes_requested' "
      + "GROUP BY platform, platform_id"
    ).all(tenant);
    const map = new Map();
    for (const row of rows) {
      map.set(row.platform + ":" + row.platform_id, Number(row.cnt || 0));
    }
    return map;
  }

  resolveRevision(id, note, tenantId) {
    const tenant = requireTenantId(tenantId);
    const now = new Date().toISOString();
    const info = this.db.prepare(
      "UPDATE studio_revisions SET status = 'resolved', resolved_at = ?, resolution_note = ? "
      + "WHERE tenant_id = ? AND id = ? AND status = 'open'"
    ).run(now, String(note || ""), tenant, String(id));
    if (!info.changes) return null;
    return this.getRevision(id, tenant);
  }

  resolveOpenForStep(platform, platformId, step, note, tenantId) {
    const tenant = requireTenantId(tenantId);
    const now = new Date().toISOString();
    const params = [now, String(note || ""), tenant, String(platform), String(platformId)];
    let sql = "UPDATE studio_revisions SET status = 'resolved', resolved_at = ?, resolution_note = ? "
      + "WHERE tenant_id = ? AND platform = ? AND platform_id = ? AND status = 'open'";
    if (step && step !== "all") {
      sql += " AND (step = ? OR step = 'all')";
      params.push(String(step));
    }
    return this.db.prepare(sql).run(...params).changes;
  }
}

module.exports = { StudioRepository, STUDIO_STEPS, defaultStages };
