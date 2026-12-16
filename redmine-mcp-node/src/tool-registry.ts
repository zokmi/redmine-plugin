import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool, type ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { isObject, neutralizeUntrustedMarkers, type JsonObject } from './formatting.js';
import { TransportError } from './transport.js';
import { AdministratorsOwnedItemError } from './storage/store.js';

export const READ_ONLY = { readOnlyHint: true } satisfies ToolAnnotations;
export const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false } satisfies ToolAnnotations;

export class ToolError extends Error {}

interface Field<T> {
  readonly schema: JsonObject;
  readonly parseJsonStrings?: boolean;
  readonly read: (value: unknown, path: string) => T;
}

function invalid(path: string, expected: string): never {
  throw new ToolError(`${path} 必須是${expected}`);
}

export function string(description = ''): Field<string> {
  return { schema: { type: 'string', ...(description && { description }) }, read(value, path) {
    return typeof value === 'string' ? value : invalid(path, '字串');
  } };
}

export function integer(description = '', bounds: { minimum?: number; maximum?: number } = {}): Field<number> {
  return {
    schema: { type: 'integer', ...bounds, ...(description && { description }) },
    read(value, path) {
      // Pydantic accepts integral JSON numbers, numeric strings and booleans.
      let candidate = value;
      if (typeof value === 'string') {
        const text = value.trim();
        if (/^[-+]?\d+(?:\.0+)?$/.test(text)) candidate = Number(text);
      }
      const number = typeof candidate === 'boolean' ? Number(candidate) : candidate;
      if (typeof number !== 'number' || !Number.isSafeInteger(number)) return invalid(path, '安全整數');
      if (bounds.minimum !== undefined && number < bounds.minimum) return invalid(path, `大於或等於 ${bounds.minimum} 的整數`);
      if (bounds.maximum !== undefined && number > bounds.maximum) return invalid(path, `小於或等於 ${bounds.maximum} 的整數`);
      return number;
    },
  };
}

export function boolean(description: string): Field<boolean> {
  return {
    schema: { type: 'boolean', description },
    read(value, path) {
      if (typeof value === 'boolean') return value;
      const enabled = typeof value === 'string' ? value.toLowerCase() : value;
      if (enabled === 1 || enabled === '1' || enabled === 'true' || enabled === 't' || enabled === 'on' || enabled === 'yes' || enabled === 'y') return true;
      if (enabled === 0 || enabled === '0' || enabled === 'false' || enabled === 'f' || enabled === 'off' || enabled === 'no' || enabled === 'n') return false;
      return invalid(path, '布林值');
    },
  };
}

export function nullable<T>(field: Field<T>, options?: { parseJsonStrings: false }): Field<T | null> {
  const { description, ...schema } = field.schema;
  return {
    ...options,
    schema: { anyOf: [schema, { type: 'null' }], default: null, description },
    read: (value, path) => value === null || value === undefined ? null : field.read(value, path),
  };
}

export function defaulted<T>(field: Field<T>, defaultValue: NoInfer<T>): Field<T> {
  return {
    schema: { ...field.schema, default: defaultValue },
    read: (value, path) => value === undefined ? defaultValue : field.read(value, path),
  };
}

export function list<T>(item: Field<T>, description = ''): Field<T[]> {
  return {
    schema: { items: item.schema, type: 'array', ...(description && { description }) },
    read(value, path) {
      if (!Array.isArray(value)) return invalid(path, '陣列');
      return value.map((entry, index) => item.read(entry, `${path}[${index}]`));
    },
  };
}

/** An explicit, nonempty selection from the columns advertised by a read tool. */
export function selectFields<T extends string>(names: readonly T[], description: string): Field<T[] | null> {
  const choices = new Set<string>(names);
  const items = list<T>({
    schema: { type: 'string', enum: names },
    read(value, path) {
      if (typeof value !== 'string' || !choices.has(value)) return invalid(path, names.join('、') + ' 其中之一');
      return value as T;
    },
  }, description);
  return nullable({
    schema: { ...items.schema, minItems: 1 },
    read(value, path) {
      const fields = items.read(value, path);
      if (!fields.length) throw new ToolError(path + ' 至少選一欄');
      if (fields.length === 1 && fields[Symbol.iterator] === Array.prototype.values) {
        // Match Set's ordinary array output, including a dense undefined for a hole.
        return [fields[0]];
      }
      return [...new Set(fields)];
    },
  });
}

export function dictionary(description: string): Field<JsonObject>;
export function dictionary<T>(description: string, item: Field<T>): Field<Record<string, T>>;
export function dictionary(description: string, item?: Field<unknown>): Field<JsonObject> {
  return {
    schema: { additionalProperties: item?.schema ?? true, type: 'object', ...(description && { description }) },
    read(value, path) {
      if (!isObject(value)) return invalid(path, '物件');
      if (!item) return value;
      const entries = Object.entries(value);
      for (const entry of entries) entry[1] = item.read(entry[1], path);
      return Object.fromEntries(entries);
    },
  };
}

