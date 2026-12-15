const { AsyncLocalStorage } = require("node:async_hooks");

const auditRequestContext = new AsyncLocalStorage();
function getCurrentRequestContext() { return auditRequestContext.getStore() || null; }

module.exports = { auditRequestContext, getCurrentRequestContext };
