/** Calendar and minute-precision filters use Asia/Shanghai time and an exclusive UTC end boundary. */
function invalid(message) { return Object.assign(new Error(message), { statusCode: 400, code: "INVALID_DATE_RANGE" }); }

function dayStart(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  const ms = Date.parse(text + "T00:00:00+08:00");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(ms)
    || new Date(ms + 8 * 3600000).toISOString().slice(0, 10) !== text) throw invalid(name + "不是有效日期。");
  return ms;
}

function parseTimestamp(value, name, isEnd) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const base = dayStart(text, name);
    return isEnd ? base + 86400000 : base;
  }
  const localMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(text);
  if (localMatch) {
    const datePart = localMatch[1];
    const hh = Number(localMatch[2]);
    const mm = Number(localMatch[3]);
    const ss = localMatch[4] !== undefined ? Number(localMatch[4]) : 0;
    if (hh > 23 || mm > 59 || ss > 59) throw invalid(name + "不是有效时间。");
    dayStart(datePart, name);
    const secStr = String(ss).padStart(2, "0");
    const msStr = localMatch[5] ? String(localMatch[5]).padEnd(3, "0") : "000";
    const parsed = Date.parse(`${datePart}T${localMatch[2]}:${localMatch[3]}:${secStr}.${msStr}+08:00`);
    if (!Number.isFinite(parsed)) throw invalid(name + "不是有效时间。");
    if (!isEnd) return parsed;
    if (localMatch[4] === undefined) return parsed + 60000;
    if (localMatch[5] === undefined) return parsed + 1000;
    return parsed + 1;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw invalid(name + "不是有效时间。");
  return isEnd ? parsed + 1 : parsed;
}

function resolveDateRange(options = {}, fallbackMinutes = null) {
  const hasPrecise = Boolean(
    (options.start_at !== undefined && options.start_at !== null && String(options.start_at).trim() !== "")
    || (options.end_at !== undefined && options.end_at !== null && String(options.end_at).trim() !== "")
  );
  if (hasPrecise) {
    const start = parseTimestamp(options.start_at, "开始时间", false);
    const end = parseTimestamp(options.end_at, "结束时间", true);
    if (start !== null && end !== null && start >= end) throw invalid("开始时间不能晚于结束时间。");
    return {
      start,
      end,
      startIso: start === null ? null : new Date(start).toISOString(),
      endIso: end === null ? null : new Date(end).toISOString(),
      date_from: start === null ? null : new Date(start + 8 * 3600000).toISOString().slice(0, 10),
      date_to: end === null ? null : new Date((end - 1) + 8 * 3600000).toISOString().slice(0, 10),
      start_at: options.start_at ? String(options.start_at).trim() : null,
      end_at: options.end_at ? String(options.end_at).trim() : null,
      window_minutes: 0,
      is_precise: true
    };
  }
  const hasRange = Boolean(options.date_from || options.date_to);
  const from = hasRange ? options.date_from : options.date;
  const to = hasRange ? options.date_to : options.date;
  let start = dayStart(from, "开始日期"), end = dayStart(to, "结束日期");
  if (end !== null) end += 86400000;
  if (start !== null && end !== null && start >= end) throw invalid("开始日期不能晚于结束日期。");
  let minutes = options.minutes === undefined || options.minutes === "" ? fallbackMinutes : options.minutes;
  if (start === null && end === null && minutes !== null) {
    if (String(minutes).toLowerCase() === "all") minutes = 0;
    minutes = Number(minutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1000000000) throw invalid("查询分钟数无效。");
    if (minutes > 0) start = Date.now() - minutes * 60000;
  }
  return {
    start,
    end,
    startIso: start === null ? null : new Date(start).toISOString(),
    endIso: end === null ? null : new Date(end).toISOString(),
    date_from: from || null,
    date_to: to || null,
    start_at: null,
    end_at: null,
    window_minutes: start === null || hasRange || options.date ? 0 : Number(minutes || 0),
    is_precise: false
  };
}
const BJ_OFFSET_MS = 8 * 3600000;
const TEN_MIN_MS = 10 * 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

function toBjIso(ms) {
  return new Date(ms + BJ_OFFSET_MS).toISOString();
}

/**
 * Build lossless Asia/Shanghai time buckets covering both the requested range and all observed timestamps.
 * Guarantees every observed timestamp resolves to a bucket key present in the returned list.
 */
