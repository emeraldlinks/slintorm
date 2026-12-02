// ==== IMPORTS ====
import type { ExecFn } from "./types.ts";
import { quoteIdentifier, quoteLiteral } from "./quoting.js";
import { tsTypeToSqlType } from "./utils.js";

// ==== INTERFACES ====
export interface FieldInfo {
  type: string;
  optional?: boolean;
  meta: Record<string, string | number | boolean | null>;
}

interface Relation {
  sourceModel: string;
  fieldName: string;
  kind: string;
  targetModel: string;
  foreignKey: string;
  relatedKey?: string;
  through?: string;
  meta: Record<string, string | number | boolean | null>;
}

export interface SchemaModel {
  fields: Record<string, FieldInfo>;
  relations: any[];
  table?: string;
}

export interface EnsureTableOptions {
  /** Additive-only mode: never drop a column or rename one. */
  safe?: boolean;
  /** Called for each change skipped because of `safe`. */
  onSkip?: (message: string) => void;
}

// Known relation directive key prefixes — checked with and without leading "@"
const RELATION_DIRECTIVE_ROOTS = [
  "relation",
  "relationship",
  "relation onetomany",
  "relation manytoone",
  "relation onetoone",
  "relation manytomany",
  "relationship onetomany",
  "relationship manytoone",
  "relationship onetoone",
  "relationship manytomany",
];

const RELATION_KEY_SET = new Set<string>([
  ...RELATION_DIRECTIVE_ROOTS,
  ...RELATION_DIRECTIVE_ROOTS.map((r) => `@${r}`),
]);

// ==== MIGRATOR CLASS ====
export class Migrator {
  private exec: ExecFn;
  private driver: "sqlite" | "postgres" | "mysql" | "mongodb";

  // Per-instance so multiple Migrator instances / test runs don't share state
  private processedTables = new Set<string>();

  constructor(exec: ExecFn, driver?: "sqlite" | "postgres" | "mysql" | "mongodb") {
    this.exec = exec;
    this.driver = driver || "sqlite";
  }

  /** Quote a table/column identifier for DDL.
   *  DDL previously interpolated `"${name}"` raw, so an identifier containing
   *  the dialect's delimiter produced invalid (or unsafe) SQL. */
  private qt(name: string): string {
    return quoteIdentifier(this.driver as any, name);
  }

  /**
   * Pull the column name back out of a rendered column definition.
   *
   * These definitions are quoted by qt(), which emits backticks on MySQL and
   * double quotes elsewhere. Matching on a hardcoded `"` meant no column was
   * ever recognised on MySQL, so the ALTER path believed every column was
   * missing and every add-column failed with "Unknown column".
   */
  private leadingIdentifier(colDef: string): string | undefined {
    const q = this.driver === "mysql" ? "`" : '"';
    if (!colDef.startsWith(q)) return undefined;
    const end = colDef.indexOf(q, 1);
    return end < 0 ? undefined : colDef.slice(1, end);
  }

  /**
   * Make a column definition safe to ADD to a table that already exists.
   *
   * SQLite and MySQL both refuse to add a NOT NULL column to a table holding
   * rows unless the definition carries a default, and MySQL additionally
   * refuses a default on a TEXT column — so there the column has to become a
   * bounded VARCHAR before the default can be attached at all.
   *
   * Schema evolution runs through two separate paths (migrateSchema and
   * diffSchema). Only one of them did this, so the same incremental change
   * applied through one and failed silently through the other: the ALTER threw,
   * the catch swallowed it, and every later query reported an unknown column.
   */
  private safeAddColumnDef(colDef: string): string {
    let def = colDef.replace(/\s+PRIMARY KEY(\s+AUTOINCREMENT)?/i, "");
    if (
      (this.driver === "sqlite" || this.driver === "mysql") &&
      /NOT NULL/i.test(def) &&
      !/DEFAULT/i.test(def)
    ) {
      if (this.driver === "mysql") {
        def = def.replace(/\b(LONGTEXT|MEDIUMTEXT|TINYTEXT|TEXT|BLOB)\b/i, "VARCHAR(191)");
      }
      def = def.replace(/NOT NULL/i, "NOT NULL DEFAULT ''");
    }
    return def;
  }

  // ----------------------------------------------------------------
  // Meta helpers — transparently handle both "key" and "@key" variants
  // so the migrator works regardless of whether the schema generator
  // strips the leading "@" from directive names or leaves it in.
  // ----------------------------------------------------------------

  private m(meta: Record<string, any> | undefined | null, key: string): any {
    if (!meta) return undefined;
    const v = meta[key];
    if (v !== undefined) return v;
    const vAt = meta[`@${key}`];
    if (vAt !== undefined) return vAt;
    return undefined;
  }

  private hasM(meta: Record<string, any> | undefined | null, key: string): boolean {
    return this.m(meta, key) !== undefined;
  }

  // ----------------------------------------------------------------
  // isRelationPlaceholder — returns true when the field exists only to
  // express a relation in the TypeScript interface and must NOT become a
  // DB column. Uses an exact-key set instead of a broad regex to avoid
  // false positives on field names that merely contain "relation".
  // ----------------------------------------------------------------

  private isRelationPlaceholder(info: FieldInfo): boolean {
    const keys = Object.keys(info.meta || {});
    return keys.some((k) => RELATION_KEY_SET.has(k.toLowerCase()));
  }

  // ----------------------------------------------------------------
  // migrateSchema — top-level entry point
  // ----------------------------------------------------------------

