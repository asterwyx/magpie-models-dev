# magpie-models-dev

Shared model catalog loader for Magpie plugins. It downloads the public
[models.dev](https://models.dev) catalog mirrored at `models.opencode.ai`,
reads the v1 catalog through the official
[`@opencode-ai/models`](https://www.npmjs.com/package/@opencode-ai/models)
client, normalizes v1 and v2 entries, and indexes models by bare model ID with
a vendor-first provider priority.

The package has one runtime dependency, `@opencode-ai/models`, and targets
Node.js 20+ with ESM.

## Dependency

The package is not published to npm. Install the tagged GitHub release:

```sh
npm install "git+https://github.com/asterwyx/magpie-models-dev.git#v1.1.0"
```

Newer npm releases block git dependencies unless `--allow-git=all` is passed;
Bun installs the same spec without an extra flag.

Use the same version range in every Magpie plugin so one Bun host installs a
single copy and all plugins share the module-level catalog cache.

## API

```js
import {
  createCatalogLoader,
  indexModels,
  variantsFromReasoning,
  capabilityFlags,
} from "magpie-models-dev";

const loader = createCatalogLoader({
  // Optional: defaults to CATALOG_SOURCES.v1.
  source: "https://models.opencode.ai/catalog.json",
  ttl: 6 * 60 * 60 * 1000,
  failTtl: 10 * 60 * 1000,
  timeout: 15_000,
  cacheFile: "/path/to/plugin-work/models-dev.json",
});

const index = await loader.load({ signal });
const entry = index.get("gpt-6.2-sol");
```

### `createCatalogLoader(options)`

- `source`: a URL or an array of mirror URLs. The default is the v1
  `catalog.json`. Entries are normalized whether the payload is the v1 catalog
  (`models` plus `providers`), a v1 provider map, or the v2
  `experimental/v2.0/api.json` provider map.
- `ttl`: success cache lifetime. Default 6 hours.
- `failTtl`: failure retry delay. Default 10 minutes.
- `timeout`: per-request timeout. Default 15 seconds.
- `cacheFile`: optional disk cache path. The file stores the normalized index
  with its fetch time and is written atomically.
- `fetch`: optional fetch implementation, primarily for tests.
- `client`: optional client from `@opencode-ai/models`. When set, a
  `catalog.json` source is read through it instead of creating a client for
  that source.

`load({ signal, force })` returns a `Map` from lowercase bare model ID to a
normalized entry. A failed refresh keeps the last successful index. When some
mirror sources fail, the successful ones are still used. `current()` returns
the index held by the loader synchronously.

### Cache boundaries

The loader keeps a module-level cache keyed by source list, so every plugin in
one Bun host process that loads the same source shares one download and one
6-hour window. `cacheFile` is per plugin and only adds persistence across host
restarts; it never creates a second in-memory copy.

`clearCatalogCache()` drops the module-level cache. It exists for tests that
need isolated fetch counts.

### `indexModels(payload, { priority })`

Normalizes a v1 or v2 catalog payload and indexes entries by lowercase bare
model ID. When the same ID appears under several providers, the provider listed
earlier in `priority` wins. The default priority is:

`deepseek`, `zhipuai`, `moonshotai`, `minimax`, `alibaba`, `openai`,
`anthropic`, `google`, `xai`, `mistral`.

Each normalized entry uses v1 field names (`reasoning`, `tool_call`,
`temperature`, `modalities`, `limit`, `cost`, `reasoning_options`,
`canonical_model_id`) and adds `provider` with the selected provider ID.

### `variantsFromReasoning(entry)`

Turns a v1 `reasoning_options` effort list or a v2
`capabilities.reasoning.effort` list into Magpie variants:

```js
{ low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } }
```

The `default` marker and blank values are omitted. Models without an effort
list return `undefined`.

### `capabilityFlags(entry)`

Maps catalog fields to Magpie capability flags:

```js
{
  input: { text: true, image: true, audio: false, video: false, pdf: false },
  output: { text: true, image: false, audio: false, video: false, pdf: false },
  reasoning: true,
  toolcall: true,
  attachment: true,
  temperature: false,
}
```

`input` and `output` are present only when the entry publishes modalities.
`attachment` uses the explicit catalog flag when present, otherwise it is
derived from non-text input modalities.

## Development

```sh
npm install
npm test
npm pack --dry-run
```
