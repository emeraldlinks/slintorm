# slintorm-php

Native PHP runtime for [SlintORM](https://github.com/emeraldlinks/slintorm), plus the
Vesk deployment plugin that emits it.

Build a Vesk app with `vesk build --target php` and deploy the output to ordinary
shared hosting. PHP serves pages, API routes and ORM calls at request time; Node is
only needed for the build and for schema/migration generation.

## Install

```bash
npm install slintorm slintorm-php
npm install -D @vesk/vesk-cli
```

Requirements:

- PHP 8.2 or newer
- `pdo_sqlite`, `pdo_mysql` or `pgsql` for the database you use
- Node 20+ for building and migrations

The MongoDB transport additionally needs the PHP `mongodb` extension.

## Vesk configuration

```ts
// vesk.config.ts
import { defineConfig } from '@vesk/compiler';
import { slintormPhp } from 'slintorm-php';

export default defineConfig({
  plugins: [slintormPhp()],
});
```

The plugin reads `src/schema/generated.json` and ships it with the PHP runtime.
Generate it from annotated interfaces:

```bash
npx slintorm generate
```

Example model:

```ts
/** User table */
interface User {
  // @auto
  id?: number;
  // @length:120;not null
  name: string;
  // @unique;nullable
  email?: string;
  // @json;nullable
  meta?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}
```

## Build and deploy

```bash
npx slintorm migrate             # local SQLite/MySQL/Postgres schema
vesk build --target php          # output: dist-php/
vesk deploy --target php --zip   # package dist-php as vesk-php-deploy.zip
```

The build output is self-contained PHP:

```text
dist-php/
  index.php                 front controller
  .htaccess                 Apache/cPanel rewrite rules
  vesk/                     compiled pages, API routes and manifest
  vesk/slintorm/runtime.php native ORM runtime
  vesk/slintorm/schema.php  generated model metadata
  storage/                  writable SQLite/cache directory (denied by .htaccess)
  assets/                   hashed client assets
```

Upload the **contents of `dist-php/`** to `public_html/` (or another document
root). Set the document root to `dist-php/` when the host supports it. The
included `.htaccess` routes non-file requests through `index.php` and denies
`.env`, PHP include and database files. On nginx, use the equivalent
`try_files $uri $uri/ /index.php?$query_string;` rule plus
`location ~* \.(sqlite|sqlite3|db)$ { deny all; }`.

### SQLite

SQLite is the lowest-setup shared-hosting option. When `slintorm.config.js`
selects `driver: 'sqlite'`, the plugin defaults the deployed path to the
configured `databaseUrl` (or `database.sqlite`). The Vesk shared template uses
`./storage/database.sqlite` so the file sits in the denied storage directory.
Override it when needed:

```dotenv
DATABASE_URL=sqlite:storage/database.sqlite
# DB_DRIVER=sqlite
```

The path is resolved from the deployed application root (the directory containing
`index.php`). Relative `databaseUrl` values are embedded as the runtime default;
absolute build-machine paths are ignored. For persistent production data, set an
absolute host path outside the release directory:

```dotenv
DATABASE_URL=sqlite:/var/lib/my-app/database.sqlite
```

`build:php` recreates `dist-php/storage/database.sqlite`, so a database inside
the deploy output is replaced on every build. Create the schema locally with
`npx slintorm migrate`, then upload the resulting database file to a writable
location, or create an empty writable file and run your schema migration on the
host. Never place a SQLite file in a directory that the web server serves
directly.

### MySQL / PostgreSQL

```dotenv
# MySQL
DATABASE_URL=mysql://app:secret@localhost:3306/app

# PostgreSQL
DATABASE_URL=postgres://app:secret@localhost:5432/app
```

`DB_DRIVER=mysql` / `DB_DRIVER=postgres` is optional when the URL scheme is
unambiguous. URL credentials may be used directly, or overridden with
`VESK_DB_USER` / `VESK_DB_PASS`.

Legacy aliases remain supported: `VESK_DB_DSN`, `VESK_SQLITE_PATH`,
`SLINTORM_SQLITE_PATH`, `VESK_DB_USER`, `VESK_DB_PASS`, `VESK_DB_HOST`,
`VESK_DB_PORT`, `VESK_DB_NAME`, `VESK_PG_HOST`, `VESK_PG_PORT` and
`VESK_PG_DATABASE`.

MongoDB and PostgREST use `DATABASE_URL` directly
(`mongodb://host:27017/app`, `https://project.supabase.co/rest/v1`). Legacy
`VESK_MONGO_URI`, `VESK_MONGO_DB`, `VESK_POSTGREST_URL`,
`VESK_POSTGREST_KEY` and `VESK_POSTGREST_SCHEMA` remain supported, as does
`VESK_PROXY_URL`. See the SlintORM documentation for transport-specific
behavior.

### Security keys

Keep secrets in the host's environment panel or a non-public `.env` outside the
document root. Do not commit them.

```dotenv
SLINTORM_ENCRYPTION_KEY=<base64 or password-derived key>
```

`@encrypt`, `@hash`, `@secret`, `@mask` and `@random` annotations are evaluated by
the PHP runtime. Automatic primary-key encryption keeps SlintORM's existing Node
limitation: the key is not mixed with the generated row id.

## Vesk usage

The runtime exposes the same ORM surface inside compiled Vesk API routes:

```ts
import type { VeskRequest } from '@vesk/types';
import { VeskResponse } from '@vesk/runtime/server';
import ORMManager from 'slintorm';
import type { User } from '../../src/models';

interface Models {
  [name: string]: object;
  User: User;
}

export async function GET() {
  const orm = new ORMManager<Models>();
  const users = await orm.DB.User.getAll();
  return VeskResponse.json(users);
}

export async function POST(req: VeskRequest) {
  const orm = new ORMManager<Models>();
  const body = await req.json<Partial<User>>();
  const user = await orm.DB.User.insert(body as User);
  return VeskResponse.json(user, { status: 201 });
}
```

Use `useDb()`/`execOn()` for additional SQLite files, `stream()` for large result
sets, and the standard SlintORM query builder and relationship methods. The
native runtime intentionally does not depend on Node built-ins.

## Tests

```bash
npm test
```

The suites cover the PHP runtime, plugin emission, advanced SlintORM parity and a
full Vesk route executed through PHP's built-in server. Set `VESK_REPO` and
`SLINT_REPO` when the sibling checkouts are not at `../../vesk` and `..`.

## License

MIT
