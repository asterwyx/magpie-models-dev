import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CATALOG_SOURCES,
  capabilityFlags,
  clearCatalogCache,
  createCatalogLoader,
  indexModels,
  variantsFromReasoning,
} from "../index.js";

const GPT_EFFORT = ["low", "medium", "high", "xhigh", "max"];

const V1_CATALOG = {
  models: {
    "openai/gpt-6.2-sol": {
      id: "openai/gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      family: "gpt-sol",
      reasoning: true,
      tool_call: true,
      attachment: true,
      temperature: false,
      modalities: { input: ["text", "image", "pdf"], output: ["text"] },
      limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      canonical_model_id: "openai/gpt-6.2-sol",
    },
    "relay/gpt-6.2-sol": {
      id: "relay/gpt-6.2-sol",
      name: "Relay GPT-6.2 Sol",
      reasoning: true,
      tool_call: true,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 8_192, output: 4_096 },
    },
    "deepseek/deepseek-v4-flash": {
      id: "deepseek/deepseek-v4-flash",
      name: "DeepSeek V4 Flash",
      reasoning: true,
      tool_call: true,
      temperature: true,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 1_000_000, output: 384_000 },
    },
  },
  providers: {
    openai: {
      id: "openai",
      npm: "@ai-sdk/openai",
      models: {
        "gpt-6.2-sol": { reasoning_options: [{ type: "effort", values: GPT_EFFORT }] },
      },
    },
    relay: {
      id: "relay",
      models: {
        "gpt-6.2-sol": { reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
      },
    },
    deepseek: {
      id: "deepseek",
      models: {
        "deepseek-v4-flash": {
          reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
        },
      },
    },
  },
};

