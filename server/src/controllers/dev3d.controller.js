/** HTTP controller for extensible 3D product development catalog, parts, schemes, and Image-to-3D jobs. */
class Dev3dController {
  constructor(service) {
    this.service = service;
  }

  send(req, res, data, status = 200) {
    res.status(status).json({ ok: true, data, error: null, meta: { request_id: req.requestId } });
  }

  listCatalog(req, res, next) {
    try { this.send(req, res, this.service.listCatalog()); } catch (error) { next(error); }
  }

  createCustomPart(req, res, next) {
    try { this.send(req, res, { part: this.service.createCustomPart(req.validatedBody) }, 201); } catch (error) { next(error); }
  }

  updateCustomPart(req, res, next) {
    try { this.send(req, res, { part: this.service.updateCustomPart(req.params.partId, req.validatedBody) }); } catch (error) { next(error); }
  }

  deleteCustomPart(req, res, next) {
    try { this.send(req, res, this.service.deleteCustomPart(req.params.partId)); } catch (error) { next(error); }
  }

  listSchemes(req, res, next) {
    try { this.send(req, res, this.service.listSchemes()); } catch (error) { next(error); }
  }

  createScheme(req, res, next) {
    try { this.send(req, res, { scheme: this.service.createScheme(req.validatedBody) }, 201); } catch (error) { next(error); }
  }

  updateScheme(req, res, next) {
    try { this.send(req, res, { scheme: this.service.updateScheme(req.params.schemeId, req.validatedBody) }); } catch (error) { next(error); }
  }

  deleteScheme(req, res, next) {
    try { this.send(req, res, this.service.deleteScheme(req.params.schemeId)); } catch (error) { next(error); }
  }

  async submitImageTo3d(req, res, next) {
    try {
      const job = await this.service.submitImageTo3d(req.validatedBody);
      this.send(req, res, { job }, 202);
    } catch (error) {
      next(error);
    }
  }

  getImageTo3dJob(req, res, next) {
    try { this.send(req, res, { job: this.service.getImageTo3dJob(req.params.jobId) }); } catch (error) { next(error); }
  }
}

module.exports = { Dev3dController };
