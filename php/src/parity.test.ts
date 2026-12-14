import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { PHP_RUNTIME } from './runtime.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
async function it(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok ${name}`); }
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
      published: { type: 'boolean | undefined', originalType: 'boolean', optional: true, meta: {} },
    },
    relations: [
      { sourceModel: 'Post', fieldName: 'user', kind: 'manytoone', targetModel: 'User', foreignKey: 'userId' },
    ],
  },
};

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

function runtimeFiles(root: string, selectedSchema: unknown = schema): void {
  writeFileSync(join(root, 'runtime.php'), PHP_RUNTIME, 'utf-8');
  writeFileSync(join(root, 'schema.php'), `<?php\nreturn json_decode(${phpLiteral(JSON.stringify(selectedSchema))}, true, 512, JSON_THROW_ON_ERROR);\n`, 'utf-8');
}

function runPhpScript(root: string, script: string, env: NodeJS.ProcessEnv = {}): Record<string, unknown> {
  writeFileSync(join(root, 'run.php'), script, 'utf-8');
  const raw = execFileSync('php', ['-d', 'display_errors=1', '-d', 'error_reporting=E_ALL', join(root, 'run.php')], { encoding: 'utf-8', env: { ...process.env, ...env } });
  try { return JSON.parse(raw) as Record<string, unknown>; }
  catch { throw new Error(raw); }
}

function sqliteParity(): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-parity-'));
  runtimeFiles(root);
  const db = join(root, 'app.sqlite');
  const script = `<?php
require __DIR__ . '/runtime.php';
$orm = \\Slintorm\\createORM(['driver' => 'sqlite', 'databaseUrl' => ${phpLiteral(db)}]);
$pdo = $orm->pdo();
$pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, age INTEGER, deletedAt TEXT, createdAt TEXT, updatedAt TEXT)');
$pdo->exec('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, title TEXT NOT NULL, published INTEGER)');
$many = $orm->DB->User->insertMany([
  ['name' => 'Ada', 'email' => 'ada@example.com', 'age' => 36],
  ['name' => 'Bob', 'email' => 'bob@example.com', 'age' => 24],
  ['name' => 'Cara', 'email' => 'cara@example.com', 'age' => 41],
]);
$postA = $orm->DB->Post->create(['userId' => $many[0]['id'], 'title' => 'Engines', 'published' => true]);
$postB = $orm->DB->Post->create(['userId' => $many[1]['id'], 'title' => 'Punch cards', 'published' => false]);
$postC = $orm->DB->Post->create(['userId' => $many[0]['id'], 'title' => 'Notes', 'published' => true]);
$between = $orm->DB->User->query()->whereBetween('age', [30, 40])->orderBy('age')->pluck('name');
$like = $orm->DB->User->query()->whereLike('email', '%example.com')->count();
$ilike = $orm->DB->User->query()->ILike('name', 'ada')->count();
$joined = $orm->DB->User->query()->join('posts', 'users.id', '=', 'posts.userId')->orderBy('users.id')->select(['users.id AS userId', 'posts.title'])->get();
$grouped = $orm->DB->Post->query()->select(['userId', 'COUNT(*) AS total'])->groupBy('userId')->having('COUNT(*) > ?', [1])->get();
$tuple = $orm->DB->User->query()->whereColumnsIn(['name', 'age'], [['Ada', 36], ['Bob', 24]])->orderBy('id')->pluck('name');
$related = $orm->DB->User->query()->whereRelated('posts', 'title', 'Engines')->pluck('name');
$relatedTo = $orm->DB->User->query()->relatedTo('Post', 'title', 'Punch cards')->pluck('name');
$selected = $orm->DB->User->query()->select('id', 'name')->orderBy('id')->first();
$dry = $orm->DB->User->query()->where('name', 'Ada')->toSql();
$dryRun = $orm->DB->User->query()->where('name', 'Ada')->dryRun()->get();
$hinted = $orm->DB->User->query()->commentHint('parity')->dryRun()->get();
$firstPage = $orm->DB->User->query()->orderBy('id')->paginate(1, 2)->get();
$secondPage = $orm->DB->User->paginate(2, 2);
$withPosts = $orm->DB->User->query()->where('name', 'Ada')->preload('posts')->first();
$withPostsUser = $orm->DB->User->query()->where('name', 'Ada')->preload('posts.user')->first();
$withUser = $orm->DB->Post->query()->where('title', 'Engines')->preload('user')->first();
$withOne = $orm->DB->Post->withOne('user');
$withMany = $orm->DB->User->withMany('posts');
$hooked = $orm->DB->User->query()->where('name', 'Ada')->afterFind(function ($rows) {
  if (isset($rows[0])) $rows[0]['name'] = 'Ada Hooked';
  return $rows;
})->get();
$removed = $orm->DB->User->query()->removeExcluded(['id' => 7, 'name' => 'X', 'posts' => [['id' => 1, 'title' => 'T']]], ['id', 'posts.id']);
$unmasked = $orm->DB->User->query()->withoutMasking()->where('name', 'Ada')->first();
$upsertInsert = $orm->DB->User->upsert(['email' => 'dan@example.com'], ['name' => 'Dan', 'age' => 30]);
$upsertUpdate = $orm->DB->User->upsert(['email' => 'dan@example.com'], ['name' => 'Dan Smith', 'age' => 31]);
$dan = $orm->DB->User->where('email', 'dan@example.com')->first();
$firstOrCreate = $orm->DB->User->firstOrCreate(['email' => 'eve@example.com'], ['name' => 'Eve', 'age' => 22]);
$updateOrCreate = $orm->DB->User->updateOrCreate(['email' => 'eve@example.com'], ['age' => 23]);
$softDeleted = $orm->DB->User->delete($many[1]['id']);
$afterSoftDelete = $orm->DB->User->count();
$withTrashed = $orm->DB->User->count([], ['withTrashed' => true]);
$hiddenFind = $orm->DB->User->find($many[1]['id']);
$trashedFind = $orm->DB->User->find($many[1]['id'], ['withTrashed' => true]);
$beforeTx = $orm->DB->User->count();
try {
  $orm->transaction(function ($tx) use ($orm) {
    $orm->DB->User->create(['name' => 'Rollback', 'email' => 'rollback@example.com']);
    throw new Exception('rollback');
  });
} catch (Throwable $e) {
  if ($e->getMessage() !== 'rollback') throw $e;
}
$afterRollback = $orm->DB->User->count();
$committed = $orm->transaction(function ($tx) use ($orm) {
  return $orm->DB->User->create(['name' => 'Committed', 'email' => 'commit@example.com']);
});
$sumAges = $orm->DB->User->sum('age', ['name' => 'Ada']);
$avgAges = $orm->DB->User->avg('age', ['name' => 'Ada']);
$minAge = $orm->DB->User->min('age', ['name' => 'Ada']);
$maxAge = $orm->DB->User->max('age', ['name' => 'Ada']);
$distinctUserIds = $orm->DB->Post->query()->countDistinct('userId');
$updatedMany = $orm->DB->User->updateMany(['email' => 'commit@example.com'], ['age' => 50]);
$committedAge = $orm->DB->User->where('email', 'commit@example.com')->first()['age'];
$found = $orm->DB->User->findOrCreate(['email' => 'frank@example.com'], ['name' => 'Frank', 'age' => 19]);
$init = $orm->DB->User->firstOrInit(['email' => 'ghost@example.com'], ['name' => 'Ghost']);
$batchRows = 0;
$orm->DB->Post->findInBatches(null, 2, function ($rows, $page) use (&$batchRows) { $batchRows += count($rows); });
$deletedMany = $orm->DB->Post->deleteMany(['published' => 0]);
$remainingAfterDeleteMany = $orm->DB->Post->count();
$orm->DB->Post->truncate();
$afterTruncate = $orm->DB->Post->count();
$orm->DB->User->restore(['id' => $many[1]['id']]);
$restored = $orm->DB->User->find($many[1]['id']);
echo json_encode([
  'many' => count($many),
  'between' => $between,
  'like' => $like,
  'ilike' => $ilike,
  'joined' => $joined,
  'grouped' => $grouped,
  'tuple' => $tuple,
  'related' => $related,
  'relatedTo' => $relatedTo,
  'selected' => $selected,
  'dry' => $dry,
  'dryRun' => $dryRun,
  'hinted' => $hinted,
  'firstPage' => $firstPage,
  'secondPage' => $secondPage,
  'withPosts' => $withPosts,
  'withPostsUser' => $withPostsUser,
  'withUser' => $withUser,
  'withOne' => $withOne,
  'withMany' => $withMany,
  'hooked' => $hooked,
  'removed' => $removed,
  'unmasked' => $unmasked,
  'upsertInsert' => $upsertInsert,
  'upsertUpdate' => $upsertUpdate,
  'dan' => $dan,
  'firstOrCreate' => $firstOrCreate,
  'updateOrCreate' => $updateOrCreate,
  'softDeleted' => $softDeleted,
  'afterSoftDelete' => $afterSoftDelete,
  'withTrashed' => $withTrashed,
  'hiddenFind' => $hiddenFind,
  'trashedFind' => $trashedFind,
  'afterRollback' => $afterRollback,
  'beforeTx' => $beforeTx,
  'committed' => $committed,
  'sumAges' => $sumAges,
  'avgAges' => $avgAges,
  'minAge' => $minAge,
  'maxAge' => $maxAge,
  'distinctUserIds' => $distinctUserIds,
  'updatedMany' => $updatedMany,
  'committedAge' => $committedAge,
  'found' => $found,
  'init' => $init,
  'batchRows' => $batchRows,
  'deletedMany' => $deletedMany,
  'remainingAfterDeleteMany' => $remainingAfterDeleteMany,
  'afterTruncate' => $afterTruncate,
  'restored' => $restored,
], JSON_THROW_ON_ERROR);
`;
  try { return runPhpScript(root, script); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function advancedParity(): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-advanced-'));
  const advancedSchema = {
    Account: {
      primaryKey: 'id',
      table: 'accounts',
      fields: {
        id: { type: 'number | undefined', originalType: 'number', optional: true, meta: { auto: true } },
        name: { type: 'string', originalType: 'string', optional: false, meta: {} },
        email: { type: 'string | undefined', originalType: 'string', optional: true, meta: { '@email': true } },
        password: { type: 'string | undefined', originalType: 'string', optional: true, meta: { '@hash': true } },
        secret: { type: 'string | undefined', originalType: 'string', optional: true, meta: { secret: true } },
        card: { type: 'string | undefined', originalType: 'string', optional: true, meta: { mask: 'creditcard' } },
        token: { type: 'string | undefined', originalType: 'string', optional: true, meta: { random: 'hex(12)' } },
        ssn: { type: 'string | undefined', originalType: 'string', optional: true, meta: { '@encrypt': true } },
        passport: { type: 'string | undefined', originalType: 'string', optional: true, meta: { encrypt: 'auto' } },
        notes: { type: 'string | undefined', originalType: 'string', optional: true, meta: { json: true } },
        hidden: { type: 'string | undefined', originalType: 'string', optional: true, meta: { '@omitjson': true } },
        internal: { type: 'string | undefined', originalType: 'string', optional: true, meta: { omitdb: true } },
        age: { type: 'number | undefined', originalType: 'number', optional: true, meta: { '@min': 18 } },
        createdAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
        updatedAt: { type: 'string | undefined', originalType: 'string', optional: true, meta: {} },
      },
      relations: [],
    },
    Post: { primaryKey: 'id', table: 'posts', fields: { id: { type: 'number', meta: { auto: true } }, name: { type: 'string', meta: {} } }, relations: [] },
    Video: { primaryKey: 'id', table: 'videos', fields: { id: { type: 'number', meta: { auto: true } }, name: { type: 'string', meta: {} } }, relations: [] },
    Comment: {
      primaryKey: 'id',
      table: 'comments',
      fields: {
        id: { type: 'number', meta: { auto: true } },
        commentableType: { type: 'string', meta: { polymorphicType: true } },
        commentableId: { type: 'number', meta: { polymorphicId: true } },
        body: { type: 'string', meta: {} },
      },
      relations: [],
    },
  };
  runtimeFiles(root, advancedSchema);
  const db = join(root, 'advanced.sqlite');
  const archive = join(root, 'archive.sqlite');
  const script = `<?php
