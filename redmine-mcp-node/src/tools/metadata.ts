import { array, isObject, nameText, object, paginated, pythonString, type JsonObject } from '../formatting.js';
import { clampLimit, fanOut, requestObject, type Site, type SiteRegistry } from '../sites.js';
import { contracts } from '../tool-contracts.js';
import { ToolError, type ToolRegistry } from '../tool-registry.js';

type CatalogRow = {
  rawName: string | null;
  definition: JsonObject;
  options?: unknown[];
  withOptions?: JsonObject;
};
type CatalogIndex = Map<string, CatalogRow | CatalogRow[]>;
type Catalog = {
  rows: CatalogRow[];
  byName?: CatalogIndex;
  byId?: CatalogIndex;
};

function catalog(raw: unknown, format: (item: JsonObject) => Pick<CatalogRow, 'definition' | 'options'>): Catalog {
  const rows: CatalogRow[] = [];
  for (const item of array(raw)) {
    if (isObject(item)) rows.push({ rawName: typeof item.name === 'string' ? item.name : null, ...format(item) });
  }
  return { rows };
}

function indexRows(rows: CatalogRow[], keyOf: (row: CatalogRow) => string | null): CatalogIndex {
  const index: CatalogIndex = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const group = index.get(key);
    if (!group) index.set(key, row);
    else if (Array.isArray(group)) group.push(row);
    else index.set(key, [group, row]);
  }
  return index;
}

function lookup(index: CatalogIndex, key: string): CatalogRow[] {
  const group = index.get(key);
  return group === undefined ? [] : Array.isArray(group) ? group : [group];
}

function matchingNames(data: Catalog, name: string | null): CatalogRow[] {
  if (name == null) return data.rows;
  data.byName ??= indexRows(data.rows, row => row.rawName);
  return lookup(data.byName, name);
}

function customFields(raw: JsonObject): Catalog {
  return catalog(raw.custom_fields, item => {
    const all = array(item.possible_values);
    // Keep only the bounded payload, dropping arbitrary extra properties on each Redmine option.
    const options = all.slice(0, 50);
    for (let i = 0; i < options.length; i++) {
      const value = options[i];
      if (isObject(value)) options[i] = value.value;
    }
    return { options, definition: {
      id: item.id ?? null, name: nameText(item.name), customized_type: item.customized_type ?? null,
      field_format: item.field_format ?? null, possible_values_total: all.length,
    } };
  });
}

function fullField(row: CatalogRow): JsonObject {
  if (!row.withOptions) {
    const { possible_values_total: total, ...definition } = row.definition;
    const possible = row.options!.map(value => nameText(pythonString(value)));
    row.withOptions = { ...definition, possible_values: possible,
      ...(Number(total) > possible.length && { possible_values_total: total, possible_values_truncated: true }) };
    delete row.options;
  }
  return row.withOptions;
}

function customFieldRows(data: Catalog, id: number | null, name: string | null): CatalogRow[] {
  if (id == null) return matchingNames(data, name);
  if (name != null && !data.byId) {
    return matchingNames(data, name).filter(({ definition }) => definition.id === id || definition.id === String(id));
  }
  data.byId ??= indexRows(data.rows, ({ definition: { id } }) =>
    typeof id === 'string' || typeof id === 'number' ? String(id) : null);
  const matches = lookup(data.byId, String(id));
  return name == null ? matches : matches.filter(row => row.rawName === name);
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

function copyId(id: unknown): unknown {
  return id !== null && typeof id === 'object' ? structuredClone(id) : id;
}

function catalogIdentity({definition}: CatalogRow): JsonObject {
  return {id: copyId(definition.id), name: definition.name};
}

function projectField(row: CatalogRow, fields: readonly string[]): JsonObject {
  const definition = row.definition;
  const selected: JsonObject = {id: copyId(definition.id)};
  for (const key of fields) {
    if (key === 'id') continue;
    if (key === 'possible_values') {
      const full = fullField(row);
      selected.possible_values = (full.possible_values as string[]).slice();
      if (full.possible_values_truncated) {
        selected.possible_values_total = definition.possible_values_total;
        selected.possible_values_truncated = true;
      }
    } else {
      const value = definition[key];
      selected[key] = value !== null && typeof value === 'object' ? structuredClone(value) : value;
    }
  }
  return selected;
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
    columns?: string[],
  ): Promise<JsonObject> {
    const { payload } = await fanOut(sites.resolve(name), fetch, { signal, timeoutMs });
    return { sites: payload, ...(columns && { columns }) };
  }

  tools.register(contracts.list_projects, ({ site, offset, limit, name, output }, signal) =>
    across(site, signal, async (target, signal) => {
      const raw = await requestObject(target, 'GET', '/projects.json', { signal, query: { offset, limit: clampLimit(limit) } });
      const rows: (JsonObject | unknown[])[] = [];
      for (const project of array(raw.projects)) {
        if (isObject(project) && (name == null || project.name === name)) {
          const id = project.id ?? null, label = nameText(project.name), identifier = project.identifier ?? null;
          rows.push(output === 'table' ? [id, label, identifier] : { id, name: label, identifier });
        }
      }
      return paginated(raw, 'projects', rows);
    }, output === 'table' ? ['id', 'name', 'identifier'] : undefined),
  );

  const named = [
    { contract: contracts.list_trackers, path: '/trackers.json', key: 'trackers', outputKey: 'trackers' },
    { contract: contracts.list_issue_statuses, path: '/issue_statuses.json', key: 'issue_statuses', outputKey: 'issue_statuses' },
    { contract: contracts.list_priorities, path: '/enumerations/issue_priorities.json', key: 'issue_priorities', outputKey: 'priorities' },
  ];
  for (const { contract, path, key, outputKey } of named) {
    tools.register(contract, ({ site, name, output }, signal) =>
      across(site, signal, async (target, signal) => {
        const data = await cached(target, path, signal, raw => catalog(raw[key],
          item => ({ definition: { id: item.id ?? null, name: nameText(item.name) } })));
        const matches = matchingNames(data, name);
        return { [outputKey]: output === 'table'
          ? matches.map(({ definition }) => [copyId(definition.id), definition.name]) : matches.map(catalogIdentity) };
      }, output === 'table' ? ['id', 'name'] : undefined),
    );
  }
  tools.register(contracts.list_custom_fields, ({ site, name, field_id, include_values, fields, limit, offset = 0 }, signal) => {
    if (include_values === false && fields?.includes('possible_values')) {
      throw new ToolError('possible_values 需要 include_values=true');
    }
    return across(site, signal, async (target, signal) => {
      const data = await cached(target, '/custom_fields.json', signal, customFields);
      const matches = customFieldRows(data, field_id, name);
      const start = Math.min(offset, matches.length);
      const end = Math.min(limit == null ? matches.length : start + limit, matches.length);
      const rows: JsonObject[] = [];
      const namesOnly = fields && fields.includes('name') && fields.every(key => key === 'name' || key === 'id');
      const format = namesOnly ? catalogIdentity : fields ? (row: CatalogRow) => projectField(row, fields) :
        (row: CatalogRow) => copyCatalogRow(include_values === false ? row.definition : fullField(row));
      for (let i = start; i < end; i++) rows.push(format(matches[i]));
      return {
        ...((limit != null || offset > 0) && {total_count: matches.length}),
        ...(end < matches.length && {next_offset: end}),
        custom_fields: rows,
      };
    });
  });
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
