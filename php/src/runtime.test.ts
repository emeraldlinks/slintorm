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
$cara = $orm->DB->User->create(['name' => 'Cara', 'email' => 'cara@example.com']);
$nodeUpdated = $orm->DB->User->update(['name' => 'Ada Lovelace'], ['email' => 'ada-new@example.com']);
$nodeDeleted = $orm->DB->User->delete(['name' => 'Cara']);
$emptyFilterMsg = '';
try { $orm->DB->User->update([], ['name' => 'x']); } catch (Throwable $e) { $emptyFilterMsg = $e->getMessage(); }
$emptyDeleteMsg = '';
try { $orm->DB->User->delete([]); } catch (Throwable $e) { $emptyDeleteMsg = $e->getMessage(); }
echo json_encode([
  'created' => $created,
  'found' => $found,
  'listed' => $listed,
  'count' => $count,
  'updated' => $updated,
  'after' => $after,
  'deleted' => $deleted,
  'final' => $final,
  'nodeUpdated' => $nodeUpdated,
  'nodeDeleted' => $nodeDeleted,
  'emptyFilterMsg' => $emptyFilterMsg,
  'emptyDeleteMsg' => $emptyDeleteMsg,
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

it('supports Node-style update(where, data) and delete(filter)', () => {
  const result = runPhp();
  const nodeUpdated = result.nodeUpdated as Record<string, unknown>;
  assert(nodeUpdated !== null && typeof nodeUpdated === 'object', 'update(where, data) returns the updated record');
  assert(nodeUpdated.email === 'ada-new@example.com', 'node-style update applies the partial');
  assert(nodeUpdated.name === 'Ada Lovelace', 'node-style update keeps untouched fields');
  assert(result.nodeDeleted === 1, 'delete(filter) returns the affected row count');
  assert(result.final === 1, 'delete(filter) removed only the matching row');
  assert(String(result.emptyFilterMsg).includes('where'), 'empty update filter throws');
  assert(String(result.emptyDeleteMsg).includes('empty'), 'empty delete filter throws');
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

it('registers multiple typed models through object config', () => {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-multi-model-'));
  const multiSchema = {
    User: {
      primaryKey: 'id',
      fields: {
        id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
        name: { type: 'string', originalType: 'string', optional: false, meta: {} },
      },
    },
    Post: {
      primaryKey: 'id',
      fields: {
        id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
        title: { type: 'string', originalType: 'string', optional: false, meta: {} },
      },
    },
  };
  const runtimeSchema = {
    User: multiSchema.User,
    Post: multiSchema.Post,
  };
  const globalSchema = {
    User: { ...multiSchema.User, table: 'user' },
    Post: { ...multiSchema.Post, table: 'posts' },
  };
  writeFileSync(join(root, 'runtime.php'), PHP_RUNTIME, 'utf-8');
  writeFileSync(join(root, 'schema.php'), `<?php\nreturn json_decode(${phpLiteral(JSON.stringify(globalSchema))}, true, 512, JSON_THROW_ON_ERROR);\n`, 'utf-8');
  const db = join(root, 'app.sqlite');
  const script = `<?php
require __DIR__ . '/runtime.php';
$orm = new \\Slintorm\\OrmManager((object)['driver' => 'sqlite', 'databaseUrl' => ${phpLiteral(db)}, 'schema' => json_decode(${phpLiteral(JSON.stringify(runtimeSchema))}, true, 512, JSON_THROW_ON_ERROR)]);
$orm->defineModel('user', 'User');
$orm->defineModel('posts', 'Post');
$orm->pdo()->exec('CREATE TABLE user (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
$orm->pdo()->exec('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)');
$user = $orm->DB->User->create(['name' => 'Ada']);
$post = $orm->DB->Post->create(['title' => 'Hello']);
echo json_encode([
  'schema' => $orm->schema(),
  'user' => $user,
  'post' => $post,
  'users' => $orm->DB->User->getAll(),
  'posts' => $orm->DB->Post->getAll(),
], JSON_THROW_ON_ERROR);
`;
  writeFileSync(join(root, 'run.php'), script, 'utf-8');
  try {
    const raw = execFileSync('php', ['-d', 'display_errors=1', '-d', 'error_reporting=E_ALL', join(root, 'run.php')], { encoding: 'utf-8' });
    const result = JSON.parse(raw) as Record<string, unknown>;
    const schemaResult = result.schema as Record<string, Record<string, unknown>>;
    assert(schemaResult.User.table === 'user', 'User table assigned from defineModel');
    assert(schemaResult.Post.table === 'posts', 'Post table assigned from defineModel');
    assert((result.user as Record<string, unknown>).name === 'Ada', 'User CRUD');
    assert((result.post as Record<string, unknown>).title === 'Hello', 'Post CRUD');
    assert((result.users as Array<Record<string, unknown>>).length === 1, 'User listing');
    assert((result.posts as Array<Record<string, unknown>>).length === 1, 'Post listing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
