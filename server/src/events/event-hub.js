const { getTenantContext } = require("../db/tenant-context");

/** Tenant-partitioned in-memory SSE hub that isolates broadcasts per tenantId. */
class EventHub {
  /** Create an empty tenant-bucketed SSE registry. */
  constructor(options) {
    const settings = options || {};
    this.buckets = new Map();
    this.maxHistory = Number(settings.maxHistory || 100);
    this.heartbeatMs = Number(settings.heartbeatMs || 15000);
    this.retryMs = Number(settings.retryMs || 5000);
    this.writeLog = settings.writeLog;
  }

  /** Resolve or lazily create the isolated subscriber bucket for one tenantId. */
  getBucket(tenantId) {
    const key = Number(tenantId);
    if (!Number.isFinite(key) || key <= 0) {
      return null;
    }
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        tenantId: key,
        clients: [],
        history: [],
        sequence: 0,
        lastActiveAt: Date.now()
      };
      this.buckets.set(key, bucket);
    }
    bucket.lastActiveAt = Date.now();
    return bucket;
  }

  /** Create one SSE frame with a browser-resumable event identifier. */
  createSseMessage(payload, eventId) {
    const idLine = eventId === undefined || eventId === null ? "" : "id: " + String(eventId) + "\n";
    return idLine + "data: " + JSON.stringify(payload) + "\n\n";
  }

  /** Read the last event cursor sent by a browser during an SSE reconnect. */
  getEventCursor(request) {
    const headers = request && request.headers ? request.headers : {};
    const query = request && request.query ? request.query : {};
    const headerValue = headers["last-event-id"] || headers["Last-Event-ID"];
    const queryValue = query.after || query.lastEventId || query.last_event_id;
    const cursor = Number(headerValue || queryValue || 0);
    return Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
  }

  /** Remove one product SSE client and stop its heartbeat timer. */
  removeClient(bucket, client) {
    if (!client || client.closed) {
      return;
    }
    client.closed = true;
    if (client.heartbeat) {
      clearInterval(client.heartbeat);
      client.heartbeat = null;
    }
    if (bucket) {
      const index = bucket.clients.indexOf(client);
      if (index >= 0) {
        bucket.clients.splice(index, 1);
      }
      bucket.lastActiveAt = Date.now();
    }
  }

  /** Write one event frame and evict a disconnected or backpressured client. */
  writeClient(bucket, client, message) {
    if (!client || client.closed) {
      return false;
    }
    try {
      const writable = client.response.write(message);
      if (writable === false) {
        this.removeClient(bucket, client);
        if (client.response && typeof client.response.destroy === "function") {
          client.response.destroy();
        }
        return false;
      }
      return true;
    } catch (error) {
      this.removeClient(bucket, client);
      return false;
    }
  }

  /** Start a bounded heartbeat that keeps one tenant SSE stream alive. */
  startHeartbeat(bucket, client) {
    const hub = this;
    function writeHeartbeat() {
      hub.writeClient(bucket, client, ": heartbeat\n\n");
    }
    client.heartbeat = setInterval(writeHeartbeat, this.heartbeatMs);
    if (client.heartbeat && typeof client.heartbeat.unref === "function") {
      client.heartbeat.unref();
    }
  }

  /** Store one bounded invalidation event inside the tenant's bucket only. */
  rememberEvent(bucket, event) {
    bucket.history.push(event);
    if (bucket.history.length > this.maxHistory) {
      bucket.history.splice(0, bucket.history.length - this.maxHistory);
    }
  }

  /** Attach one authenticated browser to its tenant-specific SSE stream. */
  connect(request, response, explicitTenantId, clientMeta) {
    const tenantId = explicitTenantId !== undefined && explicitTenantId !== null
      ? Number(explicitTenantId)
      : Number(getTenantContext() && getTenantContext().tenantId);
    const bucket = this.getBucket(tenantId);
    if (!bucket) {
      response.status(401).json({ ok: false, data: null, error: { code: "AUTH_REQUIRED", message: "SSE 订阅缺少有效租户身份。" } });
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    if (typeof response.flushHeaders === "function") {
      response.flushHeaders();
    }
    const meta = clientMeta && typeof clientMeta === "object" ? clientMeta : {};
    const client = {
      response: response,
      heartbeat: null,
      closed: false,
      tenantId: tenantId,
      userId: meta.userId ? Number(meta.userId) : null,
      deviceId: meta.deviceId ? Number(meta.deviceId) : null,
      apiTokenId: meta.apiTokenId ? Number(meta.apiTokenId) : null
    };
    const cursor = this.getEventCursor(request);
    bucket.clients.push(client);
    this.writeClient(bucket, client, "retry: " + this.retryMs + "\n\n");
    let replayedCount = 0;
    if (cursor > 0) {
      for (let index = 0; index < bucket.history.length; index += 1) {
        const event = bucket.history[index];
        if (Number(event.event_id) <= cursor) {
          continue;
        }
        if (!this.writeClient(bucket, client, this.createSseMessage(event, event.event_id))) {
          break;
        }
        replayedCount += 1;
      }
    }
    if (cursor === 0 || replayedCount === 0) {
      const initialEvent = { resource: "system", action: "connected", tenant_id: tenantId, ids: [], version: 1 };
      this.writeClient(bucket, client, this.createSseMessage(initialEvent));
    }
    if (!client.closed) {
      this.startHeartbeat(bucket, client);
    }
    if (typeof this.writeLog === "function") {
      this.writeLog("BROADCAST", "Tenant SSE connected", {
        stream: "product",
        tenant_id: tenantId,
        subscriber_count: bucket.clients.length,
        replayed_count: replayedCount
      }, request.requestId);
    }
    const hub = this;
    function removeDisconnectedClient() {
      hub.removeClient(bucket, client);
    }
    request.on("close", removeDisconnectedClient);
    if (typeof response.on === "function") {
      response.on("error", removeDisconnectedClient);
    }
  }

  /** Immediately close connected SSE streams matching revoked tenant/user/device/token identity. */
  disconnect(filter) {
    const target = filter && typeof filter === "object" ? filter : {};
    const targetTenantId = target.tenantId !== undefined && target.tenantId !== null ? Number(target.tenantId) : null;
    const targetUserId = target.userId !== undefined && target.userId !== null ? Number(target.userId) : null;
    const targetDeviceId = target.deviceId !== undefined && target.deviceId !== null ? Number(target.deviceId) : null;
    const targetApiTokenId = target.apiTokenId !== undefined && target.apiTokenId !== null ? Number(target.apiTokenId) : null;
    if (!targetTenantId && !targetUserId && !targetDeviceId && !targetApiTokenId) {
      return 0;
    }
    const targetBuckets = targetTenantId ? [this.buckets.get(targetTenantId)].filter(Boolean) : Array.from(this.buckets.values());
    let closedCount = 0;
    for (const bucket of targetBuckets) {
      for (let i = bucket.clients.length - 1; i >= 0; i -= 1) {
        const client = bucket.clients[i];
        if (!client || client.closed) continue;
        if (targetUserId && client.userId !== targetUserId) continue;
        if (targetDeviceId && client.deviceId !== targetDeviceId) continue;
        if (targetApiTokenId && client.apiTokenId !== targetApiTokenId) continue;
        this.removeClient(bucket, client);
        try {
          if (client.response && !client.response.writableEnded && !client.response.destroyed && typeof client.response.end === "function") {
            client.response.end(() => {
              if (typeof client.response.destroy === "function") client.response.destroy();
            });
          } else if (client.response && typeof client.response.destroy === "function") {
            client.response.destroy();
          }
        } catch (_) {}
        closedCount += 1;
      }
    }
    return closedCount;
  }

  /** Publish one invalidation event strictly to the owning tenant's connected clients. */
  publish(event, requestId, explicitTenantId) {
    const tenantId = explicitTenantId !== undefined && explicitTenantId !== null
      ? Number(explicitTenantId)
      : Number(getTenantContext() && getTenantContext().tenantId);
    const bucket = this.getBucket(tenantId);
    if (!bucket) {
      return;
    }
    const payload = event && typeof event === "object" ? Object.assign({}, event) : {};
    payload.tenant_id = tenantId;
    payload.event_id = ++bucket.sequence;
    this.rememberEvent(bucket, payload);
    const message = this.createSseMessage(payload, payload.event_id);
    const subscriberCount = bucket.clients.length;
    let deliveredCount = 0;
    for (let index = bucket.clients.length - 1; index >= 0; index -= 1) {
      if (this.writeClient(bucket, bucket.clients[index], message)) {
        deliveredCount += 1;
      }
    }
    if (typeof this.writeLog === "function") {
      this.writeLog("BROADCAST", "Tenant SSE broadcast", {
        stream: "product",
        tenant_id: tenantId,
        subscriber_count: subscriberCount,
        delivered_count: deliveredCount,
        resource: event && event.resource,
        action: event && event.action,
        ids: event && event.ids,
        version: event && event.version,
        event_id: payload.event_id
      }, requestId);
    }
  }
}

module.exports = { EventHub: EventHub };