const V2_CATALOG = {
  opencode: {
    id: "opencode",
    models: {
      "deepseek-v4.1-flash-free": {
        id: "deepseek-v4.1-flash-free",
        canonical_id: "deepseek/deepseek-v4.1-flash-free",
        name: "DeepSeek V4.1 Flash Free",
        modalities: { input: ["text", "image/png"], output: ["text"] },
        capabilities: {
          tools: { supported: true },
          reasoning: { supported: true, toggle: true, effort: ["low", "high", "max"] },
          temperature: true,
        },
        limit: { context: 200_000, output: 32_000 },
        cost: {
          text: {
            input: { price: 0.1, cache: { read: 0.01, write: 0.02 } },
            output: { price: 0.2 },
          },
        },
      },
    },
  },
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test.beforeEach(() => clearCatalogCache());

test("v1 catalog parsing merges provider reasoning options and picks vendor priority", () => {
  const index = indexModels(V1_CATALOG);
  const gpt = index.get("gpt-6.2-sol");
  assert.equal(gpt.name, "GPT-6.2 Sol");
  assert.equal(gpt.provider, "openai");
  assert.equal(gpt.limit.context, 1_050_000);
  assert.deepEqual(gpt.reasoning_options, [{ type: "effort", values: GPT_EFFORT }]);
  assert.deepEqual(variantsFromReasoning(gpt), {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    xhigh: { reasoningEffort: "xhigh" },
    max: { reasoningEffort: "max" },
  });

  const deepseek = index.get("deepseek-v4-flash");
  assert.equal(deepseek.provider, "deepseek");
  assert.deepEqual(Object.keys(variantsFromReasoning(deepseek)), ["low", "high", "max"]);
});

test("v1 parsing accepts a bare provider/model map and a configurable priority", () => {
  const index = indexModels({
    "reseller/glm-5.2": { name: "Reseller GLM" },
    "zhipuai/glm-5.2": { name: "GLM-5.2" },
  }, { priority: ["reseller", "zhipuai"] });
  assert.equal(index.get("glm-5.2").name, "Reseller GLM");
  assert.equal(index.get("glm-5.2").provider, "reseller");
});

test("v1 parsing keeps provider-only payloads usable", () => {
  const index = indexModels({ providers: V1_CATALOG.providers });
  assert.deepEqual(Object.keys(variantsFromReasoning(index.get("gpt-6.2-sol"))), [
    "low", "medium", "high", "xhigh", "max",
  ]);
  assert.equal(index.get("gpt-6.2-sol").limit, undefined);
});

test("v2 catalog parsing maps capabilities, canonical id, and cost to v1 fields", () => {
  const entry = indexModels(V2_CATALOG).get("deepseek-v4.1-flash-free");
  assert.equal(entry.provider, "opencode");
  assert.equal(entry.name, "DeepSeek V4.1 Flash Free");
  assert.equal(entry.reasoning, true);
  assert.equal(entry.tool_call, true);
  assert.equal(entry.temperature, true);
  assert.equal(entry.canonical_model_id, "deepseek/deepseek-v4.1-flash-free");
  assert.deepEqual(entry.reasoning_options, [{ type: "effort", values: ["low", "high", "max"] }]);
  assert.deepEqual(entry.cost, { input: 0.1, output: 0.2, cache_read: 0.01, cache_write: 0.02 });
  assert.deepEqual(variantsFromReasoning(entry), {
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  });
});

test("variantsFromReasoning accepts raw v2 entries and drops default markers", () => {
  assert.deepEqual(
    variantsFromReasoning({ capabilities: { reasoning: { effort: ["default", "low", " "] } } }),
    { low: { reasoningEffort: "low" } },
  );
  assert.equal(variantsFromReasoning({ reasoning: true }), undefined);
  assert.equal(variantsFromReasoning({}), undefined);
});

test("v1 catalog sources read through the official models.dev client", async () => {
  let calls = 0;
  const loader = createCatalogLoader({
    source: "https://example.test/catalog.json",
    client: {
      catalog: async () => {
        calls += 1;
        return V1_CATALOG;
      },
    },
  });
  const index = await loader.load();
  assert.equal(calls, 1);
  assert.equal(index.get("gpt-6.2-sol").name, "GPT-6.2 Sol");
  assert.deepEqual(Object.keys(variantsFromReasoning(index.get("gpt-6.2-sol"))), [
    "low", "medium", "high", "xhigh", "max",
  ]);
});

test("capabilityFlags maps modalities and derives attachment", () => {
  const entry = indexModels(V2_CATALOG).get("deepseek-v4.1-flash-free");
  assert.deepEqual(capabilityFlags(entry), {
    input: { text: true, image: true, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    reasoning: true,
    toolcall: true,
    attachment: true,
    temperature: true,
  });

  assert.deepEqual(capabilityFlags({ attachment: false, modalities: { input: ["text", "image"] } }).attachment, false);
  const unknown = capabilityFlags({ name: "Unknown" });
  assert.equal(unknown.input, undefined);
  assert.equal(unknown.reasoning, undefined);
});

test("two loaders for the same source share one request inside the success TTL", async () => {
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return jsonResponse(V1_CATALOG);
  };
  const first = createCatalogLoader({ source: "https://example.test/catalog.json", fetch: fetchImpl });
  const second = createCatalogLoader({ source: "https://example.test/catalog.json", fetch: fetchImpl });
  assert.equal(first.current().size, 0);
  const index = await first.load();
  assert.equal(index.get("gpt-6.2-sol").name, "GPT-6.2 Sol");
  assert.equal((await second.load()).get("gpt-6.2-sol").name, "GPT-6.2 Sol");
  assert.equal(second.current(), index);
  assert.equal(requests, 1);
});

test("success TTL expires and triggers one refresh", async () => {
  let requests = 0;
  const loader = createCatalogLoader({
    source: "https://example.test/ttl.json",
    ttl: 5,
    fetch: async () => {
      requests += 1;
      return jsonResponse(V1_CATALOG);
    },
  });
  await loader.load();
  await loader.load();
  assert.equal(requests, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await loader.load();
  assert.equal(requests, 2);
});

test("failure TTL suppresses retries and keeps the last good index", async () => {
  let requests = 0;
  let fail = false;
  const loader = createCatalogLoader({
    source: "https://example.test/failure.json",
    failTtl: 50,
    ttl: 5,
    fetch: async () => {
      requests += 1;
      if (fail) throw new Error("offline");
      return jsonResponse(V1_CATALOG);
    },
  });
  const original = await loader.load();
  assert.equal(original.size, 2);
  fail = true;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterExpiry = await loader.load();
  assert.equal(afterExpiry, original);
  assert.equal(requests, 2);
  await loader.load();
  assert.equal(requests, 2);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await loader.load();
  assert.equal(requests, 3);
});

test("a failed source does not discard metadata from a working mirror", async () => {
  let requests = 0;
  const loader = createCatalogLoader({
    source: ["https://example.test/broken.json", "https://example.test/working.json"],
    fetch: async (url) => {
      requests += 1;
      if (url.endsWith("broken.json")) throw new Error("offline");
      return jsonResponse(V1_CATALOG);
    },
  });
  const index = await loader.load();
  assert.equal(index.get("gpt-6.2-sol").name, "GPT-6.2 Sol");
  assert.equal(requests, 2);
});

test("all failed sources return the previous index and start the failure TTL", async () => {
  let fail = false;
  const loader = createCatalogLoader({
    source: "https://example.test/fallback.json",
    failTtl: 60_000,
    fetch: async () => {
      if (fail) throw new Error("offline");
      return jsonResponse(V1_CATALOG);
    },
  });
  const original = await loader.load();
  fail = true;
  assert.equal(await loader.load({ force: true }), original);
  assert.equal(await loader.load(), original);
});

test("disk cache persists the normalized index without a second request", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "magpie-models-dev-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const cacheFile = join(folder, "catalog.json");
  const source = "https://example.test/disk.json";
  const first = createCatalogLoader({
    source,
    cacheFile,
    fetch: async () => jsonResponse(V1_CATALOG),
  });
  await first.load();
  const saved = JSON.parse(await readFile(cacheFile, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.source, JSON.stringify([source]));
  assert.equal(saved.entries.length, 2);

  clearCatalogCache();
  let requests = 0;
  const second = createCatalogLoader({
    source,
    cacheFile,
    fetch: async () => {
      requests += 1;
      throw new Error("network must not be used");
    },
  });
  const index = await second.load();
  assert.equal(index.get("gpt-6.2-sol").name, "GPT-6.2 Sol");
  assert.equal(requests, 0);
});

test("cancelling one loader leaves the shared download running", async () => {
  let resolveFetch;
  const response = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  const loader = createCatalogLoader({
    source: "https://example.test/abort.json",
    fetch: async () => response,
  });
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const cancelled = loader.load({ signal: controller.signal });
  const failure = assert.rejects(cancelled, (error) => error === reason);
  const waiting = loader.load();
  controller.abort(reason);
  await failure;
  resolveFetch(jsonResponse(V2_CATALOG));
  const index = await waiting;
  assert.equal(index.get("deepseek-v4.1-flash-free").name, "DeepSeek V4.1 Flash Free");
});

test("documented sources point at the v1 catalog and the v2 experimental API", () => {
  assert.equal(CATALOG_SOURCES.v1, "https://models.opencode.ai/catalog.json");
  assert.equal(CATALOG_SOURCES.v2, "https://models.opencode.ai/experimental/v2.0/api.json");
});
