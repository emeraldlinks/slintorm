import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
let failed = 0;
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function it(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ok ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n    ${(e as Error).message}`); }
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const veskRoot = process.env.VESK_REPO || resolve(packageRoot, '../../vesk');
const slintRoot = process.env.SLINT_REPO || resolve(packageRoot, '..');
const phpBin = process.env.PHP_BIN || 'php';
const cli = join(veskRoot, 'packages', 'cli', 'dist', 'cli.js');

function link(dir: string, name: string, target: string) {
  symlinkSync(target, join(dir, name), 'dir');
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(url: string, timeoutMs = 15000): Promise<Response> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeoutMs) {
    try { return await fetch(url); }
    catch (e) { last = e; await new Promise((r) => setTimeout(r, 150)); }
  }
  throw new Error(`server did not become ready: ${String(last)}`);
}

async function runFixture(): Promise<Record<string, any>> {
  assert(existsSync(cli), `Vesk CLI not built at ${cli}; set VESK_REPO`);
  assert(existsSync(join(slintRoot, 'package.json')), `SlintORM not found at ${slintRoot}; set SLINT_REPO`);

  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-api-'));
  const app = join(root, 'app');
  const api = join(app, 'api', 'orm');
  const schemaDir = join(root, 'src', 'schema');
  const nodeModules = join(root, 'node_modules');
  const veskModules = join(nodeModules, '@vesk');
  const db = join(root, 'app.sqlite');
  mkdirSync(api, { recursive: true });
  mkdirSync(schemaDir, { recursive: true });
  mkdirSync(veskModules, { recursive: true });

  for (const pkg of ['compiler', 'adapter', 'runtime', 'types', 'php-api']) {
    link(veskModules, pkg, join(veskRoot, 'packages', pkg));
  }
  link(nodeModules, 'slintorm', slintRoot);
  link(nodeModules, 'slintorm-php', packageRoot);

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'slintorm-php-api-fixture', private: true, type: 'module' }), 'utf-8');
  writeFileSync(join(root, 'vesk.config.ts'), [
    "import { defineConfig } from '@vesk/compiler';",
    "import { slintormPhp } from 'slintorm-php';",
    'export default defineConfig({ appDir: \'./app\', outDir: \'./.vesk\', publicDir: \'./public\', plugins: [slintormPhp()] });',
  ].join('\n'), 'utf-8');
  writeFileSync(join(app, 'page.vsk'), 'component Home() {\n  <h1>API fixture</h1>\n}\n', 'utf-8');
  writeFileSync(join(schemaDir, 'generated.json'), JSON.stringify({
    User: {
      primaryKey: 'id',
      table: 'users',
      fields: {
        id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
        name: { type: 'string', originalType: 'string', optional: false, meta: {} },
        email: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
        age: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
        deletedAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: { '@softDelete': true } },
        createdAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
        updatedAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
      },
      relations: [
        { sourceModel: 'User', fieldName: 'posts', kind: 'onetomany', targetModel: 'Post', foreignKey: 'userId' },
      ],
    },
    Post: {
      primaryKey: 'id',
      table: 'posts',
      fields: {
        id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
        userId: { type: 'number', originalType: 'number', optional: false, meta: {} },
        title: { type: 'string', originalType: 'string', optional: false, meta: {} },
      },
      relations: [
        { sourceModel: 'Post', fieldName: 'user', kind: 'manytoone', targetModel: 'User', foreignKey: 'userId' },
      ],
    },
  }, null, 2), 'utf-8');
  writeFileSync(join(api, 'route.ts'), [
    '// @ts-nocheck',
    "import { VeskResponse } from '@vesk/runtime/server';",
    "import ORMManager from 'slintorm';",
    '',
    'export async function GET() {',
    '  const orm = new ORMManager();',
    "  const people = await orm.DB.User.insertMany([",
    "    { name: 'Ada', email: 'ada@example.com', age: 36 },",
    "    { name: 'Bob', email: 'bob@example.com', age: 24 },",
    "    { name: 'Cara', email: 'cara@example.com', age: 41 },",
    '  ]);',
    "  await orm.DB.Post.insertMany([",
    "    { userId: people[0].id, title: 'Engines' },",
    "    { userId: people[0].id, title: 'Notes' },",
    "    { userId: people[1].id, title: 'Punch cards' },",
    '  ]);',
    "  const created = await orm.DB.User.create({ name: 'Dan', email: 'dan@example.com', age: 30 });",
    '  const epoch = new Date(0).toISOString();',
    "  const found = await orm.DB.User.find(created.id);",
    "  const listed = await orm.DB.User.where('name', 'Ada').get();",
    '  const countBefore = await orm.DB.User.count();',
    "  const updated = await orm.DB.User.update({ id: created.id, name: 'Dan Smith' });",
    "  const after = await orm.DB.User.find(created.id);",
    "  const between = await orm.DB.User.query().whereBetween('age', [30, 40]).orderBy('age').pluck('name');",
    "  const selected = await orm.DB.User.query().select('id', 'name').orderBy('id').first();",
    "  const related = await orm.DB.User.query().whereRelated('posts', 'title', 'Engines').pluck('name');",
    "  const relatedTo = await orm.DB.User.query().relatedTo('Post', 'title', 'Punch cards').pluck('name');",
    "  const withPosts = await orm.DB.User.query().where('email', 'ada@example.com').preload('posts').get();",
    '  const firstPage = await orm.DB.User.query().orderBy(\'id\').paginate(1, 2).get();',
    '  const page = await orm.DB.User.query().getPaginated(2, 2);',
    "  const upsertInsert = await orm.DB.User.upsert({ email: 'eve@example.com' }, { name: 'Eve', age: 22 });",
    "  const upsertUpdate = await orm.DB.User.upsert({ email: 'eve@example.com' }, { name: 'Eve Adams', age: 23 });",
    '  const transaction = await orm.transaction(async () => {',
    "    return await orm.DB.User.create({ name: 'Txn', email: 'txn@example.com', age: 25 });",
    '  });',
    "  const totalAge = await orm.DB.User.sum('age');",
    "  const distinctPostOwners = await orm.DB.Post.query().countDistinct('userId');",
    "  const updatedMany = await orm.DB.User.updateMany({ email: 'txn@example.com' }, { age: 26 });",
    "  const txnAge = (await orm.DB.User.find(transaction.id)).age;",
    "  const foundOrCreated = await orm.DB.User.findOrCreate({ email: 'frank@example.com' }, { name: 'Frank', age: 19 });",
    '  const deleted = await orm.DB.User.delete(people[1].id);',
    '  const hidden = await orm.DB.User.find(people[1].id);',
    '  const trashedCount = await orm.DB.User.count([], { withTrashed: true });',
    '  const countAfter = await orm.DB.User.count();',
    '  await orm.DB.User.restore({ id: people[1].id });',
    '  const restored = await orm.DB.User.find(people[1].id);',
    '  const afterRestoreCount = await orm.DB.User.count();',
    "  const deletedPosts = await orm.DB.Post.deleteMany({ title: 'Punch cards' });",
    '  const remainingPosts = await orm.DB.Post.count();',
    '  await orm.DB.Post.truncate();',
    '  const postsAfterTruncate = await orm.DB.Post.count();',
    '  return VeskResponse.json({ created, found, listed, countBefore, updated, after, between, selected, related, relatedTo, epoch, withPosts, firstPage, page, upsertInsert, upsertUpdate, transaction, deleted, hidden, trashedCount, countAfter, totalAge, distinctPostOwners, updatedMany, txnAge, foundOrCreated, restored, afterRestoreCount, deletedPosts, remainingPosts, postsAfterTruncate });',
    '}',
  ].join('\n'), 'utf-8');
  writeFileSync(join(root, 'setup.php'), [
    '<?php',
    '$pdo = new PDO(\'sqlite:\' . $argv[1]);',
    '$pdo->exec(\'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, age INTEGER, deletedAt TEXT, createdAt TEXT, updatedAt TEXT)\');',
    '$pdo->exec(\'CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, title TEXT NOT NULL)\');',
  ].join('\n'), 'utf-8');

  execFileSync(phpBin, [join(root, 'setup.php'), db], { stdio: 'pipe' });
  execFileSync(process.execPath, [cli, 'build', '--target', 'php'], {
    cwd: root,
    env: { ...process.env, VESK_DB_DSN: `sqlite:${db}` },
    stdio: 'pipe',
  });

  const dist = join(root, 'dist-php');
  const port = await freePort();
  let output = '';
  const server = spawn(phpBin, [
    '-d', 'enable_post_data_reading=0',
    '-d', 'display_errors=stderr',
    '-d', 'log_errors=1',
    '-S', `127.0.0.1:${port}`,
    '-t', dist,
    join(dist, 'index.php'),
  ], {
    cwd: root,
    env: { ...process.env, VESK_APP_DEBUG: 'true', VESK_DB_DSN: `sqlite:${db}` },
    stdio: 'pipe',
  });
  server.stdout.on('data', (chunk) => { output += chunk.toString(); });
  server.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const withOutput = (message: string): string => output ? `${message}\nPHP output:\n${output}` : message;
  try {
    const response = await waitFor(`http://127.0.0.1:${port}/api/orm`);
    if (response.status !== 200) {
      const body = await response.text();
      await new Promise((r) => setTimeout(r, 500));
      throw new Error(withOutput(`API route returned ${response.status}: ${body}`));
    }
    const raw = await response.text();
    try { return JSON.parse(raw) as Record<string, any>; }
    catch { await new Promise((r) => setTimeout(r, 500)); throw new Error(withOutput(raw)); }
  } finally {
    server.kill('SIGTERM');
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('\n=== slintorm-php API integration ===');

await it('performs full DB operations through a Vesk PHP API route', async () => {
  const result = await runFixture();
  assert(result.created?.name === 'Dan', 'create');
  assert(typeof result.created?.id === 'number', 'create id');
  assert(result.found?.email === 'dan@example.com', 'read');
  assert(result.listed?.length === 1, 'list');
  assert(result.countBefore === 4, 'count before update');
  assert(result.updated === 1, 'update count');
  assert(result.after?.name === 'Dan Smith', 'updated value');
  assert(JSON.stringify(result.between) === JSON.stringify(['Dan Smith', 'Ada']), `whereBetween/pluck: ${JSON.stringify(result.between)}`);
  assert(result.selected?.name === 'Ada' && result.selected?.id === 1, 'variadic select');
  assert(JSON.stringify(result.related) === JSON.stringify(['Ada']), 'whereRelated');
  assert(JSON.stringify(result.relatedTo) === JSON.stringify(['Bob']), 'relatedTo');
  assert(result.epoch === '1970-01-01T00:00:00.000Z', `Date.toISOString: ${String(result.epoch)}`);
  assert(result.withPosts?.[0]?.posts?.length === 2, 'preload relation');
  assert(result.firstPage?.length === 2, 'paginate/limit');
  assert(result.page?.total === 4 && result.page?.lastPage === 2, `getPaginated: ${JSON.stringify(result.page)}`);
  assert(result.upsertInsert === 'inserted' && result.upsertUpdate === 'updated', 'upsert');
  assert(result.transaction?.name === 'Txn', 'transaction');
  assert(result.deleted === 1, 'soft delete');
  assert(result.hidden === null, 'soft-deleted row hidden');
  assert(result.countAfter === 6, 'count after soft delete');
  assert(result.trashedCount === 7, 'withTrashed count');
  assert(result.totalAge === 179, `aggregate sum: ${String(result.totalAge)}`);
  assert(result.distinctPostOwners === 2, 'countDistinct');
  assert(result.updatedMany === 1 && result.txnAge === 26, 'updateMany');
  assert(result.foundOrCreated?.created === true && result.foundOrCreated?.record?.name === 'Frank', 'findOrCreate');
  assert(result.restored?.name === 'Bob' && result.restored?.deletedAt === null, 'restore');
  assert(result.afterRestoreCount === 7, `count after restore: ${String(result.afterRestoreCount)}`);
  assert(result.deletedPosts === 1 && result.remainingPosts === 2, 'deleteMany');
  assert(result.postsAfterTruncate === 0, 'truncate');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
