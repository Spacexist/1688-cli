/** HTTP controller for standalone free-canvas boards, concurrent runs, and visual scene-set templates. */
class CanvasBoardController {
  constructor(service) {
    this.service = service;
  }

  send(req, res, data, status = 200) {
    res.status(status).json({ ok: true, data, error: null, meta: { request_id: req.requestId } });
  }

  listBoards(req, res, next) {
    try { this.send(req, res, this.service.listBoards()); } catch (error) { next(error); }
  }

  createBoard(req, res, next) {
    try { this.send(req, res, this.service.createBoard(req.validatedBody), 201); } catch (error) { next(error); }
  }

  readBoard(req, res, next) {
    try { this.send(req, res, this.service.readBoard(req.params.boardId)); } catch (error) { next(error); }
  }

  renameBoard(req, res, next) {
    try { this.send(req, res, this.service.renameBoard(req.params.boardId, req.validatedBody.title)); } catch (error) { next(error); }
  }

  deleteBoard(req, res, next) {
    try { this.send(req, res, this.service.deleteBoard(req.params.boardId)); } catch (error) { next(error); }
  }

  saveBoard(req, res, next) {
    try { this.send(req, res, this.service.saveBoard(req.params.boardId, req.validatedBody)); } catch (error) { next(error); }
  }

  async run(req, res, next) {
    try {
      const data = await this.service.run(req.params.boardId, req.validatedBody, req.requestId);
      this.send(req, res, data, 202);
    } catch (error) {
      next(error);
    }
  }

  resetChat(req, res, next) {
    try { this.send(req, res, this.service.resetChat(req.params.boardId)); } catch (error) { next(error); }
  }

  listTemplates(req, res, next) {
    try { this.send(req, res, this.service.listTemplates()); } catch (error) { next(error); }
  }

  saveCustomTemplate(req, res, next) {
    try { this.send(req, res, this.service.saveCustomTemplate(req.validatedBody)); } catch (error) { next(error); }
  }

  deleteCustomTemplate(req, res, next) {
    try { this.send(req, res, this.service.deleteCustomTemplate(req.params.templateId)); } catch (error) { next(error); }
  }

  saveCustomCoverTemplate(req, res, next) {
    try { this.send(req, res, this.service.saveCustomCoverTemplate(req.validatedBody), 201); } catch (error) { next(error); }
  }

  deleteCustomCoverTemplate(req, res, next) {
    try { this.send(req, res, this.service.deleteCustomCoverTemplate(req.params.templateId)); } catch (error) { next(error); }
  }

  queueStatus(req, res, next) {
    try { this.send(req, res, { queue_status: this.service.getQueueStatus() }); } catch (error) { next(error); }
  }

  async generateCopywriting(req, res, next) {
    try {
      const data = await this.service.generateCopywriting(req.params.boardId, req.validatedBody, req.requestId);
      this.send(req, res, data);
    } catch (error) {
      next(error);
    }
  }

  async saveProduct(req, res, next) {
    try {
      const data = await this.service.saveProduct(req.validatedBody, req.requestId);
      this.send(req, res, data, data?.created ? 201 : 200);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { CanvasBoardController };