export const reviewKey = nullable(string('一般操作可省略。BDD 回覆及附件必填 bdd-review.mjs upload 核發的 review_key，不得以 general 取代。'), { parseJsonStrings:false });
export const readSite = nullable(string('省略查全站。代號見 list_sites。'));
export const writeSite = nullable(string('多站必填。代號見 list_sites。'));

type Fields = Record<string, Field<unknown>>;
type Arguments<F extends Fields> = { [K in keyof F]: ReturnType<F[K]['read']> };

export interface ToolRegistry {
  register<F extends Fields>(
    definition: { name: string; description: string; annotations: ToolAnnotations; fields: F },
    handler: (args: Arguments<F>, signal: AbortSignal) => JsonObject | Promise<JsonObject>,
  ): void;
}

function preParseValue(value: unknown, field: Field<unknown>): unknown {
  // The Python MCP SDK accepts arrays and objects that desktop clients sent as JSON strings.
  if (typeof value !== 'string' || field.schema.type === 'string' || field.parseJsonStrings === false) return value;
  const trimmed = value.trim();
  if (trimmed === 'null') return null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep the original text for field validation.
    }
  }
  return value;
}

export function bindToolRegistry(mcp: McpServer, redact: (text: string) => string): ToolRegistry {
  const tools = new Map<string, {
    definition: Tool;
    run: (args: JsonObject, signal: AbortSignal) => JsonObject | Promise<JsonObject>;
  }>();
  // Use the SDK request handlers so registration can advertise the existing JSON Schema
  // exactly, including optional fields, open objects and nullable defaults.
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => definition),
  }));
  function failure(text: string): CallToolResult {
    return { isError: true, content: [{ type: 'text', text: redact(text) }] };
  }
  mcp.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }): Promise<CallToolResult> => {
    const toolName = params.name;
    const tool = tools.get(toolName);
    if (!tool) return failure(`Unknown tool: ${neutralizeUntrustedMarkers(toolName)}`);
    try {
      const result = await tool.run(params.arguments ?? {}, signal);
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const name = neutralizeUntrustedMarkers(toolName);
      if (error instanceof AdministratorsOwnedItemError) {
        return failure(`Error executing tool ${name}: ${AdministratorsOwnedItemError.diagnostic}`);
      }
      const message = error instanceof ToolError || error instanceof TransportError
        ? error.message
        : '執行 Redmine 工具時發生非預期錯誤';
      return failure(`Error executing tool ${name}: ${message}`);
    }
  });
  return {
    register({ name, description, annotations, fields }, handler) {
      if (tools.has(name)) throw new Error(`Duplicate tool: ${name}`);
      const entries = Object.entries(fields);
      const required: string[] = [];
      for (const [key, field] of entries) {
        if (!Object.hasOwn(field.schema, 'default')) required.push(key);
      }
      // A plain template supports fast per-call copies and owns even a "__proto__" field.
      const defaults: JsonObject = Object.fromEntries(entries);
      const inputs = entries.map(([key, field]) => {
        const value = field.schema.default;
        const reuse = Object.hasOwn(field.schema, 'default') && (value === null || typeof value !== 'object');
        defaults[key] = reuse ? field.read(undefined, key) : undefined;
        return { key, field, reuse };
      });
      tools.set(name, {
        definition: {
          name, description, annotations,
          inputSchema: {
            type: 'object',
            properties: Object.fromEntries(entries.map(([key, field]) => [key, field.schema])),
            ...(required.length && { required }),
          },
          outputSchema: { type: 'object', additionalProperties: true },
        },
        run(args, signal) {
          // Unknown inputs are otherwise ignored for legacy clients. Never silently
          // discard a misspelled safety control and proceed with a real write.
          if (Object.hasOwn(fields, 'dry_run')) {
            for (const key of Object.keys(args)) {
              if (!Object.hasOwn(fields, key) && /^(dryrun|expectedupdatedon|idempotencykey|reviewkey|preview)$/.test(
                key.replace(/[-_\s]/g, '').toLowerCase())) {
                throw new ToolError('寫入保護參數不正確，請依工具欄位使用 dry_run、expected_updated_on 或 idempotency_key');
              }
            }
          }
          if (Object.hasOwn(fields,'review_key') && Object.keys(args).some(k => !Object.hasOwn(fields,k) &&
            ((args.review_key != null && args.review_key !== 'general') || /^reviewkey$/i.test(k.replace(/[-_\s]/g,''))))) throw new ToolError('未知寫入參數，請檢查 review_key。');
          const parsed: JsonObject = { ...defaults };
          for (const { key, field, reuse } of inputs) {
            const supplied = Object.hasOwn(args, key);
            if (!supplied && reuse) continue;
            parsed[key] = field.read(preParseValue(supplied ? args[key] : undefined, field), key);
          }
          return handler(parsed as Arguments<typeof fields>, signal);
        },
      });
    },
  };
}
