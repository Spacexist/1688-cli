/**
 * Lightweight microkernel module loader.
 * Mounts domain manifests cleanly, registers declarative capabilities/resources,
 * and aggregates lifecycle hooks (`hasActiveWork`, `shutdown`).
 */
class ModuleLoader {
  constructor(options = {}) {
    this.registry = options.registry;
    this._modules = [];
    this._ids = new Set();
  }

  register(manifest) {
    const mod = manifest && typeof manifest === "object" ? manifest : null;
    if (!mod || !mod.id) {
      throw new Error("Domain module manifest requires an `id`.");
    }
    if (this._ids.has(mod.id)) {
      throw new Error(`Duplicate domain module id: "${mod.id}"`);
    }
    this._ids.add(mod.id);
    this._modules.push(mod);
    return this;
  }

  mountAll(app, kernelContext) {
    for (const mod of this._modules) {
      if (typeof mod.mountHttp === "function") {
        mod.mountHttp(app, kernelContext);
      }
      if (this.registry && typeof mod.registerCapabilities === "function") {
        mod.registerCapabilities(this.registry, kernelContext);
      }
      if (this.registry && typeof mod.registerResources === "function") {
        mod.registerResources(this.registry, kernelContext);
      }
    }
    return this;
  }

  listModules() {
    return this._modules.map(mod => ({
      id: mod.id,
      version: mod.version || "1.0.0",
      description: mod.description || ""
    }));
  }

  hasActiveWork() {
    for (const mod of this._modules) {
      if (typeof mod.hasActiveWork === "function" && mod.hasActiveWork()) {
        return true;
      }
    }
    return false;
  }

  async shutdown() {
    for (let i = this._modules.length - 1; i >= 0; i -= 1) {
      const mod = this._modules[i];
      if (typeof mod.shutdown === "function") {
        await mod.shutdown();
      }
    }
  }
}

module.exports = { ModuleLoader };