  async migrateSchema(schema: Record<string, SchemaModel>) {
    // Auto-create pivot/junction tables for many-to-many relations when
    // a `through` name is provided but no explicit model exists for it.
    for (const [name, model] of Object.entries(schema)) {
      for (const r of model.relations || []) {
        if (r.kind !== "manytomany" || !r.through) continue;
        const pivot = String(r.through);
        if (schema[pivot]) continue;

        const leftFk  = r.foreignKey  || this.m(r.meta, "foreignKey")  || `${name.toLowerCase()}Id`;
        const rightFk = r.relatedKey  || this.m(r.meta, "relatedKey")  || `${String(r.targetModel).toLowerCase()}Id`;

        schema[pivot] = {
          fields: {
            id:         { type: "number", meta: { primaryKey: true, auto: true } },
            [leftFk]:   { type: "number", meta: { index: true } },
            [rightFk]:  { type: "number", meta: { index: true } },
          },
          relations: [],
          table: pivot,
        } as any;
      }
    }

    for (const [name, model] of Object.entries(schema)) {
      if (!model.table) model.table = name.toLowerCase();
      if (this.driver !== "mongodb") this.ensureTimestamps(model);
      await this.ensureTable(model.table, model.fields, model.relations || [], { safe: true });
      if (this.driver !== "mongodb") await this.applyDefaults(model.table, model.fields);
    }
  }

  // ----------------------------------------------------------------
  // ensureTimestamps — adds createdAt / updatedAt always, and deletedAt
  // only when the model explicitly uses @softDelete so clean tables stay
  // clean.
  // ----------------------------------------------------------------

  private ensureTimestamps(model: SchemaModel) {
    const fields = model.fields;

    if (!fields.createdAt) {
      fields.createdAt = { type: "string", meta: { default: "CURRENT_TIMESTAMP", index: true } };
    }
    if (!fields.updatedAt) {
      fields.updatedAt = { type: "string", meta: { default: "CURRENT_TIMESTAMP", index: true } };
    }

    const hasSoftDelete = Object.values(fields).some((f) => this.hasM(f.meta, "softDelete"));
    if (hasSoftDelete && !fields.deletedAt) {
      fields.deletedAt = { type: "string", meta: { nullable: true, index: true, default: null } };
    }
  }

  // ----------------------------------------------------------------
  // ensureTable — create or alter a table to match the schema
  // ----------------------------------------------------------------

