import { array, isObject, nameText, object, paginated, pythonString, records, type JsonObject } from '../formatting.js';
import { clampLimit, fanOut, requestObject, type Site, type SiteRegistry } from '../sites.js';
import { contracts } from '../tool-contracts.js';
import type { ToolRegistry } from '../tool-registry.js';

type Catalog = {
  rows: JsonObject[];
  rawNames: (string | null)[];
  byId?: Map<string, JsonObject[]>;
  directory?: JsonObject[];
};

function catalog(items: JsonObject[], format: (item: JsonObject) => JsonObject): Catalog {
  return { rows: items.map(format), rawNames: items.map(item => typeof item.name === 'string' ? item.name : null) };
}

function matchingNames(data: Catalog, name: string | null): JsonObject[] {
  return name == null ? data.rows : data.rows.filter((_, index) => data.rawNames[index] === name);
}

function customFields(raw: JsonObject): Catalog {
  return catalog(records(raw.custom_fields), item => {
    const values = array(item.possible_values);
    const possible = values.slice(0, 50).map(value => nameText(pythonString(isObject(value) ? value.value : value)));
    return {
      id: item.id ?? null, name: nameText(item.name), customized_type: item.customized_type ?? null,
      field_format: item.field_format ?? null, possible_values: possible,
      ...(values.length > possible.length && { possible_values_total: values.length, possible_values_truncated: true }),
    };
  });
}

function customFieldRows(data: Catalog, id: number | null, name: string | null): JsonObject[] {
  if (name != null) {
    const matches = matchingNames(data, name);
    return id == null ? matches : matches.filter(field => field.id === id || field.id === String(id));
  }
  if (id == null) return data.rows;
  if (!data.byId) {
    const index = new Map<string, JsonObject[]>();
    for (const row of data.rows) {
      if (typeof row.id !== 'number' && typeof row.id !== 'string') continue;
      const key = String(row.id), group = index.get(key);
      if (group) group.push(row);
      else index.set(key, [row]);
    }
    data.byId = index;
  }
  return data.byId.get(String(id)) ?? [];
}

// In-memory MCP clients receive object references. Keep every mutable part of the
// site cache private, including nonstandard object-valued fields returned by Redmine.
function copyCatalogRow(row: JsonObject): JsonObject {
  const copy = { ...row };
  for (const key in copy) {
    const value = copy[key];
    if (Object.hasOwn(copy, key) && value !== null && typeof value === 'object') {
      // customFields normalizes option values to strings before caching them.
      copy[key] = key === 'possible_values' && Array.isArray(value) ? value.slice() : structuredClone(value);
    }
  }
  return copy;
}

function fieldDefinition({ id, name, customized_type, field_format, possible_values, possible_values_total }: JsonObject): JsonObject {
  return { id, name, customized_type, field_format, possible_values_total: possible_values_total ?? array(possible_values).length };
}

type MetadataRead = {
  value: Promise<Catalog>;
  controller: AbortController;
  readers: number;
  ready: boolean;
};

// The worker shares Site instances across MCP sessions. Their identity also isolates credentials.
const caches = new WeakMap<Site, Map<string, MetadataRead>>();

export function registerMetadata(tools: ToolRegistry, sites: SiteRegistry, timeoutMs?: number): void {
  async function cached(
    site: Site, path: string, signal: AbortSignal, format: (raw: JsonObject) => Catalog,
  ): Promise<Catalog> {
    let cache = caches.get(site);
    if (!cache) {
      cache = new Map();
      caches.set(site, cache);
    }
    signal.throwIfAborted();
    let entry = cache.get(path);
    if (!entry) {
      const controller = new AbortController();
      const read: MetadataRead = {
        controller, readers: 0, ready: false,
        value: requestObject(site, 'GET', path, { signal: controller.signal }).then((raw) => {
          controller.signal.throwIfAborted();
          const result = format(raw);
          read.ready = true;
          return result;
        }),
      };
      cache.set(path, read);
      entry = read;
    }
    if (entry.ready) return entry.value;

    const read = entry;
    read.readers++;
    const leave = () => {
      if (--read.readers === 0 && !read.ready && cache.get(path) === read) {
        cache.delete(path);
        read.controller.abort();
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      return await read.value;
    } finally {
      signal.removeEventListener('abort', leave);
      if (!signal.aborted) leave();
    }
  }
  async function across(
    name: string | null, signal: AbortSignal, fetch: (site: Site, signal: AbortSignal) => Promise<JsonObject>,
  ): Promise<JsonObject> {
    const { payload } = await fanOut(sites.resolve(name), fetch, { signal, timeoutMs });
    return { sites: payload };
  }

  tools.register(contracts.list_projects, ({ site, offset, limit, name }, signal) =>
    across(site, signal, async (target, signal) => {
      const raw = await requestObject(target, 'GET', '/projects.json', { signal, query: { offset, limit: clampLimit(limit) } });
      const projects = records(raw.projects);
      const matches = name == null ? projects : projects.filter(project => project.name === name);
      const rows = matches.map(({ id, name, identifier }) => ({
        id: id ?? null, name: nameText(name), identifier: identifier ?? null,
      }));
      return paginated(raw, 'projects', rows);
    }),
  );

  const named = [
    { contract: contracts.list_trackers, path: '/trackers.json', key: 'trackers', outputKey: 'trackers' },
    { contract: contracts.list_issue_statuses, path: '/issue_statuses.json', key: 'issue_statuses', outputKey: 'issue_statuses' },
    { contract: contracts.list_priorities, path: '/enumerations/issue_priorities.json', key: 'issue_priorities', outputKey: 'priorities' },
  ];
  for (const { contract, path, key, outputKey } of named) {
    tools.register(contract, ({ site, name }, signal) =>
      across(site, signal, async (target, signal) => {
        const data = await cached(target, path, signal, raw => catalog(records(raw[key]),
          item => ({ id: item.id ?? null, name: nameText(item.name) })));
        return { [outputKey]: matchingNames(data, name).map(copyCatalogRow) };
      }),
    );
  }
  tools.register(contracts.list_custom_fields, ({ site, name, field_id, include_values }, signal) =>
    across(site, signal, async (target, signal) => {
      const data = await cached(target, '/custom_fields.json', signal, customFields);
      const fields = customFieldRows(data, field_id, name);
      if (include_values !== false) return { custom_fields: fields.map(copyCatalogRow) };
      if (fields === data.rows) {
        data.directory ??= fields.map(fieldDefinition);
        return { custom_fields: data.directory.map(copyCatalogRow) };
      }
      return { custom_fields: fields.map(row => copyCatalogRow(fieldDefinition(row))) };
    }),
  );
  tools.register(contracts.get_current_user, ({ site }, signal) =>
    across(site, signal, async (target, signal) => {
      const { user } = await requestObject(target, 'GET', '/users/current.json', { signal });
      const raw = object(user);
      const first = Object.hasOwn(raw, 'firstname') ? pythonString(raw.firstname) : '';
      const last = Object.hasOwn(raw, 'lastname') ? pythonString(raw.lastname) : '';
      return { id: raw.id ?? null, login: nameText(raw.login), name: nameText((first + last).trim()), mail: nameText(raw.mail) };
    }),
  );
  tools.register(contracts.list_sites, () => ({
    configured_sites: Array.from(sites.resolve().values(), ({ settings: { name, url, description } }) => ({
      name, url, description,
    })),
  }));
}
