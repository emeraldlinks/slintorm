import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import type { PhpPluginOutput, VeskPlugin } from '@vesk/types';
import { PHP_RUNTIME } from './runtime.js';

export interface SlintormPhpOptions {
  /** Directory containing `schema/generated.json`. Defaults to SlintORM's `dir` or `src`. */
  dir?: string;
  /** Explicit schema JSON path, relative to the project root or absolute. */
  schema?: string;
  /** Explicit migrations directory, relative to the project root or absolute. */
  migrations?: string;
  /** Driver override used for preflight diagnostics. Runtime still honors DSN/env config. */
  driver?: 'sqlite' | 'postgres' | 'mysql' | 'mongodb' | 'postgrest';
  /** Strict model validation. Defaults to true. Reserved for generated metadata. */
  strict?: boolean;
  /** Allow the build to continue when no generated schema exists. Defaults to false. */
  allowMissingSchema?: boolean;
}

interface SlintormProjectConfig {
  dir?: string;
  driver?: string;
  databaseUrl?: string;
  [key: string]: unknown;
}

const CONFIG_FILES = ['slintorm.config.js', 'slintorm.config.mjs', 'slintorm.config.cjs'];

async function readSlintormConfig(projectRoot: string): Promise<SlintormProjectConfig> {
  const pkgFile = join(projectRoot, 'package.json');
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8')) as { slintorm?: unknown };
      if (pkg.slintorm && typeof pkg.slintorm === 'object' && !Array.isArray(pkg.slintorm)) {
        return pkg.slintorm as SlintormProjectConfig;
      }
    } catch {
      // A malformed package.json is reported elsewhere by the package manager.
    }
  }
  for (const name of CONFIG_FILES) {
    const file = join(projectRoot, name);
    if (!existsSync(file)) continue;
    try {
      const mod = await import(pathToFileURL(file).href) as { default?: unknown };
      if (mod.default && typeof mod.default === 'object' && !Array.isArray(mod.default)) {
        return mod.default as SlintormProjectConfig;
      }
    } catch {
      // Ignore config files that need a transpiler or have side effects at import.
    }
  }
  return {};
}

function phpString(value: string): string {
  let out = "'";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') out += '\\\\';
    else if (ch === "'") out += "\\'";
    else out += ch;
  }
  return out + "'";
}

function resolveFrom(projectRoot: string, value: string): string {
  return resolve(projectRoot, value);
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || (value.length > 2 && value[1] === ':' && (value[2] === '/' || value[2] === '\\'));
}

function looksLikeSqliteFile(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.sqlite3');
}

function defaultSqlitePath(options: SlintormPhpOptions, config: SlintormProjectConfig): string | null {
  const driver = typeof config.driver === 'string' && config.driver ? config.driver : options.driver;
  const url = typeof config.databaseUrl === 'string' ? config.databaseUrl.trim() : '';
  const lower = url.toLowerCase();
  const isSqlite = driver === 'sqlite' || lower.startsWith('sqlite:') || looksLikeSqliteFile(url);
  if (!isSqlite) return null;
  const path = lower.startsWith('sqlite:') ? url.slice('sqlite:'.length) || 'database.sqlite' : (url !== '' && !url.includes('://') ? url : 'database.sqlite');
  return isAbsolutePath(path) ? null : path;
}

function resolveSchemaPath(projectRoot: string, options: SlintormPhpOptions, config: SlintormProjectConfig): { path: string; exists: boolean } {
  const explicit = options.schema;
  if (explicit) {
    const path = resolveFrom(projectRoot, explicit);
    return { path, exists: existsSync(path) };
  }
  const dir = options.dir || (typeof config.dir === 'string' && config.dir ? config.dir : 'src');
  const candidate = join(projectRoot, dir, 'schema', 'generated.json');
  if (existsSync(candidate)) return { path: candidate, exists: true };
  const fallback = join(projectRoot, 'src', 'schema', 'generated.json');
  return { path: fallback, exists: existsSync(fallback) };
}

function loadSchema(path: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('schema JSON must contain an object of models.');
    }
    return value as Record<string, unknown>;
  } catch (err) {
    throw new Error(`cannot read generated schema at ${path}: ${(err as Error).message}`);
  }
}

/**
 * Vesk plugin that emits a native PHP SlintORM runtime and maps `slintorm`
 * imports in PHP API routes onto it.
 */
