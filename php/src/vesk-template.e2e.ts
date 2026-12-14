import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const veskRoot = process.env.VESK_REPO || resolve(packageRoot, '../../vesk');
const slintRoot = process.env.SLINT_REPO || resolve(packageRoot, '..');
const phpBin = process.env.PHP_BIN || 'php';
const generator = join(veskRoot, 'packages', 'create-vesk', 'src', 'index.js');
const veskCli = join(veskRoot, 'packages', 'cli', 'dist', 'cli.js');
const slintCli = join(slintRoot, 'dist', 'src', 'bin', 'cli.js');

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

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
    try {
      return await fetch(url);
    } catch (error) {
      last = error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    }
  }
  throw new Error(`server did not become ready: ${String(last)}`);
}

async function main() {
  assert(existsSync(generator), `create-vesk not found at ${generator}; set VESK_REPO`);
  assert(existsSync(veskCli), `Vesk CLI not built at ${veskCli}; build ${veskRoot} first`);
  assert(existsSync(slintCli), `SlintORM CLI not built at ${slintCli}; build ${slintRoot} first`);

  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-template-'));
  const app = join(root, 'app');
  const generated = spawnSync(process.execPath, [generator, app, '--template', 'shared-php'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert(generated.status === 0, generated.stderr || generated.stdout);

  const nodeModules = join(app, 'node_modules');
  const veskModules = join(nodeModules, '@vesk');
  const bin = join(nodeModules, '.bin');
  mkdirSync(veskModules, { recursive: true });
  mkdirSync(bin, { recursive: true });

  for (const pkg of ['compiler', 'adapter', 'runtime', 'types', 'plugin-tailwind', 'vesk-cli']) {
    link(veskModules, pkg, join(veskRoot, 'packages', pkg));
  }
  link(nodeModules, 'slintorm', slintRoot);
  link(nodeModules, 'slintorm-php', packageRoot);

  const veskBin = join(bin, 'vesk');
  const slintBin = join(bin, 'slintorm');
  symlinkSync(veskCli, veskBin, 'file');
  symlinkSync(slintCli, slintBin, 'file');
  chmodSync(veskBin, 0o755);
  chmodSync(slintBin, 0o755);

  const build = spawnSync('npm', ['run', 'build:php'], {
    cwd: app,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH || ''}`,
      DATABASE_URL: 'sqlite:./storage/database.sqlite',
      DB_DRIVER: 'sqlite',
      VESK_DB_DSN: '',
      VESK_SQLITE_PATH: '',
      SLINTORM_SQLITE_PATH: '',
    },
  });
  assert(build.status === 0, `build:php failed\n${build.stdout}\n${build.stderr}`);

  const dist = join(app, 'dist-php');
  const database = join(dist, 'storage', 'database.sqlite');
  assert(existsSync(join(dist, 'index.php')), 'dist-php/index.php was not emitted');
  assert(existsSync(database), 'dist-php/storage/database.sqlite was not created');
  const htaccess = readFileSync(join(dist, '.htaccess'), 'utf8');
  assert(htaccess.includes('\\.(sqlite|sqlite3|db)'), '.htaccess does not deny database files');
  assert(existsSync(join(app, 'src', 'schema', 'generated.json')), 'SlintORM schema was not generated');

  const port = await freePort();
  const server = spawn(phpBin, [
    '-d', 'enable_post_data_reading=0',
    '-d', 'display_errors=1',
    '-S', `127.0.0.1:${port}`,
    '-t', dist,
    join(dist, 'index.php'),
  ], {
    cwd: app,
    env: {
      ...process.env,
      VESK_APP_DEBUG: 'true',
      DATABASE_URL: 'sqlite:./storage/database.sqlite',
      DB_DRIVER: 'sqlite',
      VESK_DB_DSN: '',
      VESK_SQLITE_PATH: '',
      SLINTORM_SQLITE_PATH: '',
    },
    stdio: 'pipe',
  });

  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += String(chunk); });

  let fatalError: Error | null = null;
  try {
    const base = `http://127.0.0.1:${port}`;
    const initial = await waitFor(`${base}/api/users`);
    assert(initial.status === 200, `GET /api/users returned ${initial.status}: ${await initial.clone().text()}`);
    const initialBody = await initial.json();
    assert(Array.isArray(initialBody), 'GET /api/users did not return an array');

    const created = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada Lovelace', email: 'ada@example.com' }),
    });
    assert(created.status === 201, `POST /api/users returned ${created.status}: ${await created.clone().text()}`);
    const user = await created.json() as { id: number; name: string };
    assert(user.name === 'Ada Lovelace', 'created user name did not round-trip');
    assert(typeof user.id === 'number', 'created user is missing an id');

    const listed = await fetch(`${base}/api/users`);
    const rows = await listed.json() as Array<{ id: number }>;
    assert(rows.some((row: { id: number }) => row.id === user.id), 'created user was not returned by SQLite');

    const invalid = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'missing-name@example.com' }),
    });
    assert(invalid.status === 400, `invalid POST should return 400, got ${invalid.status}`);

    const home = await fetch(`${base}/`);
    assert(home.status === 200, `GET / returned ${home.status}`);
    const html = await home.text();
    assert(html.includes('Shared hosting, no Node at runtime'), 'home page did not render through PHP');
    assert(!html.includes(root), 'home page leaked the absolute project path');
    assert(!html.includes('Error'), 'home page contained an error marker');
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolveExit) => server.once('exit', resolveExit));
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Temp cleanup must not hide the real assertion failure.
    }
    if (stderr.includes('Fatal error')) {
      fatalError = new Error(`PHP fatal error:\n${stderr}`);
    }
  }

  if (fatalError) throw fatalError;

  console.log('=== slintorm-php shared template ===');
  console.log('  ok generated app builds, migrates SQLite and serves CRUD through PHP');
  console.log('\n=== Results: 1 passed, 0 failed ===');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  console.log('\n=== Results: 0 passed, 1 failed ===');
  process.exit(1);
});
