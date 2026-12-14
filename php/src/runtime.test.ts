import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PHP_RUNTIME } from './runtime.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
function it(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ok ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n    ${(e as Error).message}`); }
}

const schema = {
  User: {
    primaryKey: 'id',
    table: 'users',
    fields: {
      id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
      name: { type: 'string', originalType: 'string', optional: false, meta: {} },
      email: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
      meta: { type: 'json | undefined', originalType: 'json', optional: true, meta: { '@json': true } },
      createdAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
      updatedAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
    },
  },
};

function runPhp(): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-run-'));
  writeFileSync(join(root, 'runtime.php'), PHP_RUNTIME, 'utf-8');
  writeFileSync(join(root, 'schema.php'), `<?php\nreturn json_decode(${phpLiteral(JSON.stringify(schema))}, true, 512, JSON_THROW_ON_ERROR);\n`, 'utf-8');
  const db = join(root, 'app.sqlite');
  const script = `<?php
require __DIR__ . '/runtime.php';
$orm = \\Slintorm\\createORM(['driver' => 'sqlite', 'databaseUrl' => ${phpLiteral(db)}]);
$orm->pdo()->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, meta TEXT, createdAt TEXT, updatedAt TEXT)');
$created = $orm->DB->User->create(['name' => 'Ada', 'email' => 'ada@example.com', 'meta' => ['role' => 'admin']]);
$found = $orm->DB->User->find($created['id']);
$bob = $orm->DB->User->create(['name' => 'Bob', 'email' => 'bob@example.com']);
$listed = $orm->DB->User->where('name', 'Ada')->get();
$count = $orm->DB->User->count();
$updated = $orm->DB->User->update(['id' => $created['id'], 'name' => 'Ada Lovelace']);
$after = $orm->DB->User->find($created['id']);
$deleted = $orm->DB->User->delete($bob['id']);
$final = $orm->DB->User->count();
echo json_encode([
  'created' => $created,
  'found' => $found,
  'listed' => $listed,
  'count' => $count,
  'updated' => $updated,
  'after' => $after,
  'deleted' => $deleted,
  'final' => $final,
], JSON_THROW_ON_ERROR);
`;
  writeFileSync(join(root, 'run.php'), script, 'utf-8');
  try {
    const raw = execFileSync('php', ['-d', 'display_errors=1', '-d', 'error_reporting=E_ALL', join(root, 'run.php')], { encoding: 'utf-8' });
    return JSON.parse(raw) as Record<string, unknown>;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runPhpProbe(code: string, env: Record<string, string> = {}): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-env-'));
  writeFileSync(join(root, 'runtime.php'), PHP_RUNTIME, 'utf-8');
  writeFileSync(join(root, 'schema.php'), "<?php\nreturn [];\n", 'utf-8');
  const script = `<?php
require __DIR__ . '/runtime.php';
${code}
`;
  writeFileSync(join(root, 'run.php'), script, 'utf-8');
  try {
    const raw = execFileSync('php', [join(root, 'run.php')], {
      encoding: 'utf-8',
      env: { ...process.env, DATABASE_URL: '', DB_DRIVER: '', VESK_DB_DSN: '', VESK_SQLITE_PATH: '', SLINTORM_SQLITE_PATH: '', ...env },
    });
    return JSON.parse(raw) as Record<string, unknown>;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function phpLiteral(value: string): string {
  let out = "'";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') out += '\\\\';
    else if (ch === "'") out += "\\'";
    else out += ch;
  }
  return out + "'";
}

console.log('\n=== slintorm-php runtime ===');

it('performs native SQLite CRUD through the PHP runtime', () => {
  const result = runPhp();
  const created = result.created as Record<string, unknown>;
  assert(created.name === 'Ada', 'create returns data');
  assert(typeof created.id === 'number', 'create returns generated id');
  assert((result.found as Record<string, unknown>).email === 'ada@example.com', 'find');
  assert((result.listed as Array<Record<string, unknown>>).length === 1, 'where/get');
  assert(result.count === 2, 'count before delete');
  assert(result.updated === 1, 'update row count');
  assert((result.after as Record<string, unknown>).name === 'Ada Lovelace', 'updated value');
  assert(result.deleted === 1, 'delete row count');
  assert(result.final === 1, 'count after delete');
});

it('round-trips @json fields', () => {
  const result = runPhp();
  const found = result.found as Record<string, unknown>;
  const meta = found.meta as { role?: string } | null;
  assert(meta?.role === 'admin', `json field: ${JSON.stringify(found.meta)}`);
});

it('reads DATABASE_URL and DB_DRIVER as the canonical database env', () => {
  const db = join(tmpdir(), 'slintorm-canonical.sqlite');
  const result = runPhpProbe(`
$driver = \\Slintorm\\slintorm_driver();
$dsn = \\Slintorm\\slintorm_dsn($driver);
[$user, $pass] = \\Slintorm\\slintorm_url_credentials('postgres://ada:secret@db.example.com:5433/app?sslmode=require');
echo json_encode(['driver' => $driver, 'dsn' => $dsn, 'user' => $user, 'pass' => $pass], JSON_THROW_ON_ERROR);
`, { DATABASE_URL: 'sqlite:' + db, DB_DRIVER: 'sqlite' });
  assert(result.driver === 'sqlite', `canonical driver: ${String(result.driver)}`);
  assert(result.dsn === 'sqlite:' + db, `canonical dsn: ${String(result.dsn)}`);
  assert(result.user === 'ada' && result.pass === 'secret', 'URL credentials are decoded');
});

it('normalizes URL-style DATABASE_URL values into PDO DSNs', () => {
  const result = runPhpProbe(`
$driver = \\Slintorm\\slintorm_driver();
echo json_encode(['driver' => $driver, 'dsn' => \\Slintorm\\slintorm_dsn($driver)], JSON_THROW_ON_ERROR);
`, { DATABASE_URL: 'postgres://ada:secret@db.example.com:5433/app?sslmode=require' });
  assert(result.driver === 'postgres', `postgres driver: ${String(result.driver)}`);
  assert(result.dsn === 'pgsql:host=db.example.com;port=5433;dbname=app;sslmode=require', `postgres dsn: ${String(result.dsn)}`);
});

it('keeps legacy VESK_SQLITE_PATH working as a deprecated alias', () => {
  const db = join(tmpdir(), 'slintorm-legacy.sqlite');
  const result = runPhpProbe(`
$driver = \\Slintorm\\slintorm_driver();
echo json_encode(['driver' => $driver, 'dsn' => \\Slintorm\\slintorm_dsn($driver)], JSON_THROW_ON_ERROR);
`, { VESK_SQLITE_PATH: db });
  assert(result.driver === 'sqlite', `legacy driver: ${String(result.driver)}`);
  assert(result.dsn === 'sqlite:' + db, `legacy dsn: ${String(result.dsn)}`);
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