export function slintormPhp(options: SlintormPhpOptions = {}): VeskPlugin {
  return {
    name: 'slintorm-php',
    async php(ctx): Promise<PhpPluginOutput> {
      const projectRoot = ctx.projectRoot;
      const projectConfig = await readSlintormConfig(projectRoot);
      const resolvedSchema = resolveSchemaPath(projectRoot, options, projectConfig);
      if (!resolvedSchema.exists) {
        if (options.allowMissingSchema) {
          return { modules: moduleMap(), files: {}, extensions: [] };
        }
        throw new Error(
          `no generated schema found at ${resolvedSchema.path}. Run "npx slintorm generate" before building for PHP.`,
        );
      }
      const schema = loadSchema(resolvedSchema.path);
      const schemaJson = JSON.stringify(schema);
      const schemaPhp = [
        '<?php',
        'declare(strict_types=1);',
        '// @vesk-generated by slintorm-php. Do not edit.',
        `return json_decode(${phpString(schemaJson)}, true, 512, JSON_THROW_ON_ERROR);`,
        '',
      ].join('\n');
      const sqlitePath = defaultSqlitePath(options, projectConfig);
      const bootstrapPhp = [
        '<?php',
        'declare(strict_types=1);',
        '// @vesk-generated by slintorm-php. Do not edit.',
        "require_once __DIR__ . '/runtime.php';",
        ...(sqlitePath === null ? [] : [
          "$slintormDriver = getenv('DB_DRIVER');",
          "$slintormSqliteDriver = $slintormDriver === false",
          "    || trim((string)$slintormDriver) === ''",
          "    || str_starts_with(strtolower(trim((string)$slintormDriver)), 'sqlite');",
          "if ($slintormSqliteDriver && getenv('DATABASE_URL') === false",
          "    && getenv('VESK_DB_DSN') === false && getenv('VESK_SQLITE_PATH') === false",
          "    && getenv('SLINTORM_SQLITE_PATH') === false) {",
          `  putenv(${phpString(`DATABASE_URL=sqlite:${sqlitePath}`)});`,
          '}',
        ]),
        '',
      ].join('\n');
      return {
        modules: moduleMap(),
        files: {
          'vesk/slintorm/runtime.php': PHP_RUNTIME,
          'vesk/slintorm/schema.php': schemaPhp,
          'vesk/slintorm/bootstrap.php': bootstrapPhp,
        },
        extensions: ['vesk/slintorm/bootstrap.php'],
      };
    },
  };
}

function moduleMap(): PhpPluginOutput['modules'] {
  const binding = {
    default: '\\Slintorm\\OrmManager',
    named: {
      ORMManager: '\\Slintorm\\OrmManager',
      OrmManager: '\\Slintorm\\OrmManager',
      createORM: '\\Slintorm\\createORM',
      db: '\\Slintorm\\db',
      schema: '\\Slintorm\\schema',
      Validator: '\\Slintorm\\Validator',
      ValidationError: '\\Slintorm\\ValidationError',
      hashPassword: '\\Slintorm\\slintorm_hash_password',
      verifyPassword: '\\Slintorm\\slintorm_verify_password',
      encryptField: '\\Slintorm\\slintorm_encrypt_field_full',
      decryptField: '\\Slintorm\\slintorm_decrypt_field_full',
      deriveEncryptionKey: '\\Slintorm\\slintorm_derive_encryption_key',
    },
    namespace: {
      ORMManager: '\\Slintorm\\OrmManager',
      OrmManager: '\\Slintorm\\OrmManager',
      createORM: '\\Slintorm\\createORM',
      db: '\\Slintorm\\db',
      schema: '\\Slintorm\\schema',
      Validator: '\\Slintorm\\Validator',
      ValidationError: '\\Slintorm\\ValidationError',
      hashPassword: '\\Slintorm\\slintorm_hash_password',
      verifyPassword: '\\Slintorm\\slintorm_verify_password',
      encryptField: '\\Slintorm\\slintorm_encrypt_field_full',
      decryptField: '\\Slintorm\\slintorm_decrypt_field_full',
      deriveEncryptionKey: '\\Slintorm\\slintorm_derive_encryption_key',
    },
  };
  return {
    slintorm: binding,
    'slintorm/php': binding,
  };
}

export const SLINTORM_PHP_RUNTIME = PHP_RUNTIME;