function createTimeBuckets(range, observedTimestampsMs, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const validTs = Array.isArray(observedTimestampsMs)
    ? observedTimestampsMs.filter((t) => Number.isFinite(t))
    : [];
  const minObs = validTs.length ? Math.min(...validTs) : null;
  const maxObs = validTs.length ? Math.max(...validTs) : null;

  let winStart = range && range.start !== null && range.start !== undefined ? Number(range.start) : null;
  let winEnd = range && range.end !== null && range.end !== undefined ? Number(range.end) : null;

  if (winStart === null && winEnd === null) {
    if (minObs !== null && maxObs !== null) {
      winStart = minObs;
      winEnd = maxObs + 1;
    } else {
      const todayStr = toBjIso(now).slice(0, 10);
      winStart = Date.parse(todayStr + "T00:00:00+08:00");
      winEnd = winStart + DAY_MS;
    }
  } else if (winStart !== null && winEnd === null) {
    winEnd = Math.max(now, maxObs !== null ? maxObs + 1 : now);
    if (winEnd <= winStart) winEnd = winStart + HOUR_MS;
  } else if (winStart === null && winEnd !== null) {
    winStart = minObs !== null ? Math.min(minObs, winEnd - 1) : (winEnd - DAY_MS);
  }

  if (minObs !== null && minObs < winStart) winStart = minObs;
  if (maxObs !== null && maxObs >= winEnd) winEnd = maxObs + 1;

  const spanMs = Math.max(1, winEnd - winStart);
  const buckets = [];
  let granularity = "day";
  let keyForMs;

  if (spanMs <= 3 * HOUR_MS) {
    granularity = "10m";
    const first = Math.floor((winStart + BJ_OFFSET_MS) / TEN_MIN_MS) * TEN_MIN_MS - BJ_OFFSET_MS;
    const last = Math.floor((winEnd - 1 + BJ_OFFSET_MS) / TEN_MIN_MS) * TEN_MIN_MS - BJ_OFFSET_MS;
    const sameDay = toBjIso(first).slice(0, 10) === toBjIso(last).slice(0, 10);
    for (let t = first; t <= last; t += TEN_MIN_MS) {
      const bj = toBjIso(t);
      const key = bj.slice(0, 16).replace("T", " ");
      buckets.push({
        key,
        label: sameDay ? bj.slice(11, 16) : bj.slice(5, 16).replace("T", " "),
        full_label: key
      });
    }
    keyForMs = (ms) => {
      const floored = Math.floor((ms + BJ_OFFSET_MS) / TEN_MIN_MS) * TEN_MIN_MS - BJ_OFFSET_MS;
      return toBjIso(floored).slice(0, 16).replace("T", " ");
    };
  } else if (spanMs <= 48 * HOUR_MS) {
    granularity = "hour";
    const first = Math.floor((winStart + BJ_OFFSET_MS) / HOUR_MS) * HOUR_MS - BJ_OFFSET_MS;
    const last = Math.floor((winEnd - 1 + BJ_OFFSET_MS) / HOUR_MS) * HOUR_MS - BJ_OFFSET_MS;
    const sameDay = toBjIso(first).slice(0, 10) === toBjIso(last).slice(0, 10);
    for (let t = first; t <= last; t += HOUR_MS) {
      const bj = toBjIso(t);
      const key = bj.slice(0, 13).replace("T", " ");
      buckets.push({
        key,
        label: sameDay ? (bj.slice(11, 13) + ":00") : (bj.slice(5, 13).replace("T", " ") + ":00"),
        full_label: key + ":00"
      });
    }
    keyForMs = (ms) => toBjIso(ms).slice(0, 13).replace("T", " ");
  } else if (spanMs <= 95 * DAY_MS) {
    granularity = "day";
    const first = Math.floor((winStart + BJ_OFFSET_MS) / DAY_MS) * DAY_MS - BJ_OFFSET_MS;
    const last = Math.floor((winEnd - 1 + BJ_OFFSET_MS) / DAY_MS) * DAY_MS - BJ_OFFSET_MS;
    for (let t = first; t <= last; t += DAY_MS) {
      const dStr = toBjIso(t).slice(0, 10);
      buckets.push({
        key: dStr,
        label: dStr.slice(5),
        full_label: dStr
      });
    }
    keyForMs = (ms) => toBjIso(ms).slice(0, 10);
  } else {
    granularity = "month";
    const startBj = toBjIso(winStart);
    const endBj = toBjIso(winEnd - 1);
    let y = Number(startBj.slice(0, 4));
    let m = Number(startBj.slice(5, 7));
    const endY = Number(endBj.slice(0, 4));
    const endM = Number(endBj.slice(5, 7));
    while (y < endY || (y === endY && m <= endM)) {
      const ym = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
      buckets.push({ key: ym, label: ym, full_label: ym });
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    keyForMs = (ms) => toBjIso(ms).slice(0, 7);
  }

  return {
    granularity,
    start_ms: winStart,
    end_ms: winEnd,
    start_iso: new Date(winStart).toISOString(),
    end_iso: new Date(winEnd).toISOString(),
    date_from: toBjIso(winStart).slice(0, 10),
    date_to: toBjIso(Math.max(winStart, winEnd - 1)).slice(0, 10),
    buckets,
    keyForMs
  };
}

module.exports = { resolveDateRange, dayStart, parseTimestamp, createTimeBuckets };
