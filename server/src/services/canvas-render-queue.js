"use strict";

const { ConcurrencyController } = require("./concurrency-controller");

// Overlapping native canvas operations can terminate the Windows process.
// Studio, scene assembly and cover templates must use this same slot. The
// controller preserves the caller's async context and releases on failure.
const renderer = new ConcurrencyController({ getConcurrency: () => 1 });

function withCanvasRenderer(task) {
  return renderer.run(task);
}

module.exports = { withCanvasRenderer };
