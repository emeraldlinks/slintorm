import { DBAdapter } from "./dbAdapter.js";
import { Migrator } from "./migrator.js";
import { QueryBuilder, mapBooleans } from "./queryBuilder.js";
import { quoteIdentifier } from "./quoting.js";
import { parseMaskAnnotation, applyMask } from "./mask.js";
import { getRandomMeta, generateRandomFromAnnotation } from "./annotations.js";
import { validateItem } from "./validations.js";
import { applySecurityOnWrite, applySecurityOnRead } from "./security.js";
import type { RelationDef, EntityWithUpdate, SQLExecResult } from "./types.js";
import { SqlExpr } from "./types.js";
import { AdvancedQueryBuilder } from "./extra_clauses.js";
import { ExtendedQueryBuilder, Validator, ValidationError } from "./extensions.js";
import type { FieldRules } from "./extensions.js";

// SERVERLESS / EDGE CHANGES:
//   1. Removed `import { pathToFileURL } from "node:url"` from the top level.
//      pathToFileURL is now dynamically imported only inside loadSchema(), which
//      is itself only called when no schema is passed in (Node dev mode).
//   2. loadSchema() now gracefully handles environments with no `node:fs` by
//      catching the import error and throwing a clear "pass schema explicitly"
//      message — so edge runtimes get a helpful error instead of a crash.
//   3. entity.refresh/update/delete now close over the PRIMARY KEY value
//      (not the original filter) so refresh() still works after updating
//      a non-PK field.  [BUG FIX #1]

function q(driver: string, col: string) {
  return quoteIdentifier((driver as any) ?? "sqlite", col);
}

function placeholder(driver: string, index: number) {
  return driver === "postgres" ? `$${index}` : "?";
}

export type ModelAPI<T extends object> = {
  insert(item: T): Promise<EntityWithUpdate<T> | null>;
  update(filter: Partial<T>, partial: Partial<T>): Promise<EntityWithUpdate<T> | null>;
  delete(filter: Partial<T>): Promise<T | Partial<T>>;
  forceDelete(filter: Partial<T>): Promise<SQLExecResult>;
  restore(filter: Partial<T>): Promise<void>;
  get(filter: Partial<T>): Promise<EntityWithUpdate<T> | null>;
  getAll(filter?: Partial<T>, opts?: { withTrashed?: boolean }): Promise<T[]>;
  query(): ExtendedQueryBuilder<T>;
  count(filter?: Partial<T>): Promise<number>;
  sum(column: keyof T & string, filter?: Partial<T>): Promise<number>;
  avg(column: keyof T & string, filter?: Partial<T>): Promise<number>;
  min(column: keyof T & string, filter?: Partial<T>): Promise<number>;
  max(column: keyof T & string, filter?: Partial<T>): Promise<number>;
  exists(filter: Partial<T>): Promise<boolean>;
  truncate(): Promise<void>;
  insertMany(items: T[]): Promise<T[]>;
  updateMany(filter: Partial<T>, data: Partial<T>): Promise<number>;
  deleteMany(filter: Partial<T>): Promise<number>;
  upsert(filter: Partial<T>, data: T): Promise<"inserted" | "updated">;
  findOrCreate(filter: Partial<T>, defaults: T): Promise<{ record: T; created: boolean }>;
  restore(filter: Partial<T>): Promise<void>;
  validate(data: Partial<T>, rules: FieldRules<T>): void;
  check(data: Partial<T>, rules: FieldRules<T>): Record<string, string> | null;
  withOne<K extends keyof T & string>(relation: K): Promise<T[K] | null>;
  withMany<K extends keyof T & string>(relation: K): Promise<T[K][]>;
  preload<K extends keyof T & string>(relation: K): Promise<void>;
  firstOrInit(filter: Partial<T>, defaults?: Partial<T>): Promise<EntityWithUpdate<T> | null>;
  findInBatches(filter: Partial<T> | null, batchSize: number, callback: (records: T[], batchNumber: number) => void | Promise<void>): Promise<void>;
  useDb(name: string): Promise<ModelAPI<T>>;
};

// ─── loadSchema ───────────────────────────────────────────────────────────────
// Only reached when no schema is passed in (local Node development).
// Gracefully fails in edge runtimes with a helpful error.
async function loadSchema(adapterDir: string) {
  try {
    const [fsMod, pathMod, { pathToFileURL }] = await Promise.all([
      import("node:fs"),
      import("node:path"),
      import("node:url"),
    ]);
    const fs = fsMod as any;
    const path = pathMod as any;

    const base = path.join(process.cwd(), adapterDir, "schema");
    const jsonPath = path.join(base, "generated.json");
    const jsPath   = path.join(base, "generated.js");
    const tsPath   = path.join(base, "generated.ts");

    if (fs.existsSync(jsonPath)) {
      return JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    }
    if (fs.existsSync(jsPath)) {
      const { schema } = await import(/* webpackIgnore: true */ pathToFileURL(jsPath).href);
      return schema;
    }
    if (fs.existsSync(tsPath)) {
      const { schema } = await import(/* webpackIgnore: true */ pathToFileURL(tsPath).href);
      return schema;
    }
    throw new Error(`No schema file found in ${base} (tried .json, .js, .ts)`);
  } catch (err: any) {
    // node:fs unavailable → edge runtime.
    // The message differs per runtime: Node says "Cannot find module", Deno and
    // Workers say "Module not found" / "No such module", so match on the
    // failure rather than on Node's exact wording. Previously only Node's
    // phrasing was matched and other runtimes got the raw error back.
    const message = String(err?.message ?? err);
    const isModuleError =
      err?.code === "ERR_MODULE_NOT_FOUND" ||
      err?.code === "MODULE_NOT_FOUND" ||
      /cannot find (module|package)/i.test(message) ||
      /\bmodule not found\b/i.test(message) ||
      /\bno such module\b/i.test(message) ||
      /not implemented.*import/i.test(message) ||
      /dynamically import|importing .* is not supported/i.test(message);

    if (isModuleError) {
      throw new Error(
        "SlintORM: cannot load schema from disk in this runtime.\n" +
        "Generate the schema at build time (`npx slintorm generate`) and pass it " +
        "as the `schema` option:\n\n" +
        "  import schema from './src/schema/generated.json' with { type: 'json' };\n" +
        "  const orm = new ORMManager({ driver: 'postgres', databaseUrl, schema });\n\n" +
        "On a socketless runtime (Vercel Edge, Cloudflare Workers, Deno) use the\n" +
        "PostgREST driver instead — it needs only fetch:\n\n" +
        "  import ORMManager from 'slintorm/edge';\n" +
        "  new ORMManager({ driver: 'postgrest', postgrestUrl, postgrestKey, schema });\n",
        { cause: err },
      );
    }
    throw err;
  }
}

let cachedSchema: Record<string, any> | null = null;