  async ensureTable(
    table: string,
    schema: Record<string, FieldInfo>,
    relations?: Relation[],
    options: EnsureTableOptions = {}
  ) {
    table = table.toLowerCase();
    if (this.processedTables.has(table)) return;

    if (this.driver === "mongodb") {
      return this.ensureMongoIndexes(table, schema);
    }

    // Heuristic: ensure `id` gets PK + auto when the generator left them out
    // (skip auto if @random is present — app generates the value, not the DB)
    if (schema["id"] && schema["id"].meta) {
      if (!this.hasM(schema["id"].meta, "primaryKey")) schema["id"].meta.primaryKey = true;
      if (!this.hasM(schema["id"].meta, "auto") && !this.hasM(schema["id"].meta, "random")) {
        schema["id"].meta.auto = true;
      }
    }

    const exists = await this.tableExists(table);

    const colsSql:            string[] = [];
    const indexSql:           string[] = [];
    const inlineConstraints:  string[] = [];
    const postConstraints:    string[] = [];
    const commentSql:         string[] = [];
    let   primaryDeclared              = false;

    for (const [col, info] of Object.entries(schema)) {
      if (!info?.type) continue;

      // Skip relation placeholder fields (user?: User, posts?: Post[], etc.)
      if (this.isRelationPlaceholder(info)) continue;

      // Skip fields annotated with @omitmigrate — they exist only at the type
      // level, not as database columns (computed / runtime-only fields, or
      // columns managed externally). @omitdb still creates the column in DB
      // but is excluded from read/insert/update results at the model layer.
      if (this.hasM(info.meta, "omitmigrate")) continue;

      // Skip generator artefacts where the field's type is a bare number
      // (e.g. a stray `length` field produced by `@length:255`)
      const typeStr = String(info.type).trim();
      if (/^\(?\d+\)?$/.test(typeStr)) continue;

      const meta = info.meta || {};

      // ---- SQL TYPE --------------------------------------------------
      let sqlType = "";

      const enumVal = this.m(meta, "enum");
      const isJson  = this.hasM(meta, "json");

      if (enumVal) {
        const enumValues = this.parseEnumValues(String(enumVal));
        sqlType = this.driver === "postgres"
          ? await this.createEnumColumn(table, col, enumValues)
          : "VARCHAR(255)";
      } else if (isJson) {
        sqlType =
          this.driver === "postgres" ? "JSONB"
          : this.driver === "sqlite"  ? "TEXT"
          : "JSON";
      } else if (
        info.type === "Date" ||
        (info.type === "string" && col.toLowerCase().endsWith("at"))
      ) {
        // Store date/timestamp columns as TEXT on SQLite (ISO-8601 strings)
        // so sub-second precision is preserved and sorting still works.
        sqlType =
          this.driver === "sqlite"   ? "TEXT"
          : this.driver === "postgres" ? "TIMESTAMPTZ"
          : "DATETIME";
      } else {
        sqlType = tsTypeToSqlType(info.type);
        const lengthVal = this.m(meta, "length");
        // @length:<n> sizes string columns as VARCHAR(n). tsTypeToSqlType
        // emits TEXT for strings, which never matches /char|varchar/, so a
        // bare `TEXT` string previously left @length silently ignored. SQLite
        // accepts VARCHAR(n) but does not enforce the width; Postgres/MySQL
        // enforce it. Only applies to string columns, never INTEGER/BOOLEAN/
        // DATETIME, and @maxLength (app validation) is a separate namespace.
        const isStringCol = sqlType === "TEXT" || /char|varchar/i.test(sqlType);
        const lengthNum = Number(lengthVal);
        if (lengthVal != null && lengthVal !== "" && lengthVal !== true && isStringCol && Number.isInteger(lengthNum) && lengthNum > 0) {
          sqlType = `VARCHAR(${lengthNum})`;
        }
      }

      // ---- NULLABILITY -----------------------------------------------
      // Honor explicit `:false`: `@nullable`/`@notnull` with no value are true,
      // `@nullable:false` means NOT NULL, `@notnull:false`/`@unique:false`
      // means not nullable-required/not unique. Presence-only `hasM` can't tell.
      const flagOn = (v: any) => v === true || v === "true" || v === 1 || v === "1";
      const flagOff = (v: any) => v === false || v === "false" || v === 0 || v === "0";
      const isNullableMeta   = flagOn(this.m(meta, "nullable")) && !flagOff(this.m(meta, "nullable"));
      const isOptionalType   = typeStr.includes("undefined");
      const isOptionalField  = !!(info as any).optional;
      const isSoftDelete     = this.hasM(meta, "softDelete");
      const isEnumNoDefault  = !!enumVal && this.m(meta, "default") === undefined;
      const isUnique         = this.hasM(meta, "unique") && !flagOff(this.m(meta, "unique"));
      const notNullVal       = this.m(meta, "notnull") ?? this.m(meta, "not null");
      const isExplicitNotNull =
        (notNullVal !== undefined && !flagOff(notNullVal)) ||
        meta["not null"] === true   ||
        meta["notnull"]  === true;

      let isNullable: boolean;
      if (isUnique) {
        isNullable = false;
      } else if (isExplicitNotNull) {
        isNullable = false;
      } else {
        // @omitdb fields are stripped from every INSERT/UPDATE (see
        // model.ts stripOmitDb), so a NOT NULL column can never be satisfied
        // and every write to the table fails with "Missing required value".
        // They are, by definition, always nullable.
        const isOmitDb = this.hasM(meta, "omitdb") || this.hasM(meta, "omit");
        isNullable =
          isOmitDb ||
          isNullableMeta ||
          isOptionalType ||
          isOptionalField ||
          isSoftDelete ||
          isEnumNoDefault;
      }

      const nullFrag = isNullable ? "" : "NOT NULL";

      // MySQL refuses to index a BLOB/TEXT column without an explicit key
      // length: `BLOB/TEXT column 'id' used in key specification without a
      // key length`. That applies to a PRIMARY KEY just as much as to @unique
      // or @index — any column that lands in a key specification. SQLite and
      // Postgres index TEXT directly, so this is MySQL-only, and keeping such a
      // column TEXT while declaring the key is not possible there.
      const inKeySpec =
        isUnique ||
        this.m(meta, "primaryKey") === true ||
        !!this.m(meta, "index");
      if (this.driver === "mysql" && inKeySpec) {
        if (/^(TEXT|LONGTEXT|MEDIUMTEXT|TINYTEXT|BLOB)$/i.test(sqlType)) {
          const lenVal = this.m(meta, "length");
          const len = lenVal === undefined || lenVal === null ? 191 : Number(lenVal);
          sqlType = `VARCHAR(${Number.isFinite(len) && len > 0 ? len : 191})`;
        }
      }

      // ---- DEFAULT ---------------------------------------------------
      let defaultClause = "";
      const defVal = this.m(meta, "default");

      // MySQL also refuses a DEFAULT on a BLOB/TEXT column
      // ("BLOB, TEXT, GEOMETRY or JSON column 'status' can't have a default
      // value"), so a literal default forces the same bounded VARCHAR.
      if (this.driver === "mysql" && defVal !== undefined && defVal !== null) {
        if (/^(TEXT|LONGTEXT|MEDIUMTEXT|TINYTEXT|BLOB|JSON)$/i.test(sqlType)) {
          const lenVal = this.m(meta, "length");
          const len = lenVal === undefined || lenVal === null ? 191 : Number(lenVal);
          sqlType = `VARCHAR(${Number.isFinite(len) && len > 0 ? len : 191})`;
        }
      }

      if (defVal !== undefined && defVal !== null) {
        if (defVal === "CURRENT_TIMESTAMP") {
          defaultClause =
            this.driver === "sqlite"
              ? "DEFAULT (datetime('now'))"
              : "DEFAULT CURRENT_TIMESTAMP";
        } else if (typeof defVal === "boolean") {
          defaultClause = `DEFAULT ${defVal ? "TRUE" : "FALSE"}`;
        } else if (typeof defVal === "string") {
          // Escape single quotes so a string default can't break the DDL / inject SQL.
          defaultClause = `DEFAULT '${defVal.replace(/'/g, "''")}'`;
        } else {
          defaultClause = `DEFAULT ${defVal}`;
        }
      }

      const defaultFn = this.m(meta, "defaultFn");
      if (defaultFn) defaultClause = `DEFAULT ${defaultFn}`;

      const jsonDefault = this.m(meta, "jsonDefault");
      if (isJson && jsonDefault) defaultClause = `DEFAULT '${JSON.stringify(jsonDefault)}'`;

      if (isSoftDelete && !defaultClause) defaultClause = "DEFAULT NULL";

      if (this.hasM(meta, "onUpdateNow") && this.driver === "mysql") {
        defaultClause = defaultClause
          ? `${defaultClause} ON UPDATE CURRENT_TIMESTAMP`
          : "ON UPDATE CURRENT_TIMESTAMP";
      }

      // ---- GENERATED / COLLATE / CHECK -------------------------------
      const generatedAlways = this.m(meta, "generatedAlways");
      const generated = generatedAlways
        ? `GENERATED ALWAYS AS (${generatedAlways}) STORED`
        : "";

      const collateVal = this.m(meta, "collate");
      const collate    = collateVal ? `COLLATE ${collateVal}` : "";

      const checkVal = this.m(meta, "check");
      const check    = checkVal ? `CHECK (${checkVal})` : "";

      // ---- PRIMARY KEY -----------------------------------------------
      let pkFragment = "";
      if (this.hasM(meta, "auto") && !primaryDeclared) {
        if (this.driver === "sqlite") {
          sqlType    = "INTEGER";
          pkFragment = "PRIMARY KEY AUTOINCREMENT";
        } else if (this.driver === "postgres") {
          sqlType    = "SERIAL";
          pkFragment = "PRIMARY KEY";
        } else {
          sqlType    = "INTEGER";
          pkFragment = "AUTO_INCREMENT PRIMARY KEY";
        }
        primaryDeclared = true;
      } else if (this.m(meta, "primaryKey") === true && !primaryDeclared) {
        pkFragment      = "PRIMARY KEY";
        primaryDeclared = true;
      }

      // ---- ASSEMBLE COL DEF -----------------------------------------
      const parts = [
        `${this.qt(col)}`,
        sqlType,
        pkFragment,
        nullFrag,
        defaultClause,
        generated,
        collate,
        check,
      ]
        .filter(Boolean)
        .join(" ");

      colsSql.push(parts);

      // ---- COLUMN COMMENT -------------------------------------------
      const comment = this.m(meta, "comment");
      if (comment && this.driver === "postgres") {
        commentSql.push(
          `COMMENT ON COLUMN ${this.qt(table)}.${this.qt(col)} IS '${String(comment).replace(/'/g, "''")}'`
        );
      }
      // MySQL carries column comments inline, not via COMMENT ON COLUMN.
      if (comment && this.driver === "mysql") {
        colsSql[colsSql.length - 1] += ` COMMENT '${String(comment).replace(/'/g, "''")}'`;
      }

      // ---- INDEX (single-column) ------------------------------------
      const indexVal = this.m(meta, "index");
      const indexOn = indexVal !== false && indexVal !== "false" && indexVal !== null && indexVal !== undefined && indexVal !== 0 && indexVal !== "0";
      if (indexVal && indexOn) {
        const indexStr = String(indexVal);
        let uniquePrefix = "";
        let whereClause = "";
        if (indexStr.includes("unique") || indexStr.includes(":unique")) {
          uniquePrefix = "UNIQUE ";
        }
        const whereMatch = indexStr.match(/where:(.+)/i);
        if (whereMatch) {
          whereClause = ` WHERE ${whereMatch[1]}`;
        }
        indexSql.push(
          `CREATE ${uniquePrefix}INDEX IF NOT EXISTS ${this.qt(`idx_${table}_${col}`)} ON ${this.qt(table)}(${this.qt(col)})${whereClause}`
        );
      }

      // ---- UNIQUE CONSTRAINT ----------------------------------------
      if (isUnique) {
        if (!exists) {
          inlineConstraints.push(
            `CONSTRAINT ${this.qt(`unq_${table}_${col}`)} UNIQUE (${this.qt(col)})`
          );
        } else {
          postConstraints.push(
            `ALTER TABLE ${this.qt(table)} ADD CONSTRAINT ${this.qt(`unq_${table}_${col}`)} UNIQUE (${this.qt(col)})`
          );
        }
      }

      // ---- Polymorphic fields (type + ID) ---------------------------
      const polyType = this.m(meta, "polymorphicType");
      const polyId = this.m(meta, "polymorphicId");
      if (polyType && polyId) {
        // These fields are handled by the relation system
      }

      // ---- INLINE FK (from field-level meta, not the relations array) -
      const fkRef = this.m(meta, "foreignKey");
      if (fkRef) {
        const onDelete   = this.m(meta, "onDelete");
        const onUpdate   = this.m(meta, "onUpdate");
        const matchVal   = this.m(meta, "match");
        const deferrable = this.hasM(meta, "deferrable");

        // Referential actions are a closed set in SQL. Interpolating the
        // annotation value raw meant a malformed `@onDelete` produced invalid
        // or unsafe DDL.
        const FK_ACTIONS = new Set([
          "NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT",
        ]);
        const FK_MATCH = new Set(["FULL", "PARTIAL", "SIMPLE"]);

        const action = (v: string | undefined, what: string): string | null => {
          if (v == null || v === "") return null;
          const up = String(v).trim().toUpperCase();
          if (!FK_ACTIONS.has(up)) {
            throw new Error(
              `Invalid ${what} referential action ${JSON.stringify(v)} on ${this.driver}. ` +
              `Expected one of: ${[...FK_ACTIONS].join(", ")}.`,
            );
          }
          return up;
        };

        const onDeleteA = action(onDelete, "ON DELETE");
        const onUpdateA = action(onUpdate, "ON UPDATE");
        const matchA =
          matchVal == null || matchVal === ""
            ? null
            : (() => {
                const up = String(matchVal).trim().toUpperCase();
                if (!FK_MATCH.has(up)) {
                  throw new Error(
                    `Invalid MATCH ${JSON.stringify(matchVal)} on ${this.driver}. ` +
                    `Expected one of: ${[...FK_MATCH].join(", ")}.`,
                  );
                }
                return up;
              })();

        const fkStmt =
          `FOREIGN KEY (${this.qt(col)}) REFERENCES ${this.qt(fkRef)}(id)` +
          (onDeleteA ? ` ON DELETE ${onDeleteA}`  : "") +
          (onUpdateA ? ` ON UPDATE ${onUpdateA}`  : "") +
          (matchA    ? ` MATCH ${matchA}`         : "") +
          (deferrable ? " DEFERRABLE INITIALLY DEFERRED" : "");

        if (!exists) inlineConstraints.push(fkStmt);
        else         postConstraints.push(`ALTER TABLE ${this.qt(table)} ADD ${fkStmt}`);
      }
    }

    // ---- CREATE OR ALTER TABLE --------------------------------------
    if (!exists) {
      if (!primaryDeclared && this.driver === "sqlite") {
        const idIdx = colsSql.findIndex((c) => c.startsWith('"id"'));
        if (idIdx >= 0) {
          colsSql[idIdx] += " PRIMARY KEY AUTOINCREMENT";
          primaryDeclared = true;
        }
      }

      const createSQL =
        `CREATE TABLE IF NOT EXISTS ${this.qt(table)} (\n` +
        colsSql.concat(inlineConstraints).join(",\n") +
        `\n);`;
      await this.exec(createSQL);
    } else {
      const existingCols = await this.getExistingColumns(table);

      const validCols = new Set(
        colsSql
          .map((c) => this.leadingIdentifier(c)?.toLowerCase())
          .filter(Boolean) as string[]
      );

      // Compute @rename targets up front so a renamed-away column is never
      // dropped and a renamed-to column is never re-added empty.
      const renamedOldNames = new Set<string>();
      const renamedNewNames = new Set<string>();
      for (const [col, info] of Object.entries(schema)) {
        const renameVal = this.m(info?.meta, "rename");
        if (!renameVal) continue;
        const oldName = String(renameVal).toLowerCase();
        const newName = col.toLowerCase();
        if (existingCols.includes(oldName) && !existingCols.includes(newName)) {
          renamedOldNames.add(oldName);
          renamedNewNames.add(newName);
        }
      }

      // 1) RENAME COLUMN first — running DROP before RENAME would drop the
      //    source column and silently lose its data.
      for (const [col, info] of Object.entries(schema)) {
        const renameVal = this.m(info?.meta, "rename");
        if (renameVal) {
          const oldName = String(renameVal).toLowerCase();
          if (existingCols.includes(oldName) && !existingCols.includes(col.toLowerCase())) {
            if (options.safe) {
              options.onSkip?.(`RENAME COLUMN ${oldName} TO ${col}`);
              continue;
            }
            try {
              await this.exec(`ALTER TABLE ${this.qt(table)} RENAME COLUMN ${this.qt(oldName)} TO ${this.qt(col)}`);
            } catch {}
          }
        }
      }

      // 2) DROP removed columns (never a renamed-away source, a renamed-to
      //    target, or the auto timestamps).
      for (const existingCol of existingCols) {
        if (validCols.has(existingCol)) continue;
        if (renamedOldNames.has(existingCol) || renamedNewNames.has(existingCol)) continue;
        if (["createdat", "updatedat", "deletedat"].includes(existingCol)) continue;
        if (options.safe) {
          options.onSkip?.(`DROP COLUMN ${existingCol}`);
          continue;
        }
        try {
          await this.exec(`ALTER TABLE ${this.qt(table)} DROP COLUMN ${this.qt(existingCol)}`);
        } catch {}
      }

      // 3) ADD missing columns; skip anything satisfied by a rename.
      for (const colDef of colsSql) {
        const rawColName = this.leadingIdentifier(colDef);
        if (!rawColName) continue;
        const colName = rawColName.toLowerCase();
        if (existingCols.includes(colName)) continue;
        if (renamedNewNames.has(colName)) continue;

        const safeColDef = this.safeAddColumnDef(colDef);

        try {
          await this.exec(`ALTER TABLE ${this.qt(table)} ADD COLUMN ${safeColDef}`);
        } catch {}
      }
    }

    this.processedTables.add(table);

    for (const c of commentSql) {
      try { await this.exec(c); } catch {}
    }

    // ---- INDEXES (single-column) ------------------------------------
    const existingIndexes = await this.getExistingIndexes(table);
    for (const idx of indexSql) {
      const idxName = (idx.match(/(?:idx_|unq_)[^\s]+/)?.[0] || "").toLowerCase();
      if (!idxName || existingIndexes.includes(idxName)) continue;
      try { await this.exec(idx); } catch {}
    }

    // ---- Multi-column indexes ------------------------------------
    const compositeIndexes: { cols: string[]; unique: boolean; where?: string }[] = [];
    for (const [col, info] of Object.entries(schema)) {
      const indexVal = this.m(info?.meta, "index");
      if (!indexVal) continue;
      const indexStr = String(indexVal);
      const parenMatch = indexStr.match(/^\((.+)\)$/);
      if (!parenMatch) continue;
      const otherCols = parenMatch[1].split(",").map(c => c.trim()).filter(Boolean);
      const allCols = [col, ...otherCols.filter(c => c !== col)];
      const unique = indexStr.includes("unique") || indexStr.includes(":unique");
      const whereMatch = indexStr.match(/where:(.+)/i);
      compositeIndexes.push({
        cols: allCols,
        unique,
        where: whereMatch ? whereMatch[1] : undefined,
      });
    }
    for (const ci of compositeIndexes) {
      const idxName = `idx_${table}_${ci.cols.join("_")}`.toLowerCase();
      if (existingIndexes.includes(idxName)) continue;
      const uniquePrefix = ci.unique ? "UNIQUE " : "";
      const whereClause = ci.where ? ` WHERE ${ci.where}` : "";
      const cols = ci.cols.map(c => this.qt(c)).join(", ");
      try {
        await this.exec(`CREATE ${uniquePrefix}INDEX IF NOT EXISTS ${this.qt(idxName)} ON ${this.qt(table)}(${cols})${whereClause}`);
      } catch {}
    }

    // ---- FK CONSTRAINTS FROM THE RELATIONS ARRAY --------------------
    if (relations?.length) {
      const existingFKs = await this.getExistingFKs(table);
      await Promise.all(
        relations.map(async (rel) => {
          const fkCol    = rel.foreignKey;
          const refTable = String(rel.targetModel || "").toLowerCase();
          if (!fkCol || !refTable) return;
          if (!(await this.tableExists(refTable))) return;

          const onDelete   = rel.meta?.onDelete;
          const onUpdate   = rel.meta?.onUpdate;
          const matchVal   = rel.meta?.match;
          const deferrable = rel.meta?.deferrable;

          const fkStatement =
            `ALTER TABLE ${this.qt(table)} ADD FOREIGN KEY (${this.qt(fkCol)}) REFERENCES ${this.qt(refTable)}(id)` +
            (onDelete   ? ` ON DELETE ${onDelete}`  : "") +
            (onUpdate   ? ` ON UPDATE ${onUpdate}`  : "") +
            (matchVal   ? ` MATCH ${matchVal}`      : "") +
            (deferrable ? " DEFERRABLE INITIALLY DEFERRED" : "");

          const uniqueStatement =
            rel.kind === "onetoone" && this.driver !== "sqlite"
              ? `ALTER TABLE ${this.qt(table)} ADD CONSTRAINT ${this.qt(`unique_${table}_${fkCol}`)} UNIQUE (${this.qt(fkCol)})`
              : null;

          if (!existingFKs.includes(fkStatement.toLowerCase())) {
            try { await this.exec(fkStatement); } catch {}
          }
          if (
            uniqueStatement &&
            !existingFKs.includes(uniqueStatement.toLowerCase())
          ) {
            try { await this.exec(uniqueStatement); } catch {}
          }
        })
      );
    }

    const existingFKsNow = await this.getExistingFKs(table);
    for (const fk of postConstraints) {
      if (existingFKsNow.includes(fk.toLowerCase())) continue;
      try { await this.exec(fk); } catch {}
    }
  }