require __DIR__ . '/runtime.php';
$key = str_repeat('k', 32);
$orm = \\Slintorm\\createORM(['driver' => 'sqlite', 'databaseUrl' => ${phpLiteral(db)}, 'encryptionKey' => $key]);
$pdo = $orm->pdo();
$pdo->exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, password TEXT, secret TEXT, card TEXT, token TEXT, ssn TEXT, passport TEXT, notes TEXT, hidden TEXT, internal TEXT, age INTEGER, createdAt TEXT, updatedAt TEXT)');
$pdo->exec('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
$pdo->exec('CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
$pdo->exec('CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, commentableType TEXT, commentableId INTEGER, body TEXT)');
$emailErrors = null;
try {
  $orm->DB->Account->create(['name' => 'Bad', 'email' => 'not-an-email', 'age' => 12]);
} catch (\\Slintorm\\ValidationError $e) {
  $emailErrors = $e->errors;
}
$created = $orm->DB->Account->create([
  'id' => 42, 'name' => 'Ada', 'email' => 'ada@example.com', 'password' => 'hunter2',
  'secret' => 'topsecret', 'card' => '4242424242424242', 'ssn' => '123-45-6789',
  'passport' => 'P1234567', 'notes' => ['a' => 1], 'hidden' => 'select-me',
  'internal' => 'do-not-store', 'age' => 30,
]);
$row = $orm->DB->Account->find(42);
$raw = $pdo->query('SELECT * FROM accounts WHERE id = 42')->fetch();
$hashVerify = $row['password']->verify('hunter2');
$hashWrong = $row['password']->verify('wrong');
$hashJson = json_encode(['p' => $row['password']], JSON_THROW_ON_ERROR);
$ssnPlain = $row['ssn']->decrypt();
$explicitHidden = $orm->DB->Account->query()->select('id', 'hidden')->where('id', 42)->first();
$ruleErrors = $orm->DB->Account->check(
  ['email' => 'bad', 'age' => 10, 'name' => 'B', 'confirm' => 'x'],
  [
    'email' => ['required' => true, 'email' => true],
    'age' => ['min' => 18],
    'name' => ['required' => true, 'minLength' => 3],
    'confirm' => ['custom' => function ($value) { return 'custom-check'; }],
  ]
);
$validRulesOk = $orm->DB->Account->check(['name' => 'Ada', 'age' => 30], ['name' => ['required' => true, 'minLength' => 2], 'age' => ['min' => 18]]) === null;
$orm->addDatabase('archive', ['driver' => 'sqlite', 'databaseUrl' => ${phpLiteral(archive)}, 'encryptionKey' => $key]);
$archivePdo = $orm->getDatabase('archive')->pdo();
$archivePdo->exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, password TEXT, secret TEXT, card TEXT, token TEXT, ssn TEXT, passport TEXT, notes TEXT, hidden TEXT, internal TEXT, age INTEGER, createdAt TEXT, updatedAt TEXT)');
$archiveModel = $orm->DB->Account->useDb('archive');
$archiveModel->create(['id' => 7, 'name' => 'Archived', 'age' => 40]);
$archiveCount = $archiveModel->count();
$mainCount = $orm->DB->Account->count();
$orm->execOn('archive', 'UPDATE accounts SET name = ? WHERE id = ?', ['Archive2', 7]);
$archiveName = $archiveModel->find(7)['name'];
$removedDatabase = $orm->removeDatabase('archive');
$cacheQuery = $orm->DB->Account->query()->cache('accounts', 60);
$cacheBefore = count($cacheQuery->get());
$orm->DB->Account->create(['id' => 50, 'name' => 'Cached', 'age' => 20]);
$cacheHit = count($cacheQuery->get());
\\Slintorm\\QueryBuilder::clearCache();
$cacheAfter = count($cacheQuery->get());
$orm->DB->Post->create(['id' => 1, 'name' => 'P1']);
$orm->DB->Post->create(['id' => 2, 'name' => 'P2']);
$orm->DB->Post->create(['id' => 3, 'name' => 'P3']);
$batches = [];
foreach ($orm->DB->Post->query()->orderBy('id')->stream(2) as $batch) $batches[] = count($batch);
$orm->DB->Comment->create(['commentableType' => 'Post', 'commentableId' => 1, 'body' => 'post comment']);
$orm->DB->Comment->create(['commentableType' => 'Video', 'commentableId' => 1, 'body' => 'video comment']);
$morphPost = $orm->DB->Comment->morphTo();
$postComments = $orm->DB->Comment->morphMany('Post');
$videoComments = $orm->DB->Comment->morphMany('Video');
echo json_encode([
  'emailErrors' => $emailErrors,
  'createdId' => $created['id'] ?? null,
  'tokenOk' => isset($created['token']) && preg_match('/^[0-9a-f]{12}$/', (string)$created['token']) === 1,
  'internalWritten' => $raw['internal'] ?? null,
  'storedPassword' => $raw['password'] ?? null,
  'storedSecret' => $raw['secret'] ?? null,
  'storedSsn' => $raw['ssn'] ?? null,
  'storedPassport' => $raw['passport'] ?? null,
  'storedNotes' => $raw['notes'] ?? null,
  'hashVerify' => $hashVerify,
  'hashWrong' => $hashWrong,
  'hashJson' => $hashJson,
  'maskedCard' => $row['card'] ?? null,
  'notes' => $row['notes'] ?? null,
  'ssnPlain' => $ssnPlain,
  'passportPlain' => $row['passport'] ?? null,
  'hiddenPresent' => array_key_exists('hidden', $row),
  'internalPresent' => array_key_exists('internal', $row),
  'explicitHidden' => $explicitHidden['hidden'] ?? null,
  'ruleErrors' => $ruleErrors,
  'validRulesOk' => $validRulesOk,
  'archiveCount' => $archiveCount,
  'mainCount' => $mainCount,
  'archiveName' => $archiveName,
  'removedDatabase' => $removedDatabase,
  'cacheBefore' => $cacheBefore,
  'cacheHit' => $cacheHit,
  'cacheAfter' => $cacheAfter,
  'batches' => $batches,
  'morphPostName' => $morphPost['name'] ?? null,
  'postComments' => count($postComments),
  'videoComments' => count($videoComments),
], JSON_THROW_ON_ERROR);
`;
  try { return runPhpScript(root, script); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = new Socket();
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
      socket.connect(port, '127.0.0.1');
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server on ${port} did not start`);
}

