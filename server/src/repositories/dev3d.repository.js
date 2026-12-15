const { randomUUID } = require("node:crypto");
const { createTaskStore } = require("./task.repository");
const { runInTransaction } = require("../db/sqlite");
const { assertImageMetadataOnly } = require("../storage/image-metadata");

const PART_ID_PATTERN = /^d3p-[a-zA-Z0-9-]+$/;
const SCHEME_ID_PATTERN = /^d3s-[a-zA-Z0-9-]+$/;
const JOB_ID_PATTERN = /^d3j-[a-zA-Z0-9-]+$/;

/** Tenant-scoped persistence for 3D custom parts, development schemes, and image-to-3D jobs. */
class Dev3dRepository {
  constructor(options) {
    this.db = options.db;
    this.partStore = createTaskStore({ db: this.db, taskType: "dev3d_custom_part" });
    this.schemeStore = createTaskStore({ db: this.db, taskType: "dev3d_scheme" });
    this.jobStore = createTaskStore({ db: this.db, taskType: "dev3d_img3d_job" });
  }

  transaction(callback) {
    return runInTransaction(this.db, callback);
  }

  listCustomParts() {
    return (this.partStore.list(undefined, "updated_at") || []).filter(p => p && PART_ID_PATTERN.test(String(p.id || "")));
  }

  readCustomPart(partId) {
    if (!PART_ID_PATTERN.test(String(partId || ""))) return null;
    return this.partStore.read(partId);
  }

  createCustomPart(input) {
    const id = "d3p-" + randomUUID().replace(/-/g, "").slice(0, 14);
    const now = new Date().toISOString();
    const record = { ...input, id, custom: true, status: "saved", created_at: now, updated_at: now };
    assertImageMetadataOnly(record);
    return this.partStore.save(record);
  }

  updateCustomPart(partId, patch) {
    return runInTransaction(this.db, () => {
      const current = this.readCustomPart(partId);
      if (!current) return null;
      const next = { ...current, ...patch, id: current.id, custom: true, updated_at: new Date().toISOString() };
      assertImageMetadataOnly(next);
      return this.partStore.save(next);
    });
  }

  deleteCustomPart(partId) {
    const current = this.readCustomPart(partId);
    if (!current) return false;
    this.partStore.cancel(partId, current);
    return true;
  }

  listSchemes() {
    return (this.schemeStore.list(undefined, "updated_at") || []).filter(s => s && SCHEME_ID_PATTERN.test(String(s.id || "")));
  }

  readScheme(schemeId) {
    if (!SCHEME_ID_PATTERN.test(String(schemeId || ""))) return null;
    return this.schemeStore.read(schemeId);
  }

  createScheme(input) {
    const id = "d3s-" + randomUUID().replace(/-/g, "").slice(0, 14);
    const now = new Date().toISOString();
    const record = { ...input, id, status: "saved", created_at: now, updated_at: now };
    assertImageMetadataOnly(record);
    return this.schemeStore.save(record);
  }

  updateScheme(schemeId, patch) {
    return runInTransaction(this.db, () => {
      const current = this.readScheme(schemeId);
      if (!current) return null;
      const next = { ...current, ...patch, id: current.id, updated_at: new Date().toISOString() };
      assertImageMetadataOnly(next);
      return this.schemeStore.save(next);
    });
  }

  deleteScheme(schemeId) {
    const current = this.readScheme(schemeId);
    if (!current) return false;
    this.schemeStore.cancel(schemeId, current);
    return true;
  }

  readImage3dJob(jobId) {
    if (!JOB_ID_PATTERN.test(String(jobId || ""))) return null;
    return this.jobStore.read(jobId);
  }

  saveImage3dJob(job) {
    const safeId = JOB_ID_PATTERN.test(String(job?.id || ""))
      ? job.id
      : ("d3j-" + randomUUID().replace(/-/g, "").slice(0, 14));
    const record = { ...job, id: safeId, updated_at: new Date().toISOString() };
    assertImageMetadataOnly(record);
    return this.jobStore.save(record);
  }
}

module.exports = { Dev3dRepository };