  private async ensureMongoIndexes(table: string, schema: Record<string, FieldInfo>) {
    this.processedTables.add(table);
    await this.exec(JSON.stringify({ collection: table, action: "createCollection" }));
    const existing = await this.getExistingIndexes(table);
    const existingNames = new Set(existing.map((i: any) => i.name || String(i).toLowerCase()));

    for (const [col, info] of Object.entries(schema)) {
      if (!info?.type) continue;
      if (this.isRelationPlaceholder(info)) continue;
      if (this.hasM(info.meta, "omitmigrate")) continue;

      const isUnique = this.hasM(info.meta, "unique");
      const indexVal = this.m(info.meta, "index");
      const hasIndex = !!indexVal || isUnique;

      if (!hasIndex) continue;

      const spec: Record<string, 1 | -1> = { [col]: 1 };
      const options: Record<string, any> = {};

      if (isUnique || (typeof indexVal === "string" && indexVal.includes("unique"))) {
        options.unique = true;
      }

      const idxName = `idx_${table}_${col}`;
      if (existingNames.has(idxName)) continue;

      try {
        await this.exec(JSON.stringify({
          collection: table,
          action: "createIndex",
          spec,
          options: { ...options, name: idxName },
        }));
      } catch {}
    }
  }

  // ----------------------------------------------------------------
  // applyDefaults — back-fill NULL values for columns that have a
  // non-null default. Skips tables with no defaults.
  // ----------------------------------------------------------------

