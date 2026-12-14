import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { slintormPhp } from './plugin.js';
import type { PhpPluginContext, PhpPluginOutput } from '@vesk/types';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
async function it(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  ok ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n    ${(e as Error).message}`); }
}

function project(schema = true) {
  const root = mkdtempSync(join(tmpdir(), 'slintorm-php-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ slintorm: { dir: 'src', driver: 'sqlite' } }), 'utf-8');
  if (schema) {
    mkdirSync(join(root, 'src', 'schema'), { recursive: true });
    writeFileSync(join(root, 'src', 'schema', 'generated.json'), JSON.stringify({
      User: {
        primaryKey: 'id',
        table: 'users',
        fields: {
          id: { type: 'number | undefined', originalType: 'number', optional: true, meta: {} },
          name: { type: 'string', originalType: 'string', optional: false, meta: {} },
        },
      },
    }), 'utf-8');
  }
  return root;
}

function context(root: string): PhpPluginContext {
  return {
    projectRoot: root,
    appDir: join(root, 'app'),
    publicDir: join(root, 'public'),
    distDir: join(root, 'dist-php'),
    config: {},
  };
}

async function output(root: string): Promise<PhpPluginOutput> {
  const plugin = slintormPhp();
  assert(typeof plugin.php === 'function', 'php contribution should be a factory');
  return await (plugin.php as (ctx: PhpPluginContext) => Promise<PhpPluginOutput>)(context(root));
}

console.log('\n=== slintorm-php plugin ===');

await it('emits runtime, schema and bootstrap files', async () => {
  const root = project();
  const out = await output(root);
  assert(!!out.modules?.slintorm, 'slintorm module map');
  assert(out.modules?.slintorm.named?.createORM === '\\Slintorm\\createORM', 'createORM mapping');
  assert(!!out.files?.['vesk/slintorm/runtime.php'], 'runtime file');
  assert(!!out.files?.['vesk/slintorm/schema.php'], 'schema file');
  assert(!!out.files?.['vesk/slintorm/bootstrap.php'], 'bootstrap file');
  assert(out.extensions?.includes('vesk/slintorm/bootstrap.php') === true, 'bootstrap extension');
  assert(out.files!['vesk/slintorm/schema.php'].includes('"User"'), 'schema content');
  assert(out.files!['vesk/slintorm/runtime.php'].includes('function createORM'), 'runtime content');
  rmSync(root, { recursive: true, force: true });
});

await it('defaults PHP SQLite to the configured database path', async () => {
  const root = project();
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    slintorm: { dir: 'src', driver: 'sqlite', databaseUrl: './database.sqlite' },
  }), 'utf-8');
  const out = await output(root);
  const bootstrap = out.files!['vesk/slintorm/bootstrap.php'];
  assert(bootstrap.includes("putenv('DATABASE_URL=sqlite:./database.sqlite')"), 'canonical sqlite env default');
  assert(bootstrap.includes("$slintormSqliteDriver"), 'sqlite default must respect DB_DRIVER');
  assert(bootstrap.includes("str_starts_with(strtolower(trim((string)$slintormDriver)), 'sqlite')"), 'DB_DRIVER=sqlite should keep the default');
  rmSync(root, { recursive: true, force: true });
});

await it('does not bake build-machine absolute SQLite paths into PHP output', async () => {
  const root = project();
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    slintorm: { dir: 'src', driver: 'sqlite', databaseUrl: '/tmp/build-machine.sqlite' },
  }), 'utf-8');
  const out = await output(root);
  const bootstrap = out.files!['vesk/slintorm/bootstrap.php'];
  assert(!bootstrap.includes('build-machine.sqlite'), 'absolute sqlite path must not be embedded');
  assert(!bootstrap.includes("putenv('DATABASE_URL="), 'no sqlite env default for absolute paths');

  writeFileSync(join(root, 'package.json'), JSON.stringify({
    slintorm: { dir: 'src', driver: 'sqlite', databaseUrl: 'sqlite:/tmp/build-machine.sqlite' },
  }), 'utf-8');
  const prefixed = await output(root);
  const prefixedBootstrap = prefixed.files!['vesk/slintorm/bootstrap.php'];
  assert(!prefixedBootstrap.includes('build-machine.sqlite'), 'absolute sqlite: URL must not be embedded');
  rmSync(root, { recursive: true, force: true });
});

await it('uses SlintORM dir and supports explicit schema paths', async () => {
  const root = project();
  writeFileSync(join(root, 'custom.json'), JSON.stringify({ Post: { table: 'posts', primaryKey: 'id', fields: {} } }), 'utf-8');
  const explicit = await outputWith(root, { schema: 'custom.json' });
  assert(explicit.files!['vesk/slintorm/schema.php'].includes('"Post"'), 'explicit schema');
  rmSync(root, { recursive: true, force: true });
});

await it('fails loudly when the generated schema is missing', async () => {
  const root = project(false);
  let error: Error | null = null;
  try { await output(root); } catch (e) { error = e as Error; }
  assert(!!error, 'expected an error');
  assert(error!.message.includes('slintorm generate'), `message: ${error!.message}`);
  rmSync(root, { recursive: true, force: true });
});

async function outputWith(root: string, options: Parameters<typeof slintormPhp>[0]): Promise<PhpPluginOutput> {
  const plugin = slintormPhp(options);
  return await (plugin.php as (ctx: PhpPluginContext) => Promise<PhpPluginOutput>)(context(root));
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
