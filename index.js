import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { Models } from "@opencode-ai/models";

export const CATALOG_SOURCES = {
  v1: "https://models.opencode.ai/catalog.json",
  v2: "https://models.opencode.ai/experimental/v2.0/api.json",
};

export const DEFAULT_PROVIDER_PRIORITY = [
  "deepseek",
  "zhipuai",
  "moonshotai",
  "minimax",
  "alibaba",
  "openai",
  "anthropic",
  "google",
  "xai",
  "mistral",
];

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_FAIL_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MODALITY_NAMES = ["text", "image", "audio", "video", "pdf"];

const sharedCaches = new Map();

export function clearCatalogCache() {
  sharedCaches.clear();
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function providerRank(provider, priority) {
  const rank = priority.indexOf(provider);
  return rank === -1 ? priority.length : rank;
}

function isCatalogSource(url) {
  try {
    return new URL(url).pathname.endsWith("/catalog.json");
  } catch {
    return false;
  }
}

function catalogBase(url) {
  return new URL(".", url).href;
}

function timeoutSignal(signal, timeout) {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function effortValues(entry) {
  const options = Array.isArray(entry?.reasoning_options) ? entry.reasoning_options : [];
  const option = options.find((item) => item?.type === "effort" && Array.isArray(item.values));
  if (option) return option.values;
  const effort = entry?.capabilities?.reasoning?.effort;
  return Array.isArray(effort) ? effort : undefined;
}

function normalizeEntry(entry, providerModel) {
  const normalized = { ...entry };

  if (entry.canonical_id && !entry.canonical_model_id) {
    normalized.canonical_model_id = entry.canonical_id;
  }
  if (
    typeof entry.reasoning !== "boolean"
    && typeof entry.capabilities?.reasoning?.supported === "boolean"
  ) {
    normalized.reasoning = entry.capabilities.reasoning.supported;
  }
  if (
    typeof entry.tool_call !== "boolean"
    && typeof entry.capabilities?.tools?.supported === "boolean"
  ) {
    normalized.tool_call = entry.capabilities.tools.supported;
  }
  if (
    typeof entry.temperature !== "boolean"
    && typeof entry.capabilities?.temperature === "boolean"
  ) {
    normalized.temperature = entry.capabilities.temperature;
  }
  if (!Array.isArray(normalized.reasoning_options)) {
    const effort = entry.capabilities?.reasoning?.effort;
    if (Array.isArray(effort)) {
      normalized.reasoning_options = [{ type: "effort", values: [...effort] }];
    }
  }
  if (!Array.isArray(normalized.reasoning_options) && Array.isArray(providerModel?.reasoning_options)) {
    normalized.reasoning_options = providerModel.reasoning_options;
  }

  const textCost = entry.cost?.text;
  if (isObject(textCost)) {
    const input = textCost.input?.price;
    const output = textCost.output?.price;
    const cacheRead = textCost.input?.cache?.read;
    const cacheWrite = textCost.input?.cache?.write;
    normalized.cost = {
      ...(typeof input === "number" ? { input } : {}),
      ...(typeof output === "number" ? { output } : {}),
      ...(typeof cacheRead === "number" ? { cache_read: cacheRead } : {}),
      ...(typeof cacheWrite === "number" ? { cache_write: cacheWrite } : {}),
    };
  }

  return normalized;
}

function mergeIndex(target, source, priority) {
  for (const [key, entry] of source) {
    const previous = target.get(key);
    if (
      previous
      && providerRank(previous.provider, priority) <= providerRank(entry.provider, priority)
    ) {
      continue;
    }
    target.set(key, entry);
  }
  return target;
}

export function indexModels(payload, { priority = DEFAULT_PROVIDER_PRIORITY } = {}) {
  const index = new Map();
  const ranks = new Map();
  if (!isObject(payload)) return index;

  function add(provider, id, entry, providerModel) {
    const key = clean(id).toLowerCase();
    if (!key) return;
    const rank = providerRank(provider, priority);
    const previousRank = ranks.get(key);
    if (previousRank !== undefined && previousRank <= rank) return;
    const normalized = normalizeEntry(entry, providerModel);
    if (!normalized.id) normalized.id = id;
    normalized.provider = provider;
    ranks.set(key, rank);
    index.set(key, normalized);
  }

  if (isObject(payload.models)) {
    const providers = isObject(payload.providers) ? payload.providers : {};
    for (const [key, entry] of Object.entries(payload.models)) {
      if (!isObject(entry)) continue;
      const slash = key.indexOf("/");
      const provider = slash > 0 ? key.slice(0, slash) : "";
      const id = slash > 0 ? key.slice(slash + 1) : key;
      if (!id) continue;
      const providerModels = providers[provider]?.models;
      const providerModel = providerModels?.[id]
        ?? (entry.id ? providerModels?.[entry.id] : undefined);
      add(provider, id, entry, providerModel);
    }
    return index;
  }

  if (isObject(payload.providers)) {
    for (const [provider, providerEntry] of Object.entries(payload.providers)) {
      if (!isObject(providerEntry?.models)) continue;
      for (const [id, entry] of Object.entries(providerEntry.models)) {
        if (!isObject(entry)) continue;
        add(provider, id, entry);
      }
    }
    return index;
  }

  const providerEntries = Object.entries(payload);
  const providerMap = providerEntries.some(([, entry]) => isObject(entry?.models));
  if (providerMap) {
    for (const [provider, providerEntry] of providerEntries) {
      if (!isObject(providerEntry?.models)) continue;
      for (const [id, entry] of Object.entries(providerEntry.models)) {
        if (!isObject(entry)) continue;
        add(provider, id, entry);
      }
    }
    return index;
  }

  for (const [key, entry] of providerEntries) {
    if (!isObject(entry)) continue;
    const slash = key.indexOf("/");
    if (slash < 1) continue;
    add(key.slice(0, slash), key.slice(slash + 1), entry);
  }
  return index;
}

export function variantsFromReasoning(entry) {
  const values = effortValues(entry);
  if (!Array.isArray(values)) return undefined;
  const variants = {};
  for (const value of values) {
    const level = clean(value);
    if (level && level !== "default") variants[level] = { reasoningEffort: level };
  }
  return Object.keys(variants).length ? variants : undefined;
}

function modalityFlags(values) {
  if (!Array.isArray(values)) return undefined;
  return Object.fromEntries(MODALITY_NAMES.map((kind) => [
    kind,
    values.some((value) => (
      typeof value === "string" && (value === kind || value.startsWith(`${kind}/`))
    )),
  ]));
}

export function capabilityFlags(entry) {
  const modalities = isObject(entry?.modalities) ? entry.modalities : {};
  const input = modalityFlags(modalities.input);
  const output = modalityFlags(modalities.output);
  const reasoning = typeof entry?.reasoning === "boolean"
    ? entry.reasoning
    : typeof entry?.capabilities?.reasoning?.supported === "boolean"
      ? entry.capabilities.reasoning.supported
      : undefined;
  const toolcall = typeof entry?.tool_call === "boolean"
    ? entry.tool_call
    : typeof entry?.capabilities?.tools?.supported === "boolean"
      ? entry.capabilities.tools.supported
      : undefined;
  const temperature = typeof entry?.temperature === "boolean"
    ? entry.temperature
    : typeof entry?.capabilities?.temperature === "boolean"
      ? entry.capabilities.temperature
      : undefined;
  const attachment = typeof entry?.attachment === "boolean"
    ? entry.attachment
    : input
      ? Object.entries(input).some(([kind, enabled]) => kind !== "text" && enabled)
      : undefined;
  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(toolcall !== undefined ? { toolcall } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

async function fetchJSON(url, { fetchImpl, timeout }) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

function readDiskCache(cacheFile, source) {
  try {
    const raw = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (raw?.source !== source || !Array.isArray(raw.entries) || raw.entries.length === 0) {
      return null;
    }
    const index = new Map(raw.entries);
    return index.size ? { index, fetchedAt: Number(raw.fetchedAt) || 0 } : null;
  } catch {
    return null;
  }
}

function writeDiskCache(cacheFile, source, record) {
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const temporary = `${cacheFile}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({
      version: 1,
      source,
      fetchedAt: record.fetchedAt,
      entries: [...record.index.entries()],
    }));
    renameSync(temporary, cacheFile);
  } catch {}
}

function waitFor(task, signal) {
  if (!signal) return task;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    signal.addEventListener("abort", aborted, { once: true });
    task.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

export function createCatalogLoader({
  source = CATALOG_SOURCES.v1,
  ttl = DEFAULT_TTL_MS,
  failTtl = DEFAULT_FAIL_TTL_MS,
  timeout = DEFAULT_TIMEOUT_MS,
  cacheFile = "",
  fetch: fetchOption,
  client,
} = {}) {
  const sources = (Array.isArray(source) ? source : [source]).map(clean).filter(Boolean);
  const sourceKey = JSON.stringify(sources);
  let record = sharedCaches.get(sourceKey);
  if (!record) {
    record = { index: new Map(), fetchedAt: 0, failedAt: 0, inflight: undefined };
    sharedCaches.set(sourceKey, record);
  }
  const fetchImpl = fetchOption ?? ((url, init) => globalThis.fetch(url, init));
  let diskChecked = false;

  function ensureDisk() {
    if (diskChecked) return;
    diskChecked = true;
    if (!cacheFile) return;
    const disk = readDiskCache(cacheFile, sourceKey);
    if (!disk || record.index.size || record.fetchedAt) return;
    record.index = disk.index;
    record.fetchedAt = disk.fetchedAt;
  }

  async function load({ signal, force = false, fetch: callFetch } = {}) {
    signal?.throwIfAborted();
    ensureDisk();
    const now = Date.now();
    if (!force && record.fetchedAt && now - record.fetchedAt < ttl) {
      return record.index;
    }
    if (!force && record.failedAt && now - record.failedAt < failTtl) {
      return record.index;
    }
    if (record.inflight) return waitFor(record.inflight, signal);

    const useFetch = callFetch ?? fetchImpl;
    record.inflight = (async () => {
      try {
        const results = await Promise.allSettled(sources.map(async (url) => {
          if (isCatalogSource(url)) {
            const catalogClient = client ?? Models.make({
              baseUrl: catalogBase(url),
              ...(useFetch ? { fetch: useFetch } : {}),
            });
            const payload = await catalogClient.catalog({ signal: timeoutSignal(signal, timeout) });
            return indexModels(payload);
          }
          const payload = await fetchJSON(url, { fetchImpl: useFetch, timeout });
          return indexModels(payload);
        }));
        const merged = new Map();
        let succeeded = 0;
        for (const result of results) {
          if (result.status !== "fulfilled" || result.value.size === 0) continue;
          mergeIndex(merged, result.value, DEFAULT_PROVIDER_PRIORITY);
          succeeded += 1;
        }
        if (!succeeded) throw new Error("models.dev catalog is empty or unavailable");
        record.index = merged;
        record.fetchedAt = Date.now();
        record.failedAt = 0;
        if (cacheFile) writeDiskCache(cacheFile, sourceKey, record);
        return record.index;
      } catch (error) {
        record.failedAt = Date.now();
        return record.index;
      } finally {
        record.inflight = undefined;
      }
    })();
    return waitFor(record.inflight, signal);
  }

  return {
    load,
    current: () => record.index,
  };
}