  private async applyDefaults(table: string, schema: Record<string, FieldInfo>) {
    for (const [col, info] of Object.entries(schema)) {
      const def = this.m(info.meta, "default");
      if (def === undefined || def === null) continue;

      let value: string | number;
      if (def === "CURRENT_TIMESTAMP") {
        value =
          this.driver === "sqlite"
            ? "datetime('now')"
            : "CURRENT_TIMESTAMP";
      } else if (typeof def === "boolean") {
        value = def ? 1 : 0;
      } else if (typeof def === "string") {
        value = `'${def}'`;
      } else {
        value = def as string | number;
      }

      try {
        await this.exec(
          `UPDATE ${this.qt(table)} SET ${this.qt(col)} = ${value} WHERE ${this.qt(col)} IS NULL`
        );
      } catch {}
    }
  }

  // ----------------------------------------------------------------
  // Enum helpers
  // ----------------------------------------------------------------

  private parseEnumValues(enumMeta: string): string[] {
    const cleaned = String(enumMeta).replace(/^[({\s]+|[)}\s]+$/g, "");
    return cleaned.split(",").map((v) => v.trim().replace(/^'|'$/g, ""));
  }

  private async createEnumColumn(
    table: string,
    col: string,
    values: string[]
  ): Promise<string> {
    if (this.driver !== "postgres") return this.qt(`${table}_${col}_enum`);
    const typeName = `${table}_${col}_enum`;
    try {
      const res = (await this.exec(
        `SELECT 1 FROM pg_type WHERE typname = $1`,
        [typeName]
      )) as any;
      if (!res.rows?.length) {
        const vals = values
          .map((v) => `'${v.replace(/'/g, "''")}'`)
          .join(", ");
        await this.exec(`CREATE TYPE "${typeName}" AS ENUM (${vals})`);
      }
    } catch {}
    return `"${typeName}"`;
  }

