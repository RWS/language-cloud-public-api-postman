#!/usr/bin/env node
// Generates a Postman collection from an OpenAPI spec.
//
// The requests are regenerated from the spec, while everything that is curated by hand
// in the existing collection is preserved: collection info (incl. _postman_id), auth,
// variables, events, the "Authentication (Start Here)" folder and request ids.
//
// Usage: node generate-collection.mjs --spec <path|url> --collection <path>

import fs from 'node:fs';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';

// The converter's schema faker uses Math.random for untyped values and captures it when the
// module loads, so seed it before importing. An unchanged spec then yields an identical collection.
let seed = 0x2f6b9a1d;
Math.random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const { default: Converter } = await import('openapi-to-postmanv2');

const AUTH_FOLDER = 'Authentication (Start Here)';
const TENANT_HEADER = 'x-lc-tenant';

const { values: args } = parseArgs({
  options: {
    spec: { type: 'string' },
    collection: { type: 'string' }
  }
});

if (!args.spec || !args.collection) {
  console.error('Usage: node generate-collection.mjs --spec <path|url> --collection <path>');
  process.exit(1);
}

async function readSpec(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) {
      throw new Error(`Failed to download spec ${source}: HTTP ${res.status}`);
    }
    return res.text();
  }
  return fs.readFileSync(source, 'utf8');
}

function convert(spec) {
  const options = {
    folderStrategy: 'Tags',
    parametersResolution: 'Schema',
    enableOptionalParameters: false,
    includeAuthInfoInExample: false,
    // The default nesting limit (10) is too low for the Trados schemas and yields
    // "<Error: Too many levels of nesting ...>" placeholders. stackLimit requires optimizeConversion off.
    optimizeConversion: false,
    stackLimit: 15
  };
  return new Promise((resolve, reject) => {
    Converter.convert({ type: 'json', data: spec }, options, (err, result) => {
      if (err) return reject(err);
      if (!result.result) return reject(new Error(`Conversion failed: ${result.reason}`));
      resolve(result.output[0].data);
    });
  });
}

// Uses the first enum value as a sample instead of a "<string>" placeholder and lists the allowed
// values in parameter descriptions, so requests are usable without consulting the API reference.
function enrichSpec(node) {
  if (Array.isArray(node)) {
    node.forEach(enrichSpec);
    return node;
  }
  if (node === null || typeof node !== 'object') {
    return node;
  }
  if (Array.isArray(node.enum) && node.enum.length > 0 && !('default' in node)) {
    node.default = node.enum[0];
  }
  const parameterEnum = typeof node.in === 'string' ? node.schema?.enum : undefined;
  if (Array.isArray(parameterEnum) && !node.description?.includes('(This can only be one of')) {
    node.description = `${node.description ?? ''} (This can only be one of ${parameterEnum})`.trim();
  }
  Object.values(node).forEach(enrichSpec);
  return node;
}

const walkRequests = (items, cb) =>
  items.forEach((item) => (Array.isArray(item.item) ? walkRequests(item.item, cb) : cb(item)));

const requestKey = (request) =>
  `${request.method} /${(request.url?.path ?? []).join('/')}`;

const toDescription = (description) =>
  typeof description === 'string' ? { content: description, type: 'text/plain' } : description;

// Keeps the key order of the published collection so regenerations produce minimal diffs.
function orderKeys(obj, order) {
  const ordered = {};
  for (const key of order) {
    if (key in obj) ordered[key] = obj[key];
  }
  return Object.assign(ordered, obj);
}

const PARAM_KEY_ORDER = ['disabled', 'description', 'key', 'value'];
const VARIABLE_KEY_ORDER = ['type', 'value', 'key', 'disabled', 'description'];
const REQUEST_KEY_ORDER = ['name', 'description', 'url', 'header', 'method', 'body', 'auth'];

function deterministicId(seed) {
  const hex = crypto.createHash('sha1').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function normalizeFolder(folder) {
  const description = folder.description?.content ?? folder.description ?? folder.name;
  return { name: folder.name, description, item: folder.item };
}

function normalizeParams(params, transform = (p) => p, keyOrder = PARAM_KEY_ORDER) {
  return params?.map((param) => {
    param.description = toDescription(param.description);
    return orderKeys(transform(param), keyOrder);
  });
}

function normalizeRequest(item, existingIds, collectionId) {
  const request = item.request;
  const key = requestKey(request);

  item.id = existingIds.get(key) ?? deterministicId(`${collectionId}:${key}`);
  delete item.response;

  request.auth = null;
  request.body ??= {};
  request.header = normalizeParams(request.header, (header) => {
    if (header.key?.toLowerCase() === TENANT_HEADER) header.value = '{{lc_tenant}}';
    return header;
  });
  if (request.url) {
    request.url.query = normalizeParams(request.url.query);
    request.url.variable = normalizeParams(request.url.variable, undefined, VARIABLE_KEY_ORDER);
  }
  for (const mode of ['formdata', 'urlencoded']) {
    request.body[mode] = normalizeParams(request.body[mode]);
  }
  if (typeof request.body.raw === 'string') {
    // Free-form objects are rendered as an "<object>" string; an empty object is a valid JSON sample.
    request.body.raw = request.body.raw.replaceAll('"<object>"', '{}');
  }
  item.request = orderKeys(request, REQUEST_KEY_ORDER);
}

async function main() {
  const spec = enrichSpec(JSON.parse(await readSpec(args.spec)));
  const generated = await convert(spec);

  const existing = fs.existsSync(args.collection)
    ? JSON.parse(fs.readFileSync(args.collection, 'utf8'))
    : null;

  const existingIds = new Map();
  if (existing) {
    walkRequests(existing.item.filter((i) => i.name !== AUTH_FOLDER), (item) => {
      if (item.request && item.id) existingIds.set(requestKey(item.request), item.id);
    });
  }

  const info = existing?.info ?? generated.info;
  walkRequests(generated.item, (item) => normalizeRequest(item, existingIds, info._postman_id));
  generated.item = generated.item.map((item) => (Array.isArray(item.item) ? normalizeFolder(item) : item));

  const authFolder = existing?.item.find((i) => i.name === AUTH_FOLDER);
  const collection = {
    item: authFolder ? [...generated.item, authFolder] : generated.item,
    event: existing?.event ?? [],
    variable: existing?.variable ?? [
      ...generated.variable.map(({ key, value }) => ({ key, value })),
      { key: 'lc_access_token', value: '' },
      { key: 'lc_tenant', value: '' }
    ],
    info,
    auth: existing?.auth ?? {
      type: 'bearer',
      bearer: [{ key: 'token', value: '{{lc_access_token}}', type: 'string' }]
    }
  };

  fs.writeFileSync(args.collection, `${JSON.stringify(collection, null, 2)}\n`);

  let count = 0;
  walkRequests(generated.item, () => count++);
  console.log(`Wrote ${args.collection}: ${generated.item.length} folders, ${count} requests.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