async function withFakeServer(fn: (base: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-http-'));
  const port = await freePort();
  const router = `<?php
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path === '/rest/users') {
  $method = $_SERVER['REQUEST_METHOD'];
  if ($method === 'POST') {
    $body = json_decode(file_get_contents('php://input'), true);
    http_response_code(201);
    echo json_encode([array_merge(['id' => 7], $body)]);
    exit;
  }
  if ($method === 'PATCH') {
    $body = json_decode(file_get_contents('php://input'), true);
    echo json_encode([array_merge(['id' => 7], $body)]);
    exit;
  }
  if ($method === 'DELETE') { http_response_code(204); exit; }
  header('Content-Range: 0-0/1');
  echo json_encode([['id' => 1, 'name' => 'Ada', 'email' => 'ada@example.com', 'select' => $_GET['select'] ?? '']]);
  exit;
}
if ($path === '/proxy') {
  $body = json_decode(file_get_contents('php://input'), true);
  echo json_encode(['rows' => [['id' => 1, 'name' => 'Ada', 'sql' => $body['sql']]], 'changes' => 1, 'lastID' => '9']);
  exit;
}
http_response_code(404);
echo json_encode(['message' => 'not found']);
`;
  writeFileSync(join(root, 'router.php'), router, 'utf-8');
  const child = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', root, join(root, 'router.php')], { stdio: 'ignore' });
  try {
    await waitForPort(port);
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('\n=== slintorm-php parity ===');

await it('covers SQL query, relation, soft-delete and transaction parity on SQLite', () => {
  const result = sqliteParity();
  assert(result.many === 3, 'insertMany');
  assert(JSON.stringify(result.between) === JSON.stringify(['Ada']), `whereBetween: ${JSON.stringify(result.between)}`);
  assert(result.like === 3, 'whereLike');
  assert(result.ilike === 1, 'ILike');
  const joined = result.joined as Array<Record<string, unknown>>;
  assert(joined.length === 3 && joined[0].title === 'Engines', `join: ${JSON.stringify(joined)}`);
  const grouped = result.grouped as Array<Record<string, unknown>>;
  assert(grouped.length === 1 && Number(grouped[0].total) === 2, `group/having: ${JSON.stringify(grouped)}`);
  assert(JSON.stringify(result.tuple) === JSON.stringify(['Ada', 'Bob']), `whereColumnsIn: ${JSON.stringify(result.tuple)}`);
  assert(JSON.stringify(result.related) === JSON.stringify(['Ada']), `whereRelated: ${JSON.stringify(result.related)}`);
  assert(JSON.stringify(result.relatedTo) === JSON.stringify(['Bob']), `relatedTo: ${JSON.stringify(result.relatedTo)}`);
  assert(result.selected?.name === 'Ada' && result.selected?.id === 1, `variadic select: ${JSON.stringify(result.selected)}`);
  const dry = result.dry as { sql?: string; params?: unknown[] };
  assert(typeof dry.sql === 'string' && dry.params?.length === 1, 'toSql returns {sql, params}');
  assert((result.dryRun as { sql?: string }).sql === dry.sql, 'dryRun returns SQL');
  assert(String((result.hinted as { sql?: string }).sql).includes('/* parity */'), 'commentHint injected');
  assert((result.firstPage as unknown[]).length === 2, 'paginate page 1');
  assert((result.secondPage as { total: number }).total === 3, 'getPaginated total');
  const withPosts = result.withPosts as Record<string, unknown>;
  assert((withPosts.posts as unknown[]).length === 2, 'onetomany preload');
  const withPostsUser = result.withPostsUser as Record<string, unknown>;
  const nestedPosts = withPostsUser.posts as Array<Record<string, unknown>>;
  assert(nestedPosts.length === 2 && nestedPosts.every((post) => (post.user as Record<string, unknown>)?.name === 'Ada'), 'nested preload reattaches children');
  const withUser = result.withUser as Record<string, unknown>;
  assert((withUser.user as Record<string, unknown>).name === 'Ada', 'manytoone preload');
  assert((result.withOne as Record<string, unknown>).name === 'Ada', 'withOne relation');
  assert((result.withMany as unknown[]).length === 2, 'withMany relation');
  assert((result.hooked as Array<Record<string, unknown>>)[0]?.name === 'Ada Hooked', 'afterFind hook');
  assert(JSON.stringify(result.removed) === JSON.stringify({ name: 'X', posts: [{ title: 'T' }] }), `removeExcluded: ${JSON.stringify(result.removed)}`);
  assert((result.unmasked as Record<string, unknown>).name === 'Ada', 'withoutMasking');
  assert(result.upsertInsert === 'inserted' && result.upsertUpdate === 'updated', 'upsert modes');
  assert((result.dan as Record<string, unknown>).name === 'Dan Smith', 'upsert update data');
  assert((result.firstOrCreate as Record<string, unknown>).name === 'Eve', 'firstOrCreate insert');
  assert((result.updateOrCreate as Record<string, unknown>).age === 23, 'updateOrCreate update');
  assert(result.softDeleted === 1, 'soft delete update count');
  assert(result.afterSoftDelete === Number(result.beforeTx), 'soft-deleted rows hidden from count');
  assert(result.withTrashed === Number(result.afterSoftDelete) + 1, 'withTrashed count');
  assert(result.hiddenFind === null, 'soft-deleted row hidden from find');
  assert((result.trashedFind as Record<string, unknown>).deletedAt !== null, 'withTrashed find');
  assert(result.afterRollback === result.beforeTx, 'transaction rollback');
  assert((result.committed as Record<string, unknown>).id !== undefined, 'transaction commit');
  assert(result.sumAges === 36 && result.avgAges === 36, 'sum/avg aggregates');
  assert(result.minAge === 36 && result.maxAge === 36, 'min/max aggregates');
  assert(result.distinctUserIds === 2, 'countDistinct');
  assert(result.updatedMany === 1 && result.committedAge === 50, 'updateMany');
  const found = result.found as { record: Record<string, unknown>; created: boolean };
  assert(found.created === true && found.record.name === 'Frank', 'findOrCreate insert');
  assert((result.init as Record<string, unknown>).name === 'Ghost', 'firstOrInit defaults');
  assert(result.batchRows === 3, 'findInBatches visits all rows');
  assert(result.deletedMany === 1, 'deleteMany count');
  assert(result.remainingAfterDeleteMany === 2, 'deleteMany leaves rows');
  assert(result.afterTruncate === 0, 'truncate empties table');
  const restored = result.restored as Record<string, unknown>;
  assert(restored.name === 'Bob' && restored.deletedAt === null, 'restore clears soft delete');
});

await it('covers validation, security, masking, random, caching, streaming, useDb and morph parity', () => {
  const result = advancedParity();
  const emailErrors = result.emailErrors as Record<string, string> | null;
  assert(emailErrors?.email === 'must be a valid email address', `email annotation: ${JSON.stringify(emailErrors)}`);
  assert(emailErrors?.age === 'must be at least 18', `min annotation: ${JSON.stringify(emailErrors)}`);
  assert(result.createdId === 42, 'explicit primary key create');
  assert(result.tokenOk === true, 'random token generated');
  assert(result.internalWritten === null, 'omitdb field skipped on write');
  assert(String(result.storedPassword).startsWith('pbkdf2$600000$'), 'hash stored as PBKDF2');
  assert(String(result.storedSecret).startsWith('pbkdf2$600000$'), 'secret stored hashed');
  assert(String(result.storedSsn).startsWith('aes256gcmv2$'), 'encrypt stores AES-256-GCM');
  assert(String(result.storedPassport).startsWith('aes256gcmv2$'), 'auto encrypt stores AES-256-GCM');
  assert(result.storedNotes === '{"a":1}', 'json annotation encodes on write');
  assert(result.hashVerify === true && result.hashWrong === false, 'HashField::verify');
  assert(String(result.hashJson).startsWith('{"p":"pbkdf2$600000$'), 'HashField serializes as string');
  assert(result.maskedCard === '****-****-****-4242', `creditcard mask: ${String(result.maskedCard)}`);
  assert(JSON.stringify(result.notes) === JSON.stringify({ a: 1 }), 'json annotation decodes on read');
  assert(result.ssnPlain === '123-45-6789', 'EncryptedField::decrypt');
  assert(result.passportPlain === 'P1234567', 'auto encrypt decrypts on read');
  assert(result.hiddenPresent === false, 'omitjson field stripped');
  assert(result.internalPresent === false, 'omitdb field stripped');
  assert(result.explicitHidden === 'select-me', 'omitjson field returned when explicitly selected');
  const ruleErrors = result.ruleErrors as Record<string, string> | null;
  assert(ruleErrors?.email === 'email must be a valid email', 'check email rule');
  assert(ruleErrors?.age === 'age must be at least 18', 'check min rule');
  assert(ruleErrors?.name === 'name must be at least 3 characters', 'check minLength rule');
  assert(ruleErrors?.confirm === 'custom-check', 'check custom rule');
  assert(result.validRulesOk === true, 'check returns null for valid data');
  assert(result.archiveCount === 1 && result.mainCount === 1, 'useDb targets a separate database');
  assert(result.archiveName === 'Archive2' && result.removedDatabase === true, 'execOn and removeDatabase');
  assert(result.cacheBefore === 1 && result.cacheHit === 1 && result.cacheAfter === 2, 'cache hit then clearCache');
  assert(JSON.stringify(result.batches) === JSON.stringify([2, 1]), `stream batches: ${JSON.stringify(result.batches)}`);
  assert(result.morphPostName === 'P1', `morphTo: ${String(result.morphPostName)}`);
  assert(result.postComments === 1 && result.videoComments === 1, 'morphMany filters by type');
});

await it('runs PostgREST queries through the native PHP transport', async () => {
  await withFakeServer(async (base) => {
    const root = mkdtempSync(join(tmpdir(), 'slintorm-php-postgrest-'));
    runtimeFiles(root);
    const script = `<?php
require __DIR__ . '/runtime.php';
$orm = \\Slintorm\\createORM(['driver' => 'postgrest', 'postgrestUrl' => ${phpLiteral(base + '/rest')}, 'postgrestKey' => 'secret']);
$rows = $orm->DB->User->all();
$created = $orm->DB->User->create(['name' => 'Grace', 'email' => 'grace@example.com']);
$updated = $orm->DB->User->update(['id' => 7, 'name' => 'Grace Hopper']);
$count = $orm->DB->User->count();
$nested = $orm->DB->User->query()->preload('posts.user')->get();
echo json_encode(['rows' => $rows, 'created' => $created, 'updated' => $updated, 'count' => $count, 'nested' => $nested], JSON_THROW_ON_ERROR);
`;
    try {
      const result = runPhpScript(root, script);
      assert((result.rows as unknown[]).length === 1, 'PostgREST select');
      assert((result.created as Record<string, unknown>).id === 7, 'PostgREST insert');
      assert(result.updated === 1, 'PostgREST update');
      assert(result.count === 1, `PostgREST count: ${String(result.count)}`);
      const nestedSelect = String((result.nested as Array<Record<string, unknown>>)[0]?.select ?? '');
      assert(nestedSelect.includes('posts(*,user(*))'), `PostgREST nested embeds: ${nestedSelect}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

await it('runs SQL through the native PHP proxy transport', async () => {
  await withFakeServer(async (base) => {
    const root = mkdtempSync(join(tmpdir(), 'slintorm-php-proxy-'));
    runtimeFiles(root);
    const script = `<?php
require __DIR__ . '/runtime.php';
$orm = \\Slintorm\\createORM(['driver' => 'sqlite', 'proxyUrl' => ${phpLiteral(base + '/proxy')}, 'proxyToken' => 'token']);
$rows = $orm->DB->User->where('id', 1)->get();
$created = $orm->DB->User->create(['name' => 'Proxy']);
echo json_encode(['rows' => $rows, 'created' => $created], JSON_THROW_ON_ERROR);
`;
    try {
      const result = runPhpScript(root, script);
      assert((result.rows as Array<Record<string, unknown>>)[0].sql.includes('SELECT'), 'proxy select SQL');
      assert((result.created as Record<string, unknown>).id === 9, 'proxy lastInsertId');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

await it('reports a clear error when ext-mongodb is unavailable', () => {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-mongo-'));
  runtimeFiles(root);
  const script = `<?php
require __DIR__ . '/runtime.php';
$orm = \\Slintorm\\createORM(['driver' => 'mongodb', 'databaseUrl' => 'mongodb://127.0.0.1/test']);
try { $orm->mongo(); echo json_encode(['ok' => true]); }
catch (Throwable $e) { echo json_encode(['ok' => false, 'message' => $e->getMessage()]); }
`;
  try {
    const result = runPhpScript(root, script);
    if (result.ok === true) {
      console.log('    (ext-mongodb is installed; driver construction succeeded)');
    } else {
      assert(String(result.message).includes('ext-mongodb'), 'MongoDB extension guidance');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