  // ----------------------------------------------------------------
  // diffSchema — dry-run: returns the SQL statements that would be
  // executed without applying them.
  // ----------------------------------------------------------------

  async diffSchema(table: string, schema: Record<string, FieldInfo>, relations?: Relation[], dryRun = false): Promise<string[]> {
    if (this.driver === "mongodb") return [];
    const statements: string[] = [];
    const tableLower = table.toLowerCase();
    const exists = await this.tableExists(tableLower);

    if (!exists) {
      // Create table
      const colsSql: string[] = [];
      const inlineConstraints: string[] = [];
      for (const [col, info] of Object.entries(schema)) {
        if (!info?.type) continue;
        if (this.isRelationPlaceholder(info)) continue;
        const colDef = await this._buildColumnDef(tableLower, col, info, false);
        if (colDef) colsSql.push(colDef);
      }
      if (colsSql.length) {
        statements.push(`CREATE TABLE IF NOT EXISTS ${this.qt(tableLower)} (\n${colsSql.concat(inlineConstraints).join(",\n")}\n);`);
      }
    } else {
      const existingCols = await this.getExistingColumns(tableLower);
      for (const [col, info] of Object.entries(schema)) {
        if (!info?.type) continue;
        if (this.isRelationPlaceholder(info)) continue;
        const colName = col.toLowerCase();
        if (!existingCols.includes(colName)) {
          const colDef = await this._buildColumnDef(tableLower, col, info, true);
          if (colDef) statements.push(`ALTER TABLE ${this.qt(tableLower)} ADD COLUMN ${this.safeAddColumnDef(colDef)};`);
        }
      }
    }

    if (!dryRun) return [];
    return statements;
  }