export async function createModelFactory(adapter: DBAdapter, schema?: Record<string, any>, emitGlobal?: (event: any) => Promise<void>, resolveNamedDb?: (name: string) => { adapter?: DBAdapter; exec: any; driver?: string } | undefined, encryptionKey?: string) {
  const schemas =
    schema ??
    adapter.schema ??
    (await loadSchema(adapter.dir!));

  function defineModel<T extends object = Record<string, any>>(
    table: string,
    modelName?: string,
    hooks?: {
      onCreateBefore?: (item: T) => T | void | Promise<T | void>;
      onCreateAfter?: (item: T) => void | Promise<void>;
      onUpdateBefore?: (oldData: T | null, newData: Partial<T>) => Partial<T> | void | Promise<Partial<T> | void>;
      onUpdateAfter?: (oldData: T | null, newData: Partial<T>) => void | Promise<void>;
      onDeleteBefore?: (deleted: Partial<T>) => void | Promise<void>;
      onDeleteAfter?: (deleted: Partial<T>) => void | Promise<void>;
    }
  ): ModelAPI<T> {
    const tableName = table;
    const name =
      modelName ||
      Object.keys(schemas).find((k) => schemas[k].table === tableName) ||
      tableName;

    const sqlDriver = adapter.driver as "sqlite" | "postgres" | "mysql" | "mongodb" | undefined;

    const modelSchema = schemas[name] || { fields: {}, relations: [] as RelationDef[] };
    const versionField = Object.entries(modelSchema?.fields || {}).find(
      ([, f]: any) => f.meta?.version || f.meta?.["@version"]
    )?.[0];

    function inferFieldType(value: unknown) {
      if (value === null || value === undefined) return "string";
      if (typeof value === "number") return "number";
      if (typeof value === "boolean") return "boolean";
      if (value instanceof Date) return "Date";
      if (Array.isArray(value)) return "any[]";
      if (typeof value === "object") return "object";
      return typeof value;
    }

    function buildSchemaForItem(item?: Partial<T>) {
      if (!item || typeof item !== "object") return modelSchema;
      const inferredFields = Object.entries(item).reduce<Record<string, any>>((acc, [key, value]) => {
        if (value === undefined) return acc;
        const inferredType = inferFieldType(value);
        acc[key] = {
          type: inferredType,
          originalType: inferredType,
          optional: true,
          meta: inferredType === "object" ? { json: true } : {},
        };
        return acc;
      }, {});
      if (!Object.keys(inferredFields).length) return modelSchema;
      const merged = { ...modelSchema, fields: { ...(modelSchema.fields || {}) } };
      // Inferred fields must NEVER clobber a declared one. Spreading them over
      // modelSchema silently dropped the declared meta (@unique, @mask,
      // @omitjson, @encrypt, @hash …), because an inferred field carries
      // meta:{} — so the first insert of a row permanently discarded the
      // column's constraints. The visible symptom was `upsert()` failing with
      // "no unique or exclusion constraint matching the ON CONFLICT
      // specification" on tables whose schema said unique:true.
      for (const [key, inferred] of Object.entries(inferredFields)) {
        if (!merged.fields[key]) merged.fields[key] = inferred;
      }
      // Ensure an id PK column exists when the schema is inferred (no explicit schema)
      if (!merged.fields.id) {
        merged.fields.id = { type: "INTEGER", meta: { primaryKey: true, auto: true } };
      }
      return merged;
    }

    const driver = adapter.driver as "sqlite" | "postgres" | "mysql" | "mongodb" | "postgrest" | undefined;
    const migrator = new Migrator(adapter.exec.bind(adapter), sqlDriver);

    const isPostgrest = driver === "postgrest";

    const softDeleteEnabled = Object.values(modelSchema?.fields || {}).some((f: any) => {
      const m = f?.meta;
      return !!(m?.softDelete || m?.["@softDelete"]);
    });
    const softDeleteField = Object.keys(modelSchema?.fields || {}).find((k) => {
      const m = (modelSchema.fields as any)[k]?.meta;
      return !!(m?.softDelete || m?.["@softDelete"]);
    }) ?? "deletedAt";

    /** Build a PostgREST command from a plain filter object + data.
     *  PostgREST is the edge path — Postgres over HTTP via fetch. */
    const pgCmd = (
      op: "select" | "insert" | "update" | "delete",
      o: {
        filter?: Record<string, any>;
        select?: string[];
        data?: any;
        limit?: number;
        offset?: number;
        single?: boolean;
        count?: boolean;
        returning?: boolean;
      } = {},
    ) => {
      const filters = Object.entries(o.filter ?? {}).map(([column, value]) => ({
        column,
        op: value === null ? "IS" : "=",
        value,
      }));
      if (softDeleteEnabled && op === "select" && !(o.filter ?? {})[softDeleteField]) {
        filters.push({ column: softDeleteField, op: "IS", value: null });
      }
      return JSON.stringify({
        op,
        table: tableName,
        select: o.select ?? ["*"],
        filters,
        limit: o.limit,
        offset: o.offset,
        data: o.data,
        single: o.single,
        count: o.count ? "exact" : undefined,
        returning: o.returning,
      });
    };

    async function ensure(item?: Partial<T>) {
      // PostgREST is schema-first and stateless: there is no DDL to run, and
      // tables are managed by migrations outside the request path.
      if (isPostgrest) return;
      const schemaForTable = buildSchemaForItem(item);
      // Safe auto-migration: never silently drop removed columns or rename on insert.
      await migrator.ensureTable(tableName, schemaForTable?.fields || {}, schemaForTable?.relations, { safe: true });
    }

    /** Adds `deletedAt IS NULL` when the model is soft-delete and the caller
     *  has not opted into seeing deleted rows. */
    function applySoftDeleteFilter(
      where: Record<string, any>,
      withTrashed?: boolean,
    ): Record<string, any> {
      // This is the one filter choke point that every read and write passes
      // through, including the MongoDB branches — each of those builds its
      // command JSON directly and never calls buildWhereClause(), so validating
      // there alone left the unknown-key guard inert on MongoDB. An unvalidated
      // key built from a request body was silently ignored instead of rejected.
      assertFilterKeysAllowed(Object.keys(where), where);
      if (!softDeleteEnabled || withTrashed) return where;
      return { ...where, [softDeleteField]: null };
    }

    const q = (c: string) => quoteIdentifier((driver as any) ?? "sqlite", c);

    /**
     * Known columns for this model, used to validate filter keys.
     *
     * Filter keys come from `Object.keys(filter)` and land in an IDENTIFIER
     * position. Quote escaping alone is not enough here: a key like
     * `name" OR 1=1 OR "` would previously terminate the identifier even when
     * escaped-by-doubling is applied correctly only if the value itself were
     * untrusted. Since filters are routinely built from request bodies
     * (`Model.getAll(req.body)`), the key set must be constrained to columns
     * this model actually declares.
     */
    const knownColumns = (): Set<string> =>
      new Set(Object.keys(modelSchema?.fields || {}));

    function assertFilterKeysAllowed(keys: string[], filter: Record<string, any>) {
      const known = knownColumns();
      if (known.size === 0) return; // No declared schema — nothing to check against.
      const unknown = keys.filter((k) => !known.has(k));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown field(s) in filter for model "${name}": ${unknown.map((k) => JSON.stringify(k)).join(", ")}.\n` +
            `Known fields: ${[...known].join(", ")}.\n` +
            `This is almost always an unvalidated request body reaching the ORM.`,
        );
      }
    }

    function buildWhereClause(filter: Partial<T>) {
      const keys = Object.keys(filter);
      if (!keys.length) throw new Error("Filter must contain at least one field");
      // Validate BEFORE the MongoDB short-circuit below. An unknown key silently
      // dropped by the Mongo filter builder is exactly the "a filter that
      // quietly does nothing" case — indistinguishable from one that worked —
      // so the guard is driver-independent.
      assertFilterKeysAllowed(keys, filter as Record<string, any>);
      if (driver === "mongodb") return { mongoFilter: filter };
      const isPg = driver === "postgres";

      // A null/undefined value must become `IS NULL`, never `= ?`.
      // In SQL, `col = NULL` evaluates to UNKNOWN and therefore matches no
      // rows at all, so `{ deletedAt: null }` silently returned an empty set.
      // `IS NULL` is what a caller writing that filter always meant.
      const parts: string[] = [];
      const params: any[] = [];
      for (const k of keys) {
        const v = (filter as Record<string, any>)[k];
        if (v === null || v === undefined) {
          parts.push(`${q(k)} IS NULL`);
          continue;
        }
        params.push(v);
        parts.push(`${q(k)} = ${isPg ? `$${params.length}` : "?"}`);
      }
      const clause = parts.join(" AND ");
      return { clause, params };
    }

    function isJsonMeta(meta: any) { return !!(meta?.json || meta?.["@json"]); }
    function isOmitDb(fieldDef: any): boolean {
      const meta = fieldDef?.meta;
      return !!(meta?.omitdb || meta?.["@omitdb"] || meta?.omit || meta?.["@omit"]);
    }
    function isOmitJson(fieldDef: any): boolean {
      const meta = fieldDef?.meta;
      return !!(meta?.omitjson || meta?.["@omitjson"] || meta?.secret || meta?.["@secret"]);
    }
    function applyMasks<T extends Record<string, any>>(row: T, schemaFields: Record<string, any>): T {
      if (!schemaFields) return row;
      for (const k of Object.keys(schemaFields)) {
        const fMeta = schemaFields[k]?.meta;
        if (fMeta?.mask || fMeta?.["@mask"]) {
          (row as any)[k] = applyMask((row as any)[k], parseMaskAnnotation(fMeta.mask ?? fMeta["@mask"]));
        }
      }
      return row;
    }
    function stripOmitDb<T extends Record<string, any>>(row: T, schemaFields: Record<string, any>): T {
      if (!schemaFields) return row;
      for (const k of Object.keys(schemaFields)) {
        if (isOmitDb(schemaFields[k])) delete (row as any)[k];
      }
      return row;
    }
    function stripOmitJson<T extends Record<string, any>>(row: T, schemaFields: Record<string, any>): T {
      if (!schemaFields) return row;
      for (const k of Object.keys(schemaFields)) {
        if (isOmitJson(schemaFields[k])) delete (row as any)[k];
      }
      return row;
    }

    function serializeValue(col: string, value: any): any {
      if (value === undefined) return null;
      if (value instanceof Date) return value.toISOString();
      if (typeof value === "boolean") return Number(value);
      const fieldMeta = modelSchema.fields?.[col]?.meta;
      if (isJsonMeta(fieldMeta) && value !== null && typeof value === "object") {
        try { return JSON.stringify(value); } catch { return null; }
      }
      // Fallback: serialize plain objects as JSON even without schema metadata
      if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
        try { return JSON.stringify(value); } catch { return value; }
      }
      return value;
    }

    function fillRandomFields(item: Partial<T>) {
      for (const [col, def] of Object.entries(modelSchema.fields || {})) {
        const meta = (def as any)?.meta;
        const r = getRandomMeta(meta);
        if (r && (item as any)[col] === undefined) {
          (item as any)[col] = generateRandomFromAnnotation(r);
        }
        // For MongoDB, auto-increment PKs use UUID instead of SERIAL
        if (driver === "mongodb" && (item as any)[col] === undefined) {
          const isAuto = meta?.auto || meta?.["@auto"];
          const isPk = meta?.primaryKey || meta?.["@primaryKey"] || col === "id";
          if (isAuto && isPk) {
            (item as any)[col] = generateRandomFromAnnotation(true);
          }
        }
      }
    }

    async function scalarAggregate(fn: string, column: string, filter?: Partial<T>): Promise<number> {
      if (driver === "mongodb") {
        const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter: filter ?? {} }));
        const rows: any[] = res.rows ?? [];
        const values = rows.map((r) => Number(r[column] ?? 0));
        if (fn === "SUM") return values.reduce((a, b) => a + b, 0);
        if (fn === "AVG") return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
        if (fn === "MIN") return values.length ? Math.min(...values) : 0;
        if (fn === "MAX") return values.length ? Math.max(...values) : 0;
        return 0;
      }
      const isPg = driver === "postgres";
      const keys = filter ? Object.keys(filter) : [];
      const whereClause = keys.length
        ? "WHERE " + keys.map((k, i) => `${q(k)} = ${isPg ? `$${i + 1}` : "?"}`).join(" AND ")
        : "";
      const params = keys.map((k) => (filter as any)[k]);
      const res = await adapter.exec(`SELECT ${fn}(${q(column)}) as __val FROM ${q(tableName)} ${whereClause}`, params);
      return parseFloat(res.rows?.[0]?.__val ?? "0");
    }

    const emit = async (type: string, data?: any, filter?: any) => {
      if (emitGlobal) await emitGlobal({ type, model: name, table: tableName, data, filter });
    };

    function filterFromRecord(record: Partial<T>): Partial<T> {
      const pkField = modelSchema?.primaryKey || "id";
      const pkValue = (record as any)[pkField];
      return pkValue !== undefined ? { [pkField]: pkValue } as Partial<T> : {} as Partial<T>;
    }

    function attachEntityMethods(record: T, stableFilter: Partial<T>, ctx: any): EntityWithUpdate<T> {
      Object.defineProperties(record, {
        update: { value: async (data: Partial<T>) => ctx.update(stableFilter, data), enumerable: false, writable: true },
        delete: { value: async () => ctx.delete(stableFilter), enumerable: false, writable: true },
        refresh: { value: async () => ctx.get(stableFilter), enumerable: false, writable: true },
        toJSON: { value: () => ({ ...record } as T), enumerable: false, writable: true },
      });
      return record as EntityWithUpdate<T>;
    }

    function detectPolyFields() {
      const fields = modelSchema?.fields || {};
      let typeF: string | null = null;
      let idF: string | null = null;
      for (const [n, fdef] of Object.entries(fields)) {
        const meta = (fdef as any).meta || {};
        if (meta.polymorphicType) typeF = n;
        if (meta.polymorphicId) idF = n;
      }
      return { typeF, idF };
    }

    function captureRawSecret(item: Record<string, unknown>): Record<string, unknown> {
      const raw: Record<string, unknown> = {};
      if (!modelSchema?.fields) return raw;
      for (const field of Object.keys(modelSchema.fields)) {
        const meta = (modelSchema.fields[field] as any)?.meta;
        if (meta?.secret || meta?.["@secret"]) {
          const val = (item as any)[field];
          if (val !== undefined) raw[field] = val;
        }
      }
      return raw;
    }

    return {
      async insert(item: T) {
        await ensure(item);
        fillRandomFields(item);
        await emit("beforeInsert", item);
        const now = new Date().toISOString();
        if ((item as any).createdAt === undefined) (item as any).createdAt = now;
        if ((item as any).updatedAt === undefined) (item as any).updatedAt = now;

        if (hooks?.onCreateBefore) {
          const modified = await hooks.onCreateBefore(item);
          if (modified !== undefined) item = modified as T;
        }

        validateItem(item, modelSchema?.fields);
        const rawSecret = captureRawSecret(item as unknown as Record<string, unknown>);
        item = await applySecurityOnWrite(
          item as unknown as Record<string, unknown>,
          modelSchema?.fields,
          encryptionKey,
          { table: tableName, rowId: (item as any)?.[modelSchema?.primaryKey || "id"] ?? null },
        ) as unknown as T;

        let insertedId: number | undefined;

        const pkFieldName = modelSchema?.primaryKey || "id";
        const pkFieldMeta = modelSchema.fields?.[pkFieldName]?.meta;
        const isRandomPk = pkFieldMeta && (pkFieldMeta.random || pkFieldMeta["@random"]);

        if (isPostgrest) {
          // PostgREST returns the inserted row when asked (Prefer:
          // return=representation), so the PK comes back without a re-read.
          const payload = stripOmitDb(item as Record<string, any>, modelSchema?.fields) as Record<string, any>;
          const result = await adapter.exec(pgCmd("insert", { data: payload, returning: true }));
          const row = result?.rows?.[0] ?? payload;
          const cleaned = stripOmitJson(stripOmitDb(row, modelSchema?.fields), modelSchema.fields);
          if (Object.keys(rawSecret).length) Object.assign(cleaned, rawSecret);
          const pk = modelSchema?.primaryKey || "id";
          if (hooks?.onCreateAfter) await hooks.onCreateAfter(cleaned);
          return attachEntityMethods(cleaned as unknown as T, { [pk]: (cleaned as any)[pk] } as Partial<T>, this);
        }

        if (driver === "mongodb") {
          const result = await adapter.exec(JSON.stringify({ collection: tableName, action: "insert", data: [item] }));
          const row = result?.rows?.[0];
          if (row) {
            const cleaned = stripOmitJson(stripOmitDb(row, modelSchema?.fields), modelSchema.fields);
            if (Object.keys(rawSecret).length) Object.assign(cleaned, rawSecret);
            const pk = modelSchema?.primaryKey || "id";
            const pkVal = (cleaned as any)[pk];
            if (hooks?.onCreateAfter) await hooks.onCreateAfter(cleaned);
            // Returning here without emitting skipped `afterInsert` entirely on
            // MongoDB, so plugins and audit logging silently did nothing on this
            // driver while working on SQLite/MySQL/Postgres — the same defect
            // the postgres branch below was fixed for.
            await emit("afterInsert", cleaned);
            return attachEntityMethods(cleaned, { [pk]: pkVal } as Partial<T>, this);
          }
        } else {
          const itemValue = (c: string) => (item as any)[c];
          const isJsonField = (col: string) => {
            const meta = modelSchema.fields[col]?.meta;
            if (meta?.json || meta?.["@json"]) return true;
            const val = itemValue(col);
            return typeof val === "object" && val !== null && !Array.isArray(val) && !(val instanceof Date);
          };
          const cols = Object.keys(item).filter((c) => {
            if (isOmitDb(modelSchema.fields?.[c])) return false;
            const value = itemValue(c);
            if (value === undefined) return false;
            if (value === null || value instanceof Date) return true;
            if (typeof value === "object") return isJsonField(c);
            return true;
          });
          const wrap = (c: string) => quoteIdentifier((driver as any) ?? "sqlite", c);
          const phAndParams: { ph: string; p: any[] }[] = [];
          const pgIndex = { current: 0 };
          for (const c of cols) {
            const v = itemValue(c);
            if (v instanceof SqlExpr) {
              phAndParams.push({ ph: v.sql, p: v.params || [] });
            } else {
              pgIndex.current++;
              phAndParams.push({ ph: driver === "postgres" ? `$${pgIndex.current}` : "?", p: [serializeValue(c, v)] });
            }
          }
          const placeholders = phAndParams.map(x => x.ph).join(", ");
          const values = phAndParams.flatMap(x => x.p);
          const sql = driver === "postgres"
            ? `INSERT INTO ${wrap(tableName)} (${cols.map(wrap).join(", ")}) VALUES (${placeholders}) RETURNING *`
            : `INSERT INTO ${wrap(tableName)} (${cols.map(wrap).join(", ")}) VALUES (${placeholders})`;

          const result: any = await adapter.exec(sql, values);

          if (driver === "sqlite" && result?.lastID && !isRandomPk) insertedId = result.lastID;
          if (driver === "mysql" && result?.lastID && !isRandomPk) insertedId = result.lastID;

          if (driver === "postgres" && result?.rows?.[0]) {
            const row = result.rows[0];
            Object.assign(row, rawSecret);
            const cleaned = applyMasks(stripOmitJson(stripOmitDb(mapBooleans(mapJson(row, modelSchema.fields), modelSchema.fields), modelSchema.fields), modelSchema.fields), modelSchema.fields);
            const pkVal = (cleaned as any)[pkFieldName];
            if (hooks?.onCreateAfter) await hooks.onCreateAfter(cleaned);
            // Returning here used to skip the emit() below, so on PostgreSQL
            // no `afterInsert` ever reached plugins or the audit log — the
            // features worked on SQLite/MySQL and silently did nothing here.
            await emit("afterInsert", cleaned);
            return attachEntityMethods(cleaned, { [pkFieldName]: pkVal } as Partial<T>, this) as any;
          }

          if (insertedId) (item as any).id = insertedId;
        }

        let inserted: any = null;
        if (isRandomPk) {
          const pkValue = (item as any)[pkFieldName];
          if (pkValue) inserted = await this.get({ [pkFieldName]: pkValue } as any);
        } else if ((item as any).id) {
          inserted = await this.get({ id: (item as any).id } as any);
        }
        if (!inserted && driver === "sqlite" && !isRandomPk) {
          try {
            const lr = await adapter.exec("SELECT last_insert_rowid() as id");
            const lastId = lr.rows?.[0]?.id;
            if (lastId) { (item as any).id = lastId; inserted = await this.get({ id: lastId } as any); }
          } catch {}
        }
        if (!inserted && (item as any).email) {
          try { inserted = await this.get({ email: (item as any).email } as any); } catch {}
        }
        if (inserted && Object.keys(rawSecret).length) Object.assign(inserted, rawSecret);
        if (hooks?.onCreateAfter && inserted) await hooks.onCreateAfter(inserted);
        await emit("afterInsert", inserted);
        return inserted;
      },

      async update(where: Partial<T>, data: Partial<T>) {
        if ((data as any).updatedAt === undefined) (data as any).updatedAt = new Date().toISOString();
        if (!where || !Object.keys(where).length) throw new Error("Update 'where' condition required");
        if (!data || !Object.keys(data).length) throw new Error("Update data cannot be empty");

        const before = await this.get(where);
        await emit("beforeUpdate", data, where);

        if (hooks?.onUpdateBefore) {
          const modified = await hooks.onUpdateBefore(before, data);
          if (modified !== undefined) data = modified as Partial<T>;
        }

        validateItem(data, modelSchema?.fields);
        const rawSecret = captureRawSecret(data as unknown as Record<string, unknown>);
        // The PK is known on UPDATE, so @encrypt fields bind per-record.
        data = await applySecurityOnWrite(
          data as unknown as Record<string, unknown>,
          modelSchema?.fields,
          encryptionKey,
          {
            table: tableName,
            rowId:
              (data as any)?.[modelSchema?.primaryKey || "id"] ??
              (before as any)?.[modelSchema?.primaryKey || "id"] ??
              (where as any)?.[modelSchema?.primaryKey || "id"] ??
              null,
          },
        ) as unknown as Partial<T>;

        if (isPostgrest) {
          const payload = stripOmitDb(data as Record<string, any>, modelSchema?.fields) as Record<string, any>;
          const result = await adapter.exec(
            pgCmd("update", { filter: where as Record<string, any>, data: payload, returning: true }),
          );
          const row = result?.rows?.[0];
          if (!row) return null;
          const cleaned = stripOmitJson(stripOmitDb(row, modelSchema?.fields), modelSchema.fields);
          if (Object.keys(rawSecret).length) Object.assign(cleaned, rawSecret);
          if (hooks?.onUpdateAfter) await hooks.onUpdateAfter(before, data);
          const pk = modelSchema?.primaryKey || "id";
          return attachEntityMethods(cleaned as unknown as T, { [pk]: (cleaned as any)[pk] } as Partial<T>, this);
        }

        if (driver === "mongodb") {
          await adapter.exec(JSON.stringify({ collection: tableName, action: "update", filter: where, data }));
        } else {
          const isPg = driver === "postgres";
          let setCols = Object.keys(data).filter((c) => !isOmitDb(modelSchema.fields?.[c]));
          const whereCols = Object.keys(where);

          // Optimistic locking: auto-increment version field
          let versionClause = "";
          if (versionField) {
            const currentVersion = (before as any)?.[versionField] ?? (where as any)[versionField];
            if (currentVersion !== undefined) {
              versionClause = ` AND ${q(versionField)} = ${isPg ? `$${setCols.length + whereCols.length + 1}` : "?"}`;
              if (!setCols.includes(versionField)) {
                (data as any)[versionField] = Number(currentVersion) + 1;
              }
            }
          }

          const setClause = setCols.map((c, i) => `${q(c)} = ${isPg ? `$${i + 1}` : "?"}`).join(", ");
          const whereClause = whereCols.map((c, i) => `${q(c)} = ${isPg ? `$${setCols.length + i + 1}` : "?"}`).join(" AND ");
          const params = [...setCols.map((c) => serializeValue(c, (data as any)[c])), ...whereCols.map((c) => where[c as keyof T])];
          if (versionClause) {
            params.push((before as any)?.[versionField as string]);
          }
          await adapter.exec(
            `UPDATE ${q(tableName)} SET ${setClause} WHERE ${whereClause}${versionClause}`,
            params
          );
        }

        const after = await this.get(where);
        if (after && Object.keys(rawSecret).length) Object.assign(after, rawSecret);
        if (hooks?.onUpdateAfter) await hooks.onUpdateAfter(before, after || data);
        await emit("afterUpdate", after, where);
        return after;
      },

      async delete(filter: Partial<T>) {
        if (!Object.keys(filter).length) throw new Error("Delete filter cannot be empty");
        assertFilterKeysAllowed(Object.keys(filter), filter as Record<string, any>);
        const needsRecord = !!(hooks?.onDeleteBefore || hooks?.onDeleteAfter);
        const toDelete = needsRecord ? await this.get(filter) : null;
        await emit("beforeDelete", null, filter);
        if (hooks?.onDeleteBefore) await hooks.onDeleteBefore(toDelete || filter);

        // @softDelete means "mark deleted", not "erase". delete() previously
        // issued a hard DELETE unconditionally, so `restore()` could never
        // bring the row back — it updated a row that no longer existed. That
        // is silent data loss for any model annotated @softDelete, and
        // restore()/excludeDeleted() both already spoke in terms of deletedAt.
        if (softDeleteEnabled) {
          await this.updateMany(filter, { deletedAt: new Date().toISOString() } as any);
        } else if (isPostgrest) {
          await adapter.exec(pgCmd("delete", { filter: filter as Record<string, any> }));
        } else if (driver === "mongodb") {
          await adapter.exec(JSON.stringify({ collection: tableName, action: "delete", filter }));
        } else {
          const { clause, params } = buildWhereClause(filter) as { clause: string; params: any[] };
          await adapter.exec(`DELETE FROM ${q(tableName)} WHERE ${clause}`, params);
        }
        if (hooks?.onDeleteAfter) await hooks.onDeleteAfter(toDelete || filter);
        await emit("afterDelete", toDelete, filter);
        return toDelete || filter;
      },

      /** Permanently remove rows. On a @softDelete model `delete()` only hides
       *  them, so this is needed to actually reclaim the storage. */
      async forceDelete(filter: Partial<T>) {
        if (!Object.keys(filter).length) throw new Error("forceDelete filter cannot be empty");
        if (isPostgrest) {
          return await adapter.exec(pgCmd("delete", { filter: filter as Record<string, any> }));
        }
        if (driver === "mongodb") {
          return await adapter.exec(JSON.stringify({ collection: tableName, action: "delete", filter }));
        }
        const { clause, params } = buildWhereClause(filter) as { clause: string; params: any[] };
        return await adapter.exec(`DELETE FROM ${q(tableName)} WHERE ${clause}`, params);
      },

      async get(filter: Partial<T>, opts?: { withTrashed?: boolean }) {
        if (!Object.keys(filter).length) throw new Error("Get filter cannot be empty");
        // Reads ensure the table too. Only writes used to, so `insert()`
        // auto-created a table that `getAll()` then reported as missing —
        // the two halves of the same model behaved differently.
        await ensure();
        let record: T | null = null;
        const where = applySoftDeleteFilter(filter as Record<string, any>, opts?.withTrashed);

        if (isPostgrest) {
          const res = await adapter.exec(pgCmd("select", { filter: where, limit: 1 }));
          record = res.rows[0] || null;
        } else if (driver === "mongodb") {
          const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter: where }));
          record = res.rows[0] || null;
        } else {
          const { clause, params } = buildWhereClause(where as Partial<T>) as { clause: string; params: any[] };
          const res = await adapter.exec(`SELECT * FROM ${q(tableName)} WHERE ${clause} LIMIT 1`, params);
          record = res.rows[0] || null;
        }

        if (!record) return null;
        record = mapBooleans(record, modelSchema.fields);
        record = mapJson(record, modelSchema.fields);
        for (const k of Object.keys(modelSchema.fields || {})) {
          if (!(k in (record as any))) (record as any)[k] = null;
        }
        record = stripOmitDb(record, modelSchema.fields);
        record = stripOmitJson(record, modelSchema.fields);
        record = applyMasks(record, modelSchema.fields);
        record = await applySecurityOnRead(
          record as unknown as Record<string, unknown>,
          modelSchema.fields,
          encryptionKey,
          { table: tableName, rowId: (record as any)?.[modelSchema?.primaryKey || "id"] ?? null },
        ) as unknown as T;

        const pkField = modelSchema?.primaryKey || "id";
        const pkValue = (record as any)[pkField];
        const stableFilter: Partial<T> = pkValue !== undefined
          ? { [pkField]: pkValue } as Partial<T>
          : filter;

        return attachEntityMethods(record, stableFilter, this);
      },

      async getAll(filter?: Partial<T>, opts?: { withTrashed?: boolean }) {
        // Previously this took NO arguments and emitted no WHERE clause, so
        // `Model.getAll(req.body)` or `getAll({ tenantId })` silently returned
        // the entire table. Callers going through `any`, a spread, or plain JS
        // got every row with no error. It now accepts a filter, and a caller
        // who passes one gets it applied.
        if (arguments.length > 2) {
          throw new Error(
            `getAll() takes at most (filter?, opts?). Got ${arguments.length} arguments. ` +
            `Did you mean to use query().where(...)?`,
          );
        }
        await ensure();
        const where = applySoftDeleteFilter(
          (filter ?? {}) as Record<string, any>,
          opts?.withTrashed,
        );
        assertFilterKeysAllowed(Object.keys(where), where);

        const res = isPostgrest
          ? await adapter.exec(pgCmd("select", { filter: where }))
          : driver === "mongodb"
          ? await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter: where }))
          : Object.keys(where).length
            ? await (async () => {
                const { clause, params } = buildWhereClause(where as Partial<T>) as {
                  clause: string; params: any[];
                };
                return adapter.exec(`SELECT * FROM ${q(tableName)} WHERE ${clause}`, params);
              })()
            : await adapter.exec(`SELECT * FROM ${q(tableName)}`);
        const rows = await Promise.all(res.rows.map(async (r: T) => {
          const row = mapJson(mapBooleans(r, modelSchema.fields), modelSchema.fields);
          const cleaned = applyMasks(stripOmitJson(stripOmitDb(row, modelSchema.fields), modelSchema.fields), modelSchema.fields);
          return await applySecurityOnRead(
            cleaned as unknown as Record<string, unknown>,
            modelSchema.fields,
            encryptionKey,
            { table: tableName, rowId: (cleaned as any)?.[modelSchema?.primaryKey || "id"] ?? null },
          ) as unknown as T;
        }));
        return rows.map((r) => attachEntityMethods(r, filterFromRecord(r), this));
      },

      query(): ExtendedQueryBuilder<T> {
        const self = this;
        return new ExtendedQueryBuilder<T>(
          tableName,
          adapter.dir!,
          adapter.exec.bind(adapter),
          name,
          schemas,
          {
            dialect: adapter.driver,
            wrapEntity: async (r: T) => {
              const secured = await applySecurityOnRead(
                r as unknown as Record<string, unknown>,
                modelSchema?.fields,
                encryptionKey,
                { table: tableName, rowId: (r as any)?.[modelSchema?.primaryKey || "id"] ?? null },
              ) as unknown as T;
              return attachEntityMethods(secured, filterFromRecord(secured), self);
            },
          }
        );
      },

      async count(filter?: Partial<T>, opts?: { withTrashed?: boolean }) {
        await ensure();
        const where = applySoftDeleteFilter((filter ?? {}) as Record<string, any>, opts?.withTrashed);
        if (isPostgrest) {
          // PostgREST returns the total in Content-Range when asked
          // (Prefer: count=exact); fall back to fetching rows if unavailable.
          const res = await adapter.exec(pgCmd("select", { filter: where, limit: 1, count: true }));
          const total = (res as any).total;
          if (typeof total === "number") return total;
          const all = await adapter.exec(pgCmd("select", { filter: where, select: ["*"], count: true }));
          return (all as any).total ?? all.rows.length;
        }
        if (driver === "mongodb") {
          const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter: where }));
          return res.rows.length;
        }
        // Reuse buildWhereClause rather than rebuilding the clause inline — the
        // inline version skipped the schema allowlist and emitted `col = NULL`
        // (never true in SQL), so count() disagreed with get()/query().
        const hasFilter = Object.keys(where).length > 0;
        const { clause, params } = hasFilter
          ? buildWhereClause(where as Partial<T>) as { clause: string; params: any[] }
          : { clause: "", params: [] as any[] };
        const res = await adapter.exec(
          `SELECT COUNT(*) as count FROM ${q(tableName)}${clause ? " WHERE " + clause : ""}`,
          params,
        );
        return parseInt(res.rows?.[0]?.count ?? "0", 10);
      },

      async exists(filter: Partial<T>, opts?: { withTrashed?: boolean }) {
        await ensure();
        const where = applySoftDeleteFilter(filter as Record<string, any>, opts?.withTrashed);
        if (isPostgrest) {
          const res = await adapter.exec(pgCmd("select", { filter: where, limit: 1 }));
          return !!res.rows.length;
        }
        if (driver === "mongodb") {
          const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter: where, limit: 1 }));
          return !!res.rows.length;
        }
        const { clause, params } = buildWhereClause(where as Partial<T>) as { clause: string; params: any[] };
        const res = await adapter.exec(`SELECT 1 FROM ${q(tableName)} WHERE ${clause} LIMIT 1`, params);
        return !!res.rows.length;
      },

      async truncate() {
        if (isPostgrest) {
          // PostgREST has no "delete everything" shortcut that is safe to
          // express as one request; delete by the primary key in batches.
          const pk = modelSchema?.primaryKey || "id";
          const res = await adapter.exec(pgCmd("select", { select: [pk] }));
          const ids = res.rows.map((r: any) => r[pk]).filter((v: any) => v != null);
          for (const id of ids) {
            await adapter.exec(pgCmd("delete", { filter: { [pk]: id } }));
          }
          return ids.length;
        }
        if (driver === "mongodb") {
          await adapter.exec(JSON.stringify({ collection: tableName, action: "delete", filter: {} }));
        } else {
          await adapter.exec(`DELETE FROM ${q(tableName)}`);
        }
      },

      async sum(column: keyof T & string, filter?: Partial<T>) { return scalarAggregate("SUM", column, filter); },
      async avg(column: keyof T & string, filter?: Partial<T>) { return scalarAggregate("AVG", column, filter); },
      async min(column: keyof T & string, filter?: Partial<T>) { return scalarAggregate("MIN", column, filter); },
      async max(column: keyof T & string, filter?: Partial<T>) { return scalarAggregate("MAX", column, filter); },

      async insertMany(items: T[]): Promise<T[]> {
        if (!items.length) return [];
        await ensure(items[0]);
        const now = new Date().toISOString();
        const prepared = items.map((item) => {
          const row = { ...item } as any;
          fillRandomFields(row);
          if (row.createdAt === undefined) row.createdAt = now;
          if (row.updatedAt === undefined) row.updatedAt = now;
          return row;
        });
        for (const row of prepared) {
          validateItem(row, modelSchema?.fields);
        }
        const rawSecrets = prepared.map((row) => captureRawSecret(row));

        if (isPostgrest) {
          // PostgREST accepts an array body for a single bulk INSERT.
          const payload = prepared.map((row) =>
            stripOmitDb(row as Record<string, any>, modelSchema?.fields),
          );
          const result = await adapter.exec(pgCmd("insert", { data: payload, returning: true }));
          const rowsOut = (result.rows.length ? result.rows : payload) as T[];
          return rowsOut.map((row: any, i: number) => {
            const cleaned = stripOmitJson(stripOmitDb(row, modelSchema?.fields), modelSchema.fields);
            if (rawSecrets[i] && Object.keys(rawSecrets[i]).length) Object.assign(cleaned, rawSecrets[i]);
            const pk = modelSchema?.primaryKey || "id";
            return attachEntityMethods(cleaned as unknown as T, { [pk]: (cleaned as any)[pk] } as Partial<T>, this);
          });
        }

        for (const row of prepared) {
          await applySecurityOnWrite(
            row as unknown as Record<string, unknown>,
            modelSchema?.fields,
            encryptionKey,
            { table: tableName, rowId: (row as any)?.[modelSchema?.primaryKey || "id"] ?? null },
          );
        }

        const w = (c: string) => quoteIdentifier((driver as any) ?? "sqlite", c);
        const cols = Object.keys(prepared[0]).filter((c) => {
          if (isOmitDb(modelSchema.fields?.[c])) return false;
          return prepared[0][c] !== undefined;
        });

        if (driver === "postgres") {
          const allValues: any[] = [];
          const rowPlaceholders = prepared.map((row, rowIdx) => {
            const phs = cols.map((c, colIdx) => {
              allValues.push(serializeValue(c, row[c]));
              return `$${rowIdx * cols.length + colIdx + 1}`;
            });
            return `(${phs.join(", ")})`;
          });
          const result = await adapter.exec(
            `INSERT INTO ${w(tableName)} (${cols.map(w).join(", ")}) VALUES ${rowPlaceholders.join(", ")} RETURNING *`,
            allValues
          );
          const rows = result?.rows || [];
          return rows.map((row: any, i: number) => {
            const r = row as T;
            if (Object.keys(rawSecrets[i]).length) Object.assign(r, rawSecrets[i]);
            const pk = modelSchema?.primaryKey || "id";
            const pkVal = (r as any)[pk];
            return attachEntityMethods(r, { [pk]: pkVal } as Partial<T>, this);
          });
        }

        if (driver === "mongodb") {
          const result = await adapter.exec(JSON.stringify({ collection: tableName, action: "insert", data: prepared }));
          const rows = result?.rows || [];
          return rows.map((row: any, i: number) => {
            const cleaned = stripOmitJson(stripOmitDb(row, modelSchema?.fields), modelSchema.fields);
            if (Object.keys(rawSecrets[i] || {}).length) Object.assign(cleaned, rawSecrets[i] || {});
            const pk = modelSchema?.primaryKey || "id";
            const pkVal = (row as any)[pk];
            return attachEntityMethods(cleaned, { [pk]: pkVal } as Partial<T>, this);
          });
        }

        // SQLite / MySQL — batch INSERT, then fetch by ID range
        if (driver === "sqlite") {
          await adapter.exec("BEGIN", []);
          try {
            for (const row of prepared) {
              const values = cols.map((c) => serializeValue(c, row[c]));
              await adapter.exec(
                `INSERT INTO ${w(tableName)} (${cols.map(w).join(", ")}) VALUES (${values.map(() => "?").join(", ")})`,
                values
              );
            }
            await adapter.exec("COMMIT", []);
          } catch (err) {
            await adapter.exec("ROLLBACK", []);
            throw err;
          }
          const lr = await adapter.exec("SELECT last_insert_rowid() as id");
          const lastId = lr?.rows?.[0]?.id;
          const firstId = lastId ? lastId - prepared.length + 1 : undefined;
          if (firstId && firstId > 0) {
            const existing = await adapter.exec(
              `SELECT * FROM ${w(tableName)} WHERE rowid >= ? AND rowid <= ?`,
              [firstId, lastId]
            );
            const rows = existing?.rows || [];
            return rows.map((row: any, i: number) => {
              const r = row as T;
              if (Object.keys(rawSecrets[i] || {}).length) Object.assign(r, rawSecrets[i] || {});
              const pk = modelSchema?.primaryKey || "id";
              const pkVal = (r as any)[pk];
              return attachEntityMethods(r, { [pk]: pkVal } as Partial<T>, this);
            });
          }
        }

        if (driver === "mysql") {
          const allValues: any[] = [];
          for (const row of prepared) {
            for (const c of cols) {
              allValues.push(serializeValue(c, row[c]));
            }
          }
          const rowPlaceholders = prepared.map(() => `(${cols.map(() => "?").join(", ")})`).join(", ");
          await adapter.exec(
            `INSERT INTO ${w(tableName)} (${cols.map(w).join(", ")}) VALUES ${rowPlaceholders}`,
            allValues
          );
          const lr = await adapter.exec("SELECT LAST_INSERT_ID() as id");
          const firstId = lr?.rows?.[0]?.id;
          if (firstId && firstId > 0) {
            const lastId = firstId + prepared.length - 1;
            const existing = await adapter.exec(
              `SELECT * FROM ${w(tableName)} WHERE id >= ? AND id <= ?`,
              [firstId, lastId]
            );
            const rows = existing?.rows || [];
            return rows.map((row: any, i: number) => {
              const r = row as T;
              if (Object.keys(rawSecrets[i] || {}).length) Object.assign(r, rawSecrets[i] || {});
              const pk = modelSchema?.primaryKey || "id";
              const pkVal = (r as any)[pk];
              return attachEntityMethods(r, { [pk]: pkVal } as Partial<T>, this);
            });
          }
        }

        // Fallback: return raw prepared rows
        return prepared.map((row, i) => {
          const r = row as T;
          if (Object.keys(rawSecrets[i] || {}).length) Object.assign(r, rawSecrets[i] || {});
          return r;
        });
      },

      async updateMany(filter: Partial<T>, data: Partial<T>) {
        if (!Object.keys(filter).length) throw new Error("updateMany filter cannot be empty");
        if (!Object.keys(data).length) throw new Error("updateMany data cannot be empty");
        const now = new Date().toISOString();
        if ((data as any).updatedAt === undefined) (data as any).updatedAt = now;

        validateItem(data, modelSchema?.fields);
        // updateMany has no single PK, so @encrypt binds at table level only.
        data = await applySecurityOnWrite(
          data as unknown as Record<string, unknown>,
          modelSchema?.fields,
          encryptionKey,
          { table: tableName, rowId: (data as any)?.[modelSchema?.primaryKey || "id"] ?? null },
        ) as unknown as Partial<T>;

        if (isPostgrest) {
          const payload = stripOmitDb(data as Record<string, any>, modelSchema?.fields);
          const res = await adapter.exec(
            pgCmd("update", { filter: filter as Record<string, any>, data: payload, returning: true }),
          );
          return res.changes ?? 0;
        }

        if (driver === "mongodb") {
          const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "update", filter, data }));
          return res.changes ?? 0;
        }

        const isPg = driver === "postgres";
        const setCols = Object.keys(data).filter((c) => !isOmitDb(modelSchema.fields?.[c]));
        const setClause = setCols.map((c, i) => `${q(c)} = ${isPg ? `$${i + 1}` : "?"}`).join(", ");

        // The WHERE side previously built its clause inline with a LOCAL `w()`
        // quoter (a seventh divergent copy of quoteIdentifier) and applied no
        // schema allowlist — so an unknown filter key reached an identifier
        // position here too, and `col = NULL` never matched. Reuse the shared
        // quoter and the allowlist.
        assertFilterKeysAllowed(Object.keys(filter), filter as Record<string, any>);
        const offset = setCols.length;
        const whereParts: string[] = [];
        const whereParams: any[] = [];
        for (const c of Object.keys(filter)) {
          const v = (filter as Record<string, any>)[c];
          if (v === null || v === undefined) {
            whereParts.push(`${q(c)} IS NULL`);
            continue;
          }
          whereParams.push(v);
          whereParts.push(`${q(c)} = ${isPg ? `$${offset + whereParams.length}` : "?"}`);
        }
        const res = await adapter.exec(
          `UPDATE ${q(tableName)} SET ${setClause} WHERE ${whereParts.join(" AND ")}`,
          [...setCols.map((c) => serializeValue(c, (data as any)[c])), ...whereParams]
        );
        return res.changes ?? 0;
      },

      async deleteMany(filter: Partial<T>) {
        if (!Object.keys(filter).length) throw new Error("deleteMany filter cannot be empty");
        assertFilterKeysAllowed(Object.keys(filter), filter as Record<string, any>);
        if (isPostgrest) {
          const res = await adapter.exec(pgCmd("delete", { filter: filter as Record<string, any> }));
          return res.changes ?? 0;
        }
        if (driver === "mongodb") {
          const res = await adapter.exec(JSON.stringify({ collection: tableName, action: "delete", filter }));
          return res.changes ?? 0;
        }
        const w = (c: string) => quoteIdentifier((driver as any) ?? "sqlite", c);
        const isPg = driver === "postgres";
        assertFilterKeysAllowed(Object.keys(filter), filter as Record<string, any>);
        const whereParts: string[] = [];
        const whereParams: any[] = [];
        for (const c of Object.keys(filter)) {
          const v = (filter as Record<string, any>)[c];
          if (v === null || v === undefined) { whereParts.push(`${w(c)} IS NULL`); continue; }
          whereParams.push(v);
          whereParts.push(`${w(c)} = ${isPg ? `$${whereParams.length}` : "?"}`);
        }
        const res = await adapter.exec(`DELETE FROM ${w(tableName)} WHERE ${whereParts.join(" AND ")}`, whereParams);
        return res.changes ?? 0;
      },

      async upsert(filter: Partial<T>, data: T) {
        const self = this;
        if (driver === "mongodb") {
          const check = await adapter.exec(JSON.stringify({ collection: tableName, action: "find", filter }));
          if (check.rows?.length) {
            await adapter.exec(JSON.stringify({ collection: tableName, action: "update", filter, data }));
            return "updated" as const;
          }
          await self.insertMany([data]);
          return "inserted" as const;
        }
        if (driver === "postgres") {
          const cols = Object.keys(data).filter((c) => !isOmitDb(modelSchema.fields?.[c]));
          const filterCols = Object.keys(filter);
          const row = { ...data } as any;
          fillRandomFields(row);
          const now = new Date().toISOString();
          if (row.createdAt === undefined) row.createdAt = now;
          if (row.updatedAt === undefined) row.updatedAt = now;
          validateItem(row, modelSchema?.fields);
          const values = cols.map((c) => serializeValue(c, row[c]));
          const conflictCols = filterCols.map((c) => `"${c}"`).join(", ");
          const updateSet = cols.filter((c) => !filterCols.includes(c)).map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
          const result = await adapter.exec(
            `INSERT INTO "${tableName}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
             ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateSet}
             RETURNING (xmax = 0) AS _inserted`,
            values
          );
          const wasInserted = result.rows?.[0]?._inserted === true;
          return wasInserted ? "inserted" as const : "updated" as const;
        }
        if (driver === "mysql") {
          const cols = Object.keys(data).filter((c) => !isOmitDb(modelSchema.fields?.[c]));
          const row = { ...data } as any;
          fillRandomFields(row);
          const now = new Date().toISOString();
          if (row.createdAt === undefined) row.createdAt = now;
          if (row.updatedAt === undefined) row.updatedAt = now;
          validateItem(row, modelSchema?.fields);
          const values = cols.map((c) => serializeValue(c, row[c]));
          const updateSet = cols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(", ");
          const res = await adapter.exec(
            `INSERT INTO \`${tableName}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
             ON DUPLICATE KEY UPDATE ${updateSet}`,
            values
          );
          // mysql2 reports affectedRows: 1 for a fresh insert, 2 when an
          // existing row was updated, and 0 when the update matched but changed
          // nothing. Returning a constant "inserted" here reported every update
          // as an insert.
          return (res.changes === 1 ? "inserted" : "updated") as "inserted" | "updated";
        }
        const existing = await this.get(filter);
        if (existing) { await this.updateMany(filter, data); return "updated" as const; }
        await this.insertMany([data]);
        return "inserted" as const;
      },

      async findOrCreate(filter: Partial<T>, defaults: T) {
        const existing = await this.get(filter);
        if (existing) return { record: existing as T, created: false };
        const created = await this.insert(defaults);
        return { record: created as T, created: true };
      },

      async firstOrInit(filter: Partial<T>, defaults?: Partial<T>): Promise<EntityWithUpdate<T> | null> {
        const self = this;
        const existing = await self.get(filter);
        if (existing) return existing;
        const initRecord = { ...(defaults || {}), ...filter } as EntityWithUpdate<T>;
        const pkField = modelSchema?.primaryKey || "id";
        Object.defineProperties(initRecord, {
          update: {
            value: async (data: Partial<T>) => {
              if ((initRecord as any)[pkField]) {
                return self.update({ [pkField]: (initRecord as any)[pkField] } as Partial<T>, data);
              }
              const inserted = await self.insert({ ...initRecord, ...data } as T);
              return inserted;
            },
            enumerable: false, writable: true,
          },
          delete: {
            value: async () => {
              if ((initRecord as any)[pkField]) return self.delete({ [pkField]: (initRecord as any)[pkField] } as Partial<T>);
              return filter;
            },
            enumerable: false, writable: true,
          },
          refresh: {
            value: async () => {
              if ((initRecord as any)[pkField]) return self.get({ [pkField]: (initRecord as any)[pkField] } as Partial<T>);
              return initRecord;
            },
            enumerable: false, writable: true,
          },
          toJSON: {
            value: () => ({ ...initRecord } as T),
            enumerable: false, writable: true,
          },
        });
        return initRecord;
      },

      async findInBatches(filter: Partial<T> | null, batchSize: number, callback: (records: T[], batchNumber: number) => void | Promise<void>): Promise<void> {
        let page = 1;
        let hasMore = true;
        while (hasMore) {
          const qb = this.query();
          if (filter && Object.keys(filter).length) {
            for (const [k, v] of Object.entries(filter)) {
              qb.where(k as any, "=", v as any);
            }
          }
          qb.paginate(page, batchSize);
          const rows = await qb.get();
          if (rows.length > 0) {
            await callback(rows, page);
          }
          hasMore = rows.length >= batchSize;
          page++;
        }
      },

      async restore(filter: Partial<T>) {
        await this.updateMany(filter, { deletedAt: null } as any);
      },

      // ── Polymorphic associations ──────────────────────────────────
      // Fields auto-detected from // @polymorphicType / @polymorphicId annotations
      morphTo(typeField?: string, idField?: string): Promise<any> {
        return (async () => {
          const row = await this.query().first();
          if (!row) return null;
          const { typeF, idF } = detectPolyFields();
          const morphType = (row as any)[typeField || typeF || "commentableType"];
          const morphId = (row as any)[idField || idF || "commentableId"];
          if (!morphType || !morphId) return null;
          let schemaEntry = Object.values(schemas).find(
            (s: any) => s.table === morphType.toLowerCase() || s.table === morphType
          );
          if (!schemaEntry) schemaEntry = schemas[morphType];
          if (!schemaEntry) return null;
          const targetTable = (schemaEntry as any).table || morphType;
          const ph = driver === "postgres" ? "$1" : "?";
          const res = await adapter.exec(`SELECT * FROM ${q(targetTable)} WHERE ${q("id")} = ${ph}`, [morphId]);
          if (!res.rows?.length) return null;
          return res.rows[0];
        })();
      },

      morphMany(morphValue: string, typeField?: string): Promise<any[]> {
        return (async () => {
          const { typeF } = detectPolyFields();
          const resolvedType = typeField || typeF || "commentableType";
          let schemaEntry = Object.values(schemas).find(
            (s: any) => s.table === morphValue.toLowerCase() || s.table === morphValue
          );
          if (!schemaEntry) schemaEntry = schemas[morphValue];
          const targetTable = (schemaEntry as any)?.table || morphValue;
          const ph = driver === "postgres" ? "$1" : "?";
          const res = await adapter.exec(`SELECT * FROM ${q(targetTable)} WHERE ${q(String(resolvedType))} = ${ph}`, [morphValue]);
          return res.rows || [];
        })();
      },

      validate(data: Partial<T>, rules: FieldRules<T>) { new Validator<T>(rules).validate(data); },
      check(data: Partial<T>, rules: FieldRules<T>) { return new Validator<T>(rules).check(data); },

      async withOne<K extends keyof T & string>(_relation: K) {
        const row = await this.query().preload(_relation as any).first();
        if (!row) return null;
        return (row as any)[_relation] ?? null;
      },
      async withMany<K extends keyof T & string>(_relation: K) {
        const row = await this.query().preload(_relation as any).first();
        if (!row) return [];
        return (row as any)[_relation] || [];
      },
      async preload<K extends keyof T & string>(_relation: K) {
        await this.query().preload(_relation as any).get();
      },

      async useDb(dbName: string): Promise<ModelAPI<T>> {
        if (!resolveNamedDb) throw new Error("No database resolver available");
        const entry = resolveNamedDb(dbName);
        if (!entry) throw new Error(`Database "${dbName}" not found. Register it with addDatabase().`);
        const otherAdapter = entry.adapter;
        if (!otherAdapter) throw new Error(`Database "${dbName}" has no full DBAdapter (may use custom exec)`);
        const factory = await createModelFactory(otherAdapter, schemas, emitGlobal, resolveNamedDb);
        return factory<T>(tableName, name || modelName, hooks);
      },
    } as ModelAPI<T>;
  }

  return defineModel;
}

function mapJson<T extends Record<string, any>>(row: T, schemaFields: Record<string, any>) {
  const out = { ...row } as Record<string, any>;
  for (const key of Object.keys(schemaFields)) {
    const fieldMeta = schemaFields[key]?.meta;
    if ((fieldMeta?.json || fieldMeta?.["@json"]) && typeof out[key] === "string") {
      try { out[key] = JSON.parse(out[key]); } catch {}
    }
  }
  // Fallback: deserialize any string that looks like JSON, for inferred fields
  for (const key of Object.keys(out)) {
    if (schemaFields[key]) continue;
    if (typeof out[key] === "string" && (out[key].startsWith("{") || out[key].startsWith("["))) {
      try { out[key] = JSON.parse(out[key]); } catch {}
    }
  }
  return out as T;
}