  private async _buildColumnDef(table: string, col: string, info: FieldInfo, forAlter: boolean): Promise<string | null> {
    const meta = info.meta || {};
    let sqlType = "";
    const enumVal = this.m(meta, "enum");
    const isJson = this.hasM(meta, "json");
    if (enumVal) {
      const enumValues = this.parseEnumValues(String(enumVal));
      sqlType = this.driver === "postgres" ? this.qt(`${table}_${col}_enum`) : "VARCHAR(255)";
    } else if (isJson) {
      sqlType = this.driver === "postgres" ? "JSONB" : this.driver === "sqlite" ? "TEXT" : "JSON";
    } else if (info.type === "Date" || (info.type === "string" && col.toLowerCase().endsWith("at"))) {
      sqlType = this.driver === "sqlite" ? "TEXT" : this.driver === "postgres" ? "TIMESTAMPTZ" : "DATETIME";
    } else {
      sqlType = tsTypeToSqlType(info.type);
      const lengthVal = this.m(meta, "length");
      const lengthNum = Number(lengthVal);
      const isStringCol = sqlType === "TEXT" || /char|varchar/i.test(sqlType);
      if (lengthVal != null && lengthVal !== "" && lengthVal !== true && isStringCol && Number.isInteger(lengthNum) && lengthNum > 0) {
        sqlType = `VARCHAR(${lengthNum})`;
      }
    }
    if (!sqlType) return null;

    // Full column definition: every DDL-affecting directive reconciles at
    // creation, not just the type. (Mirrors ensureTable; `forAlter` callers
    // sanitise for ALTER via safeAddColumnDef.)
    const flagOn = (v: any) => v === true || v === "true" || v === 1 || v === "1";
    const flagOff = (v: any) => v === false || v === "false" || v === 0 || v === "0";
    const typeStr = String(info.type).trim();
    const isStringCol = sqlType === "TEXT" || /char|varchar/i.test(sqlType);

    // MySQL keyed TEXT columns need a bounded key length.
    const inKeySpec = flagOn(this.m(meta, "unique")) || this.m(meta, "primaryKey") === true ||
      (this.m(meta, "index") !== undefined && !flagOff(this.m(meta, "index")) && this.m(meta, "index") !== null);
    if (this.driver === "mysql" && inKeySpec && /^(TEXT|LONGTEXT|MEDIUMTEXT|TINYTEXT|BLOB)$/i.test(sqlType)) {
      const lenVal = this.m(meta, "length");
      const len = lenVal === undefined || lenVal === null ? 191 : Number(lenVal);
      sqlType = `VARCHAR(${Number.isFinite(len) && len > 0 ? len : 191})`;
    }

    // NULLABILITY
    const notNullVal = this.m(meta, "notnull") ?? this.m(meta, "not null");
    const isExplicitNotNull = (notNullVal !== undefined && !flagOff(notNullVal)) || meta["notnull"] === true || meta["not null"] === true;
    const isUnique = flagOn(this.m(meta, "unique")) && !flagOff(this.m(meta, "unique"));
    const isOmitDb = this.hasM(meta, "omitdb") || this.hasM(meta, "omit");
    const isNullableMeta = flagOn(this.m(meta, "nullable")) && !flagOff(this.m(meta, "nullable"));
    const isNullable = !isUnique && !isExplicitNotNull &&
      (isOmitDb || isNullableMeta || typeStr.includes("undefined") || !!(info as any).optional ||
       this.hasM(meta, "softDelete") || (!!enumVal && this.m(meta, "default") === undefined));
    const nullFrag = isNullable ? "" : "NOT NULL";

    // DEFAULT
    let defaultClause = "";
    const defVal = this.m(meta, "default");
    const isJson2 = isJson;
    if (defVal !== undefined && defVal !== null) {
      if (defVal === "CURRENT_TIMESTAMP") defaultClause = this.driver === "sqlite" ? "DEFAULT (datetime('now'))" : "DEFAULT CURRENT_TIMESTAMP";
      else if (typeof defVal === "boolean") defaultClause = `DEFAULT ${defVal ? "TRUE" : "FALSE"}`;
      else if (typeof defVal === "string") defaultClause = `DEFAULT '${defVal.replace(/'/g, "''")}'`;
      else defaultClause = `DEFAULT ${defVal}`;
    }
    // MySQL refuses a DEFAULT on BLOB/TEXT.
    if (this.driver === "mysql" && defVal !== undefined && defVal !== null && /^(TEXT|LONGTEXT|MEDIUMTEXT|TINYTEXT|BLOB|JSON)$/i.test(sqlType) && !isStringCol) {
      const lenVal = this.m(meta, "length");
      const len = lenVal === undefined || lenVal === null ? 191 : Number(lenVal);
      sqlType = `VARCHAR(${Number.isFinite(len) && len > 0 ? len : 191})`;
    }
    const defaultFn = this.m(meta, "defaultFn");
    if (defaultFn) defaultClause = `DEFAULT ${defaultFn}`;
    const jsonDefault = this.m(meta, "jsonDefault");
    if (isJson2 && jsonDefault) defaultClause = `DEFAULT '${JSON.stringify(jsonDefault).replace(/'/g, "''")}'`;
    if (this.hasM(meta, "softDelete") && !defaultClause) defaultClause = "DEFAULT NULL";
    if (this.hasM(meta, "onUpdateNow") && this.driver === "mysql") {
      defaultClause = defaultClause ? `${defaultClause} ON UPDATE CURRENT_TIMESTAMP` : "ON UPDATE CURRENT_TIMESTAMP";
    }

    // PRIMARY KEY / AUTO
    let pkFragment = "";
    if (this.hasM(meta, "auto") && !forAlter) {
      if (this.driver === "sqlite") { sqlType = "INTEGER"; pkFragment = "PRIMARY KEY AUTOINCREMENT"; }
      else if (this.driver === "postgres") { sqlType = "SERIAL"; pkFragment = "PRIMARY KEY"; }
      else { sqlType = "INTEGER"; pkFragment = "AUTO_INCREMENT PRIMARY KEY"; }
    } else if (this.m(meta, "primaryKey") === true && !forAlter) {
      pkFragment = "PRIMARY KEY";
    }

    // GENERATED / COLLATE / CHECK
    const generatedAlways = this.m(meta, "generatedAlways");
    const generated = generatedAlways ? `GENERATED ALWAYS AS (${generatedAlways}) STORED` : "";
    const collateVal = this.m(meta, "collate");
    const collate = collateVal ? `COLLATE ${collateVal}` : "";
    const checkVal = this.m(meta, "check");
    const check = checkVal ? `CHECK (${checkVal})` : "";
    const uniqueFrag = isUnique && !pkFragment.includes("PRIMARY KEY") ? `CONSTRAINT ${this.qt(`unq_${table}_${col}`)} UNIQUE` : "";

    const parts = [this.qt(col), sqlType, pkFragment, nullFrag, defaultClause, generated, collate, check, uniqueFrag].filter(Boolean).join(" ");
    // MySQL column comment is inline.
    const commentVal = this.m(meta, "comment");
    return parts + (commentVal && this.driver === "mysql" ? ` COMMENT '${String(commentVal).replace(/'/g, "''")}'` : "");
  }

  // ----------------------------------------------------------------
  // Introspection helpers
  // ----------------------------------------------------------------

  private async tableExists(table: string): Promise<boolean> {
    if (this.driver === "mongodb") {
      const res = await this.exec(JSON.stringify({ collection: table, action: "collectionExists" }));
      return res.exists ?? false;
    }
    let query = "";
    let params: any[] = [];
    switch (this.driver) {
      case "sqlite":
        query = `SELECT name FROM sqlite_master WHERE type='table' AND name=?`;
        params = [table];
        break;
      case "postgres":
        query = `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename=$1`;
        params = [table];
        break;
      case "mysql":
        query = `SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?`;
        params = [table];
        break;
    }
    const res = await this.exec(query, params);
    return (res.rows?.length ?? 0) > 0;
  }

  private async getExistingColumns(table: string): Promise<string[]> {
    if (this.driver === "mongodb") return [];
    let res: any;
    switch (this.driver) {
      case "sqlite":
        res = await this.exec(`PRAGMA table_info(${this.qt(table)})`);
        return (res.rows || []).map((r: any) => String(r.name).toLowerCase());
      case "postgres":
        res = await this.exec(
          `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1`,
          [table]
        );
        return (res.rows || []).map((r: any) =>
          String(r.column_name).toLowerCase()
        );
      case "mysql":
        // SHOW COLUMNS rather than information_schema.columns. The
        // information_schema query returned rows whose column name could not be
        // read on this driver, so every existing column came back as
        // "undefined": the migrator believed the whole table was missing, tried
        // to DROP and ADD every column, and each statement failed — silently,
        // because the ALTERs are wrapped in catch. SHOW COLUMNS names the field
        // `Field` and needs no placeholder.
        res = await this.exec(`SHOW COLUMNS FROM ${this.qt(table)}`);
        return (res.rows || []).map((r: any) => {
          const name = r?.Field ?? r?.column_name ?? (Array.isArray(r) ? r[0] : undefined);
          return String(name ?? "").toLowerCase();
        });
    }
    return [];
  }

  private async getExistingIndexes(table: string): Promise<string[]> {
    if (this.driver === "mongodb") {
      const res = await this.exec(JSON.stringify({ collection: table, action: "listIndexes" }));
      return (res.rows || []).map((i: any) => String(i.name).toLowerCase());
    }
    let res: any;
    switch (this.driver) {
      case "sqlite":
        res = await this.exec(
          `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=${quoteLiteral(table)}`
        );
        return (res.rows || []).map((r: any) => String(r.name).toLowerCase());
      case "postgres":
        res = await this.exec(
          `SELECT indexname FROM pg_indexes WHERE tablename=$1`,
          [table]
        );
        return (res.rows || []).map((r: any) =>
          String(r.indexname).toLowerCase()
        );
      case "mysql":
        res = await this.exec(
          `SELECT index_name FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=?`,
          [table]
        );
        return (res.rows || []).map((r: any) =>
          String(r.index_name).toLowerCase()
        );
    }
    return [];
  }

  private async getExistingFKs(table: string): Promise<string[]> {
    if (this.driver === "mongodb") return [];
    let res: any;
    switch (this.driver) {
      case "sqlite":
        res = await this.exec(`PRAGMA foreign_key_list(${this.qt(table)})`);
        return (res.rows || []).map((r: any) =>
          JSON.stringify(r).toLowerCase()
        );
      case "postgres":
        res = await this.exec(
          `SELECT constraint_name FROM information_schema.table_constraints WHERE table_name=$1 AND constraint_type='FOREIGN KEY'`,
          [table]
        );
        return (res.rows || []).map((r: any) =>
          String(r.constraint_name).toLowerCase()
        );
      case "mysql":
        res = await this.exec(
          `SELECT constraint_name FROM information_schema.table_constraints WHERE table_schema=DATABASE() AND table_name=? AND constraint_type='FOREIGN KEY'`,
          [table]
        );
        return (res.rows || []).map((r: any) =>
          String(r.constraint_name).toLowerCase()
        );
    }
    return [];
  }
}