/**
 * Native PHP runtime for the SlintORM subset supported by the PHP target.
 *
 * The source is emitted verbatim into the Vesk deployment directory. It is
 * deliberately self-contained: no Composer, no Node, and no dependency on the
 * Vesk PHP API runtime. PDO is the only database dependency for SQL drivers.
 */
export const PHP_RUNTIME: string = String.raw`<?php
declare(strict_types=1);

namespace Slintorm;

use PDO;
use PDOStatement;
use PDOException;
use RuntimeException;
use Throwable;

function slintorm_project_root(): string {
  return dirname(__DIR__, 2);
}

function slintorm_env(string $key, ?string $default = null): ?string {
  static $loaded = false;
  static $env = [];
  if (!$loaded) {
    $loaded = true;
    $file = slintorm_project_root() . '/.env';
    if (is_file($file) && is_readable($file)) {
      $lines = file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [];
      foreach ($lines as $line) {
        $line = trim($line);
        if ($line === '' || str_starts_with($line, '#')) continue;
        $pos = strpos($line, '=');
        if ($pos === false) continue;
        $k = trim(substr($line, 0, $pos));
        $v = trim(substr($line, $pos + 1));
        if (strlen($v) >= 2) {
          $first = $v[0];
          $last = $v[strlen($v) - 1];
          if (($first === '"' && $last === '"') || ($first === "'" && $last === "'")) {
            $v = substr($v, 1, -1);
          }
        }
        $env[$k] = $v;
      }
    }
  }
  if (array_key_exists($key, $env)) return $env[$key];
  $value = getenv($key);
  return $value === false ? $default : (string)$value;
}

function slintorm_schema(): array {
  static $schema = null;
  if ($schema === null) {
    $file = __DIR__ . '/schema.php';
    $schema = is_file($file) ? require $file : [];
    if (!is_array($schema)) $schema = [];
  }
  return $schema;
}

function slintorm_env_first(array $keys): ?string {
  foreach ($keys as $key) {
    $value = slintorm_env($key);
    if ($value !== null && trim($value) !== '') return trim($value);
  }
  return null;
}

function slintorm_value_scheme(string $value): string {
  $colon = strpos($value, ':');
  if ($colon === false) return '';
  return strtolower(substr($value, 0, $colon));
}

function slintorm_normalize_driver(string $driver): ?string {
  $name = strtolower(trim($driver));
  if ($name === 'postgres' || $name === 'postgresql' || $name === 'pgsql' || $name === 'pg') return 'postgres';
  if ($name === 'mysql' || $name === 'mariadb') return 'mysql';
  if ($name === 'sqlite' || $name === 'sqlite3') return 'sqlite';
  if ($name === 'mongodb' || $name === 'mongo' || $name === 'mongodb+srv') return 'mongodb';
  if ($name === 'postgrest' || $name === 'rest') return 'postgrest';
  return null;
}

function slintorm_database_url(array $cfg = []): string {
  $configured = isset($cfg['databaseUrl']) ? trim((string)$cfg['databaseUrl']) : '';
  if ($configured !== '') return $configured;
  return slintorm_env_first(['DATABASE_URL', 'VESK_DB_DSN']) ?? '';
}

function slintorm_sqlite_value(string $value): ?string {
  $lower = strtolower($value);
  if (!str_starts_with($lower, 'sqlite:')) return null;
  $rest = substr($value, 7);
  if ($rest === '') return 'database.sqlite';
  if (str_starts_with($rest, ':memory:')) return ':memory:';
  if (str_starts_with($rest, '///')) return rawurldecode(substr($rest, 2));
  if (str_starts_with($rest, '//')) return rawurldecode(substr($rest, 2));
  return rawurldecode($rest);
}

function slintorm_sqlite_path(array $cfg = []): string {
  $url = slintorm_database_url($cfg);
  $path = slintorm_sqlite_value($url);
  if ($path !== null && $path !== '') return $path;
  $scheme = slintorm_value_scheme($url);
  if ($url !== '' && ($scheme === '' || $scheme === 'sqlite')) return $url;
  foreach (['VESK_SQLITE_PATH', 'SLINTORM_SQLITE_PATH'] as $key) {
    $value = slintorm_env($key);
    if ($value === null || trim($value) === '') continue;
    $path = slintorm_sqlite_value(trim($value));
    return $path !== null && $path !== '' ? $path : trim($value);
  }
  return 'database.sqlite';
}

function slintorm_url_credentials(string $url): array {
  if (!str_contains($url, '://')) return ['', ''];
  $parts = parse_url($url);
  if ($parts === false) return ['', ''];
  $user = isset($parts['user']) ? rawurldecode((string)$parts['user']) : '';
  $pass = isset($parts['pass']) ? rawurldecode((string)$parts['pass']) : '';
  return [$user, $pass];
}

function slintorm_url_database_name(string $url): string {
  if (!str_contains($url, '://')) return '';
  $parts = parse_url($url);
  if ($parts === false || !isset($parts['path'])) return '';
  return ltrim(rawurldecode((string)$parts['path']), '/');
}

function slintorm_url_to_pdo(string $driver, string $url): string {
  $parts = parse_url($url);
  if ($parts === false) return $url;
  $query = [];
  parse_str((string)($parts['query'] ?? ''), $query);
  $host = (string)($parts['host'] ?? '');
  $port = isset($parts['port']) ? (string)$parts['port'] : '';
  $name = ltrim(rawurldecode((string)($parts['path'] ?? '')), '/');
  $segments = [];
  if ($driver === 'postgres') {
    if ($host !== '') $segments[] = 'host=' . $host;
    if ($port !== '') $segments[] = 'port=' . $port;
    if ($name !== '') $segments[] = 'dbname=' . $name;
    foreach (['sslmode', 'connect_timeout', 'application_name', 'options', 'service'] as $key) {
      if (isset($query[$key]) && is_scalar($query[$key])) $segments[] = $key . '=' . (string)$query[$key];
    }
    return 'pgsql:' . implode(';', $segments);
  }
  $socket = isset($query['unix_socket']) && is_scalar($query['unix_socket']) ? (string)$query['unix_socket'] : '';
  if ($socket !== '') {
    $segments[] = 'unix_socket=' . $socket;
  } else {
    if ($host !== '') $segments[] = 'host=' . $host;
    if ($port !== '') $segments[] = 'port=' . $port;
  }
  if ($name !== '') $segments[] = 'dbname=' . $name;
  $charset = isset($query['charset']) && is_scalar($query['charset']) ? (string)$query['charset'] : 'utf8mb4';
  if ($charset !== '') $segments[] = 'charset=' . $charset;
  return 'mysql:' . implode(';', $segments);
}

function slintorm_driver(array $cfg = []): string {
  $configured = $cfg['driver'] ?? null;
  if (is_string($configured) && trim($configured) !== '') {
    return slintorm_normalize_driver($configured) ?? $configured;
  }
  $envDriver = slintorm_env_first(['DB_DRIVER']);
  if ($envDriver !== null) {
    $normalized = slintorm_normalize_driver($envDriver);
    if ($normalized === null) {
      throw new RuntimeException('SlintORM PHP: unsupported DB_DRIVER "' . $envDriver . '".');
    }
    return $normalized;
  }
  $scheme = slintorm_value_scheme(slintorm_database_url($cfg));
  if ($scheme !== '') {
    $normalized = slintorm_normalize_driver($scheme);
    if ($normalized === null && ($scheme === 'http' || $scheme === 'https')) $normalized = 'postgrest';
    if ($normalized !== null) return $normalized;
  }
  if (slintorm_env('VESK_MONGO_URI') !== null) return 'mongodb';
  if (slintorm_env('VESK_POSTGREST_URL') !== null) return 'postgrest';
  if (slintorm_env_first(['VESK_SQLITE_PATH', 'SLINTORM_SQLITE_PATH']) !== null) return 'sqlite';
  return 'mysql';
}

function slintorm_dsn(string $driver, array $cfg = []): string {
  if ($driver === 'sqlite') {
    $path = slintorm_sqlite_path($cfg);
    if (str_starts_with(strtolower($path), 'sqlite:')) $path = slintorm_sqlite_value($path) ?? $path;
    if ($path === ':memory:') return 'sqlite::memory:';
    if (!str_starts_with($path, '/') && !str_starts_with($path, ':')) $path = slintorm_project_root() . '/' . $path;
    return 'sqlite:' . $path;
  }
  $url = slintorm_database_url($cfg);
  if ($url !== '') {
    $scheme = slintorm_value_scheme($url);
    if (str_contains($url, '://')) {
      if ($driver === 'postgres' || $driver === 'mysql') return slintorm_url_to_pdo($driver, $url);
    } elseif ($scheme === 'pgsql' || $scheme === 'postgres' || $scheme === 'postgresql') {
      return $url;
    } elseif ($scheme === 'mysql' || $scheme === 'mariadb') {
      return $scheme === 'mariadb' ? 'mysql:' . substr($url, strpos($url, ':') + 1) : $url;
    } elseif (!str_contains($url, ':') && ($driver === 'postgres' || $driver === 'mysql')) {
      return ($driver === 'postgres' ? 'pgsql:' : 'mysql:') . $url;
    }
  }
  if ($driver === 'postgres') {
    $host = slintorm_env('VESK_PG_HOST', '127.0.0.1') ?? '127.0.0.1';
    $port = slintorm_env('VESK_PG_PORT', '5432') ?? '5432';
    $name = slintorm_env('VESK_PG_DATABASE', 'vesk') ?? 'vesk';
    return 'pgsql:host=' . $host . ';port=' . $port . ';dbname=' . $name;
  }
  $host = slintorm_env('VESK_DB_HOST', '127.0.0.1') ?? '127.0.0.1';
  $port = slintorm_env('VESK_DB_PORT', '3306') ?? '3306';
  $name = slintorm_env('VESK_DB_NAME', 'vesk') ?? 'vesk';
  return 'mysql:host=' . $host . ';port=' . $port . ';dbname=' . $name . ';charset=utf8mb4';
}

function slintorm_quote_ident(string $name, string $driver): string {
  if ($name === '*') return '*';
  $quote = $driver === 'mysql' ? chr(96) : '"';
  $parts = explode('.', $name);
  $out = [];
  foreach ($parts as $part) {
    if ($part === '*') { $out[] = '*'; continue; }
    $clean = str_replace($quote, $quote . $quote, $part);
    $out[] = $quote . $clean . $quote;
  }
  return implode('.', $out);
}

function slintorm_placeholders(array $values): string {
  return implode(', ', array_fill(0, count($values), '?'));
}

function slintorm_model_meta(string $name): array {
  $schema = slintorm_schema();
  if (isset($schema[$name]) && is_array($schema[$name])) return $schema[$name];
  $lower = strtolower($name);
  foreach ($schema as $model => $meta) {
    if (!is_array($meta)) continue;
    if (strtolower((string)$model) === $lower) return $meta;
    $table = $meta['table'] ?? null;
    if (is_string($table) && strtolower($table) === $lower) return $meta;
  }
  return [];
}

function slintorm_model_table(string $name, array $meta): string {
  $table = $meta['table'] ?? null;
  return is_string($table) && $table !== '' ? $table : strtolower($name);
}

function slintorm_model_fields(array $meta): array {
  $fields = $meta['fields'] ?? [];
  return is_array($fields) ? $fields : [];
}

function slintorm_primary_key(array $meta): string {
  $pk = $meta['primaryKey'] ?? null;
  return is_string($pk) && $pk !== '' ? $pk : 'id';
}

function slintorm_soft_delete_field(array $meta): ?string {
  foreach (slintorm_model_fields($meta) as $name => $field) {
    if (!is_array($field)) continue;
    $fieldMeta = is_array($field['meta'] ?? null) ? $field['meta'] : [];
    if (!empty($fieldMeta['softDelete']) || !empty($fieldMeta['@softDelete'])) return (string)$name;
  }
  return null;
}

function slintorm_relations(array $meta): array {
  $relations = $meta['relations'] ?? [];
  return is_array($relations) ? $relations : [];
}

function slintorm_relation(array $meta, string $path): ?array {
  $parts = explode('.', $path);
  $current = $meta;
  $relation = null;
  foreach ($parts as $part) {
    $relation = null;
    foreach (slintorm_relations($current) as $candidate) {
      if (!is_array($candidate)) continue;
      if (($candidate['fieldName'] ?? null) === $part) { $relation = $candidate; break; }
    }
    if ($relation === null) return null;
    $current = slintorm_model_meta((string)($relation['targetModel'] ?? ''));
  }
  return $relation;
}

function slintorm_is_identifier(string $value): bool {
  if ($value === '') return false;
  $first = $value[0];
  if (!(($first >= 'a' && $first <= 'z') || ($first >= 'A' && $first <= 'Z') || $first === '_')) return false;
  $length = strlen($value);
  for ($i = 1; $i < $length; $i++) {
    $c = $value[$i];
    if (!(($c >= 'a' && $c <= 'z') || ($c >= 'A' && $c <= 'Z') || ($c >= '0' && $c <= '9') || $c === '_')) return false;
  }
  return true;
}

function slintorm_operator(string $operator): string {
  $op = strtoupper(trim($operator));
  $allowed = ['=', '!=', '<>', '>', '>=', '<', '<=', 'LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE', 'IS', 'IS NOT', 'IN', 'NOT IN', 'BETWEEN', 'NOT BETWEEN'];
  if (!in_array($op, $allowed, true)) throw new RuntimeException('Slintorm: unsupported operator "' . $operator . '".');
  return $op;
}

function slintorm_now(): string {
  return gmdate('Y-m-d H:i:s');
}

function slintorm_json_encode(mixed $value): string {
  return json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
}

function slintorm_json_decode(string $value): mixed {
  return json_decode($value, true, 512, JSON_THROW_ON_ERROR);
}

function slintorm_normalize_value(mixed $value): mixed {
  if ($value instanceof \DateTimeInterface) return $value->format('Y-m-d H:i:s');
  if (is_object($value)) return slintorm_json_encode($value);
  if (is_array($value)) return slintorm_json_encode($value);
  return $value;
}

function slintorm_data(mixed $data): array {
  if (is_array($data)) return $data;
  if ($data instanceof \ArrayObject) return $data->getArrayCopy();
  if ($data instanceof \Traversable) return iterator_to_array($data);
  if (is_object($data)) return get_object_vars($data);
  return [];
}

function slintorm_meta_value(array $meta, string $bare): mixed {
  if (array_key_exists($bare, $meta)) return $meta[$bare];
  $at = '@' . $bare;
  return array_key_exists($at, $meta) ? $meta[$at] : null;
}

function slintorm_meta_has(array $meta, string $bare): bool {
  return !empty($meta[$bare]) || !empty($meta['@' . $bare]);
}

function slintorm_field_meta(array $meta, string $name): array {
  $fields = slintorm_model_fields($meta);
  $field = $fields[$name] ?? null;
  if (!is_array($field)) return [];
  return is_array($field['meta'] ?? null) ? $field['meta'] : [];
}

final class ValidationError extends RuntimeException {
  public array $errors;
  public function __construct(array $errors) {
    $this->errors = $errors;
    parent::__construct('Validation failed: ' . implode('; ', array_values($errors)));
  }
}

function slintorm_validate_field_value(mixed $value, string $fieldName, array $meta): ?string {
  if ($value !== null && is_object($value)) return null;
  $rules = [];
  $annotations = [
    'email' => 'email', 'url' => 'url', 'uuid' => 'uuid', 'phone' => 'phone',
    'min' => 'min', 'max' => 'max', 'minLength' => 'minLength',
    'maxLength' => 'maxLength', 'pattern' => 'pattern',
  ];
  foreach ($annotations as $annotation => $key) {
    $configured = slintorm_meta_value($meta, $annotation);
    if ($configured !== null) $rules[$key] = (string)$configured;
  }
  if (!$rules) return null;
  foreach ($rules as $key => $param) {
    if ($key === 'email') {
      if (is_string($value) && filter_var($value, FILTER_VALIDATE_EMAIL) === false) return 'must be a valid email address';
    } elseif ($key === 'url') {
      if (is_string($value) && preg_match('~^https?://.+~i', $value) !== 1) return 'must be a valid URL (http/https)';
    } elseif ($key === 'uuid') {
      if (is_string($value) && preg_match('~^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$~i', $value) !== 1) return 'must be a valid UUID v4';
    } elseif ($key === 'phone') {
      if (is_string($value)) {
        $digits = preg_replace('~\D~', '', $value) ?? '';
        $length = strlen($digits);
        if ($length < 7 || $length > 15) return 'must be a valid phone number (7-15 digits)';
      }
    } elseif ($key === 'min' || $key === 'max') {
      if ($value !== null && is_numeric($param)) {
        $limit = (float)$param;
        if (!is_numeric($value)) return 'must be at least ' . $param;
        $number = (float)$value;
        if ($key === 'min' && $number < $limit) return 'must be at least ' . $param;
        if ($key === 'max' && $number > $limit) return 'must be at most ' . $param;
      }
    } elseif ($key === 'minLength' || $key === 'maxLength') {
      if ($value !== null && is_numeric($param)) {
        $limit = (int)$param;
        if (!is_string($value)) return $key . ' requires a string value';
        $length = strlen($value);
        if ($key === 'minLength' && $length < $limit) return 'must be at least ' . $param . ' characters';
        if ($key === 'maxLength' && $length > $limit) return 'must be at most ' . $param . ' characters';
      }
    } elseif ($key === 'pattern') {
      if (is_string($value) && $param !== '') {
        if (strlen($value) > 1024) return 'is too long to validate against the field pattern';
        $delimiter = '~';
        $pattern = $delimiter . str_replace($delimiter, '\\' . $delimiter, $param) . $delimiter;
        $matched = @preg_match($pattern, $value);
        if ($matched === 0) return 'must match pattern ' . $param;
      }
    }
  }
  return null;
}

function slintorm_validate_annotations(array $data, array $meta): void {
  $errors = [];
  foreach (slintorm_model_fields($meta) as $fieldName => $field) {
    if (!is_array($field)) continue;
    $fieldMeta = is_array($field['meta'] ?? null) ? $field['meta'] : [];
    $error = slintorm_validate_field_value($data[$fieldName] ?? null, (string)$fieldName, $fieldMeta);
    if ($error !== null) $errors[(string)$fieldName] = $error;
  }
  if ($errors) throw new ValidationError($errors);
}

function slintorm_validate_rules(array $data, array $rules): void {
  $errors = [];
  foreach ($rules as $field => $rule) {
    if (!is_array($rule)) continue;
    $value = $data[$field] ?? null;
    if (!empty($rule['required']) && ($value === null || $value === '')) {
      $errors[(string)$field] = $field . ' is required';
      continue;
    }
    if ($value === null) continue;
    if (array_key_exists('minLength', $rule) && is_string($value) && strlen($value) < (int)$rule['minLength']) $errors[(string)$field] = $field . ' must be at least ' . $rule['minLength'] . ' characters';
    if (array_key_exists('maxLength', $rule) && is_string($value) && strlen($value) > (int)$rule['maxLength']) $errors[(string)$field] = $field . ' must be at most ' . $rule['maxLength'] . ' characters';
    if (array_key_exists('min', $rule) && is_numeric($value) && (float)$value < (float)$rule['min']) $errors[(string)$field] = $field . ' must be at least ' . $rule['min'];
    if (array_key_exists('max', $rule) && is_numeric($value) && (float)$value > (float)$rule['max']) $errors[(string)$field] = $field . ' must be at most ' . $rule['max'];
    if (!empty($rule['email']) && is_string($value) && filter_var($value, FILTER_VALIDATE_EMAIL) === false) $errors[(string)$field] = $field . ' must be a valid email';
    if (!empty($rule['match']) && is_string($value)) {
      $pattern = $rule['match'];
      if (is_object($pattern) && method_exists($pattern, 'toPhpPattern')) $pattern = $pattern->toPhpPattern();
      if (is_string($pattern) && @preg_match($pattern, $value) !== 1) $errors[(string)$field] = $field . ' format is invalid';
    }
    if (isset($rule['custom']) && is_callable($rule['custom'])) {
      $message = $rule['custom']($value, $data);
      if (is_string($message) && $message !== '') $errors[(string)$field] = $message;
    }
  }
  if ($errors) throw new ValidationError($errors);
}

final class Validator {
  public function __construct(private array $rules) {}
  public function validate(array $data): void { slintorm_validate_rules($data, $this->rules); }
  public function check(array $data): ?array {
    try { $this->validate($data); return null; }
    catch (ValidationError $e) { return $e->errors; }
  }
}

function slintorm_b64_encode_bytes(string $bytes): string { return base64_encode($bytes); }
function slintorm_b64_decode_bytes(string $value): string {
  $decoded = base64_decode($value, true);
  if ($decoded === false) throw new RuntimeException('Slintorm: invalid base64 payload.');
  return $decoded;
}

function slintorm_hash_password(string $password, ?int $iterations = null): string {
  $iters = $iterations ?? 600000;
  $salt = random_bytes(16);
  $hash = hash_pbkdf2('sha256', $password, $salt, $iters, 32, true);
  return 'pbkdf2$' . $iters . '$' . slintorm_b64_encode_bytes($salt) . '$' . slintorm_b64_encode_bytes($hash);
}

function slintorm_xor_bytes(string $a, string $b): string {
  $length = min(strlen($a), strlen($b));
  $out = '';
  for ($i = 0; $i < $length; $i++) $out .= $a[$i] ^ $b[$i];
  return $out;
}

function slintorm_uint32_le(int $value): string { return pack('V', $value); }

function slintorm_balloon_hash(string $password, string $salt, int $space, int $time, int $delta): string {
  $sCost = max(3, intdiv($space, 32));
  $block = [];
  $block[0] = hash('sha256', $password . $salt . slintorm_uint32_le(0), true);
  for ($i = 1; $i < $sCost; $i++) $block[$i] = hash('sha256', $block[$i - 1] . slintorm_uint32_le($i), true);
  for ($t = 0; $t < $time; $t++) {
    for ($i = 0; $i < $sCost; $i++) {
      $prev = $i === 0 ? $block[$sCost - 1] : $block[$i - 1];
      $block[$i] = hash('sha256', slintorm_xor_bytes($block[$i], $prev), true);
      for ($d = 0; $d < $delta; $d++) {
        $mixHash = hash('sha256', $block[$i] . slintorm_uint32_le($t) . slintorm_uint32_le($i) . slintorm_uint32_le($d), true);
        $unpacked = unpack('V', substr($mixHash, 0, 4));
        $idxOther = (int)($unpacked[1] ?? 0) % $sCost;
        $inner = hash('sha256', $block[$i] . $block[$idxOther] . slintorm_uint32_le($i) . slintorm_uint32_le($d), true);
        $block[$i] = hash('sha256', slintorm_xor_bytes($block[$i], $inner), true);
      }
    }
  }
  $result = $block[0];
  for ($i = 1; $i < $sCost; $i++) $result = hash('sha256', slintorm_xor_bytes($result, $block[$i]), true);
  return 'balloon$' . $space . '$' . $time . '$' . $delta . '$' . slintorm_b64_encode_bytes($salt) . '$' . slintorm_b64_encode_bytes($result);
}

function slintorm_verify_password(string $password, string $stored): bool {
  $parts = explode('$', $stored);
  $prefix = $parts[0] ?? '';
  if ($prefix === 'balloon') {
    if (count($parts) !== 6) return false;
    $space = (int)$parts[1];
    $time = (int)$parts[2];
    $delta = (int)$parts[3];
    if ($space < 3 || $time < 1 || $delta < 1) return false;
    try {
      $salt = slintorm_b64_decode_bytes($parts[4]);
      $expected = slintorm_b64_decode_bytes($parts[5]);
      $computed = slintorm_balloon_hash($password, $salt, $space, $time, $delta);
      $computedParts = explode('$', $computed);
      $actual = slintorm_b64_decode_bytes($computedParts[5] ?? '');
      return $expected !== '' && hash_equals($expected, $actual);
    } catch (Throwable $e) {
      return false;
    }
  }
  if ($prefix !== 'pbkdf2') throw new RuntimeException("Expected 'balloon$...' or 'pbkdf2$...' format, got '" . ($prefix !== '' ? $prefix : 'unknown') . "'");
  $count = count($parts);
  if ($count !== 3 && $count !== 4) throw new RuntimeException('Expected pbkdf2 format with 3 or 4 parts, got ' . $count);
  $iters = $count === 4 ? (int)$parts[1] : 600000;
  $saltIdx = $count === 4 ? 2 : 1;
  $hashIdx = $count === 4 ? 3 : 2;
  $salt = slintorm_b64_decode_bytes($parts[$saltIdx]);
  $expected = slintorm_b64_decode_bytes($parts[$hashIdx]);
  $actual = hash_pbkdf2('sha256', $password, $salt, $iters, 32, true);
  return hash_equals($expected, $actual);
}

function slintorm_parse_security_options(mixed $value): array {
  if (!is_string($value)) return [];
  $raw = trim($value);
  if ($raw === '') return [];
  $open = strpos($raw, '(');
  $close = strrpos($raw, ')');
  if ($open === false || $close === false || $close < $open) return [];
  $inner = substr($raw, $open + 1, $close - $open - 1);
  $options = [];
  foreach (explode(',', $inner) as $part) {
    $part = trim($part);
    if ($part === '') continue;
    $equals = strpos($part, '=');
    if ($equals !== false) {
      $key = strtolower(trim(substr($part, 0, $equals)));
      $val = trim(substr($part, $equals + 1));
      if ($key === 'iterations' && is_numeric($val)) $options['iterations'] = (int)$val;
      elseif ($key === 'algo') $options['algo'] = strtolower($val);
      elseif ($key === 'space' && is_numeric($val)) $options['space'] = (int)$val;
      elseif ($key === 'time' && is_numeric($val)) $options['time'] = (int)$val;
      elseif ($key === 'delta' && is_numeric($val)) $options['delta'] = (int)$val;
    } else {
      $token = strtolower($part);
      if ($token === 'pbkdf2' || $token === 'balloon') $options['algo'] = $token;
    }
  }
  return $options;
}

function slintorm_derive_encryption_key(string $masterKey, string $fieldSalt, ?int $iterations = null): string {
  return hash_pbkdf2('sha256', $masterKey, $fieldSalt, $iterations ?? 600000, 32, true);
}

function slintorm_encrypt_field_full(string $plaintext, string $masterKey, string $fieldName, ?int $iterations = null, ?string $aad = null): string {
  if (!function_exists('openssl_encrypt')) throw new RuntimeException('Slintorm PHP: the openssl extension is required for @encrypt fields.');
  $iters = $iterations ?? 600000;
  $key = slintorm_derive_encryption_key($masterKey, $fieldName, $iters);
  $iv = random_bytes(12);
  $tag = '';
  $ciphertext = openssl_encrypt($plaintext, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, $aad ?? '', 16);
  if ($ciphertext === false) throw new RuntimeException('Slintorm: AES-256-GCM encryption failed.');
  if ($aad !== null) {
    return 'aes256gcmv2$' . $iters . '$' . slintorm_b64_encode_bytes($iv) . '$' . slintorm_b64_encode_bytes($ciphertext) . '$' . slintorm_b64_encode_bytes($tag) . '$' . slintorm_b64_encode_bytes($aad);
  }
  return 'aes256gcm$' . $iters . '$' . slintorm_b64_encode_bytes($iv) . '$' . slintorm_b64_encode_bytes($ciphertext) . '$' . slintorm_b64_encode_bytes($tag);
}

function slintorm_decrypt_field_full(string $stored, string $masterKey, string $fieldName, ?string $aad = null): string {
  if (!function_exists('openssl_decrypt')) throw new RuntimeException('Slintorm PHP: the openssl extension is required for @encrypt fields.');
  $parts = explode('$', $stored);
  $prefix = $parts[0] ?? '';
  if ($prefix === 'aes256gcmv2') {
    if (count($parts) !== 6) throw new RuntimeException('Expected aes256gcmv2 format with 6 parts, got ' . count($parts));
    $iters = (int)$parts[1];
    $key = slintorm_derive_encryption_key($masterKey, $fieldName, $iters);
    $aadBytes = $aad ?? slintorm_b64_decode_bytes($parts[5]);
    $plaintext = openssl_decrypt(slintorm_b64_decode_bytes($parts[3]), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, slintorm_b64_decode_bytes($parts[2]), slintorm_b64_decode_bytes($parts[4]), $aadBytes);
    if ($plaintext === false) throw new RuntimeException('Slintorm: AES-256-GCM decryption failed.');
    return $plaintext;
  }
  if ($prefix !== 'aes256gcm') throw new RuntimeException("Expected 'aes256gcmv2$...' or 'aes256gcm$...' format, got '" . ($prefix !== '' ? $prefix : 'unknown') . "'");
  $count = count($parts);
  if ($count !== 4 && $count !== 5) throw new RuntimeException('Expected aes256gcm format with 4 or 5 parts, got ' . $count);
  $iters = $count === 5 ? (int)$parts[1] : 600000;
  $ivIdx = $count === 5 ? 2 : 1;
  $ctIdx = $count === 5 ? 3 : 2;
  $tagIdx = $count === 5 ? 4 : 3;
  $key = slintorm_derive_encryption_key($masterKey, $fieldName, $iters);
  $plaintext = openssl_decrypt(slintorm_b64_decode_bytes($parts[$ctIdx]), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, slintorm_b64_decode_bytes($parts[$ivIdx]), slintorm_b64_decode_bytes($parts[$tagIdx]), '');
  if ($plaintext === false) throw new RuntimeException('Slintorm: AES-256-GCM decryption failed.');
  return $plaintext;
}

function slintorm_build_aad(string $field, ?array $ctx): ?string {
  $table = is_array($ctx) ? ($ctx['table'] ?? null) : null;
  if (!is_string($table) || $table === '') return null;
  $rowId = $ctx['rowId'] ?? null;
  if ($rowId === null || $rowId === '') return 'col:' . $table . ':' . $field;
  return 'row:' . $table . ':' . $field . ':' . (string)$rowId;
}

final class HashField implements \JsonSerializable {
  public function __construct(private string $hash) {}
  public function __toString(): string { return $this->hash; }
  public function value(): string { return $this->hash; }
  public function verify(string $plaintext): bool { return slintorm_verify_password($plaintext, $this->hash); }
  public function jsonSerialize(): mixed { return $this->hash; }
}

final class EncryptedField implements \JsonSerializable {
  public function __construct(private string $ciphertext, private string $key, private string $field, private ?string $aad) {}
  public function __toString(): string { return $this->ciphertext; }
  public function value(): string { return $this->ciphertext; }
  public function decrypt(): string { return slintorm_decrypt_field_full($this->ciphertext, $this->key, $this->field, $this->aad); }
  public function jsonSerialize(): mixed { return $this->ciphertext; }
}

function slintorm_apply_security_on_write(array $item, array $meta, ?string $encryptionKey, array $ctx = []): array {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    if (!array_key_exists($field, $item)) continue;
    $value = $item[$field];
    if ($value === null) continue;
    if (is_object($value) && method_exists($value, '__toString')) $value = (string)$value;
    if (slintorm_meta_has($fieldMeta, 'secret')) {
      $item[$field] = slintorm_hash_password((string)$value);
      continue;
    }
    if (slintorm_meta_has($fieldMeta, 'hash')) {
      $raw = slintorm_meta_value($fieldMeta, 'hash');
      $options = slintorm_parse_security_options($raw);
      $bare = is_string($raw) ? strtolower(trim($raw)) : '';
      $requested = $options['algo'] ?? (($bare === 'pbkdf2' || $bare === 'balloon') ? $bare : 'pbkdf2');
      if ($requested === 'balloon') throw new RuntimeException('[@hash] field "' . $field . '": Balloon hashing has been removed. Use PBKDF2.');
      $item[$field] = slintorm_hash_password((string)$value, $options['iterations'] ?? null);
      continue;
    }
    if (slintorm_meta_has($fieldMeta, 'encrypt')) {
      if ($encryptionKey === null || $encryptionKey === '') throw new RuntimeException('[@encrypt] field "' . $field . '" requires encryptionKey in ORMManager config.');
      $options = slintorm_parse_security_options(slintorm_meta_value($fieldMeta, 'encrypt'));
      $aad = slintorm_build_aad((string)$field, $ctx);
      $item[$field] = slintorm_encrypt_field_full((string)$value, $encryptionKey, (string)$field, $options['iterations'] ?? null, $aad);
      continue;
    }
  }
  return $item;
}

function slintorm_apply_security_on_read(array $row, array $meta, ?string $encryptionKey, array $ctx = []): array {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    if (!array_key_exists($field, $row)) continue;
    $value = $row[$field];
    if (!is_string($value) && !($value instanceof \Stringable)) continue;
    $raw = (string)$value;
    if (slintorm_meta_has($fieldMeta, 'encrypt') && $encryptionKey !== null && $encryptionKey !== '' && str_starts_with($raw, 'aes256gcm')) {
      $configured = slintorm_meta_value($fieldMeta, 'encrypt');
      $auto = is_string($configured) && ($configured === 'auto' || str_contains($configured, 'decrypt=auto'));
      $aad = slintorm_build_aad((string)$field, $ctx);
      if ($auto) {
        try { $row[$field] = slintorm_decrypt_field_full($raw, $encryptionKey, (string)$field, $aad); }
        catch (Throwable $e) { $row[$field] = $raw; }
      } else {
        $row[$field] = new EncryptedField($raw, $encryptionKey, (string)$field, $aad);
      }
    }
    if (slintorm_meta_has($fieldMeta, 'hash') && is_string($row[$field])) {
      $row[$field] = new HashField($row[$field]);
    }
  }
  return $row;
}

function slintorm_mask_all(string $value): string { return str_repeat('*', max(1, strlen($value))); }

function slintorm_digits(string $value): string { return preg_replace('~\D~', '', $value) ?? ''; }

function slintorm_apply_mask_value(mixed $raw, mixed $annotation): mixed {
  if ($raw === null) return null;
  $value = (string)$raw;
  $spec = $annotation;
  if ($spec === true || $spec === '' || $spec === null) $spec = 'creditcard';
  $original = trim((string)$spec);
  $spec = strtolower($original);
  if ($spec === 'creditcard') {
    $digits = slintorm_digits($value);
    if (strlen($digits) <= 4) return slintorm_mask_all($value);
    return '****-****-****-' . substr($digits, -4);
  }
  if ($spec === 'ssn') {
    $digits = slintorm_digits($value);
    if (strlen($digits) <= 4) return slintorm_mask_all($value);
    return '***-**-' . substr($digits, -4);
  }
  if ($spec === 'email') {
    $at = strpos($value, '@');
    if ($at === false || $at === 0) {
      $lead = $value !== '' ? $value[0] : '';
      return $lead . str_repeat('*', max(1, strlen($value) - 1));
    }
    $name = substr($value, 0, $at);
    $domain = substr($value, $at);
    return $name[0] . str_repeat('*', max(3, strlen($name) - 1)) . $domain;
  }
  if ($spec === 'phone') {
    $digits = slintorm_digits($value);
    if (strlen($digits) <= 4) return slintorm_mask_all($value);
    return str_repeat('*', max(3, strlen($digits) - 4)) . '-' . substr($digits, -4);
  }
  $kind = null;
  $rest = '';
  $offset = 0;
  foreach (['showfirst', 'showlast', 'showboth', 'pattern', 'char'] as $candidate) {
    if (str_starts_with($spec, $candidate)) { $kind = $candidate; $offset = strlen($candidate); $rest = substr($spec, $offset); break; }
  }
  if ($kind === null) return slintorm_apply_mask_value($value, 'creditcard');
  $rest = ltrim($rest, ":, ");
  $args = preg_split('~[,\s]+~', $rest, -1, PREG_SPLIT_NO_EMPTY) ?: [];
  $originalRest = ltrim(substr($original, $offset), ":, ");
  if ($kind === 'char') {
    $char = $originalRest !== '' ? $originalRest[0] : '*';
    return strlen($value) <= 4 ? $value : str_repeat($char, strlen($value) - 4) . substr($value, -4);
  }
  if ($kind === 'pattern') {
    $pattern = $originalRest;
    $pattern = preg_replace_callback('~\{\{last:(\d+)\}\}~', fn($m) => substr($value, -(int)$m[1]), $pattern) ?? $pattern;
    $pattern = preg_replace_callback('~\{\{first:(\d+)\}\}~', fn($m) => substr($value, 0, (int)$m[1]), $pattern) ?? $pattern;
    return $pattern;
  }
  $first = isset($args[0]) && is_numeric($args[0]) ? (int)$args[0] : 0;
  $last = isset($args[1]) && is_numeric($args[1]) ? (int)$args[1] : 0;
  if ($kind === 'showfirst') {
    if (strlen($value) <= $first) return $value;
    return substr($value, 0, $first) . str_repeat('*', strlen($value) - $first);
  }
  if ($kind === 'showlast') {
    if (strlen($value) <= $first) return $value;
    return str_repeat('*', strlen($value) - $first) . substr($value, -$first);
  }
  if (strlen($value) <= $first + $last) return $value;
  return substr($value, 0, $first) . str_repeat('*', strlen($value) - $first - $last) . ($last > 0 ? substr($value, -$last) : '');
}

function slintorm_apply_masks(array $row, array $meta): array {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    $mask = slintorm_meta_value($fieldMeta, 'mask');
    if ($mask !== null && $mask !== false && array_key_exists($field, $row)) $row[$field] = slintorm_apply_mask_value($row[$field], $mask);
  }
  return $row;
}

function slintorm_map_booleans(array $row, array $meta): array {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition) || !array_key_exists($field, $row)) continue;
    $type = strtolower((string)($definition['type'] ?? ''));
    if (str_contains($type, 'boolean')) {
      $value = $row[$field];
      $row[$field] = $value === 1 || $value === true || $value === '1';
    }
  }
  return $row;
}

function slintorm_map_json(array $row, array $meta): array {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    if (slintorm_meta_has($fieldMeta, 'json') && isset($row[$field]) && is_string($row[$field])) {
      $decoded = json_decode($row[$field], true);
      if (json_last_error() === JSON_ERROR_NONE) $row[$field] = $decoded;
    }
  }
  foreach ($row as $field => $value) {
    if (isset($meta['fields'][$field])) continue;
    if (is_string($value) && ($value !== '') && ($value[0] === '{' || $value[0] === '[')) {
      $decoded = json_decode($value, true);
      if (json_last_error() === JSON_ERROR_NONE) $row[$field] = $decoded;
    }
  }
  return $row;
}

function slintorm_sanitize_row(array $row, array $meta, ?array $explicitSelects = null, bool $withoutMasking = false): array {
  $row = slintorm_map_json(slintorm_map_booleans($row, $meta), $meta);
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!array_key_exists($field, $row)) $row[$field] = null;
  }
  $explicit = $explicitSelects === null ? null : array_fill_keys($explicitSelects, true);
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    if (slintorm_meta_has($fieldMeta, 'omitdb') || slintorm_meta_has($fieldMeta, 'omit')) {
      unset($row[$field]);
    } elseif (slintorm_meta_has($fieldMeta, 'omitjson') || slintorm_meta_has($fieldMeta, 'secret')) {
      if ($explicit === null || !isset($explicit[$field])) unset($row[$field]);
    }
  }
  if (!$withoutMasking) $row = slintorm_apply_masks($row, $meta);
  return $row;
}

function slintorm_random_config(mixed $annotation): ?array {
  if ($annotation === true) return ['charset' => '0123456789abcdef', 'length' => 32, 'prefix' => '', 'suffix' => ''];
  if (!is_string($annotation) || $annotation === '') return null;
  $raw = trim($annotation);
  $type = $raw;
  $args = [];
  $open = strpos($raw, '(');
  $close = strrpos($raw, ')');
  if ($open !== false && $close !== false && $close > $open) {
    $type = substr($raw, 0, $open);
    $args = array_values(array_filter(array_map('trim', explode(',', substr($raw, $open + 1, $close - $open - 1))), fn($v) => $v !== ''));
  } else {
    $parts = preg_split('~[:()]+~', $raw, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $type = $parts[0] ?? 'hex';
    $args = array_slice($parts, 1);
  }
  $known = ['string', 'number', 'alnum', 'alpha', 'lower', 'upper', 'hex', 'custom'];
  if (!in_array($type, $known, true)) return null;
  $length = 0;
  $case = '';
  $prefix = '';
  $suffix = '';
  $custom = '';
  foreach ($args as $index => $arg) {
    if ($index === 0 && is_numeric($arg)) { $length = (int)$arg; continue; }
    if (is_numeric($arg)) { $length = (int)$arg; continue; }
    if ($arg === 'upper' || $arg === 'lower' || $arg === 'mixed') { $case = $arg === 'mixed' ? '' : $arg; continue; }
    if (str_starts_with($arg, 'pfx=')) { $prefix = substr($arg, 4); continue; }
    if (str_starts_with($arg, 'sfx=')) { $suffix = substr($arg, 4); continue; }
    if ($type === 'custom' && $custom === '') { $custom = $arg; continue; }
  }
  if ($length <= 0) $length = $type === 'number' ? 8 : 32;
  $charsets = [
    'lower' => 'abcdefghijklmnopqrstuvwxyz',
    'upper' => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    'letters' => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
    'digits' => '0123456789',
    'hex' => '0123456789abcdef',
    'HEX' => '0123456789ABCDEF',
  ];
  if ($type === 'custom' && $custom !== '') $charset = $custom;
  elseif ($type === 'number') $charset = $charsets['digits'];
  elseif ($type === 'alnum') $charset = $case === 'upper' ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' : ($case === 'lower' ? 'abcdefghijklmnopqrstuvwxyz0123456789' : 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  elseif ($type === 'alpha' || $type === 'string') $charset = $case === 'upper' ? $charsets['upper'] : ($case === 'lower' ? $charsets['lower'] : $charsets['letters']);
  elseif ($type === 'upper') $charset = $charsets['upper'];
  elseif ($type === 'lower') $charset = $charsets['lower'];
  else $charset = $charsets['hex'];
  return ['charset' => $charset, 'length' => max(1, $length), 'prefix' => $prefix, 'suffix' => $suffix];
}

function slintorm_generate_random(mixed $annotation): string|int {
  $config = slintorm_random_config($annotation);
  if ($config === null) return base_convert((string)time(), 10, 36) . bin2hex(random_bytes(6));
  $charset = (string)$config['charset'];
  $length = (int)$config['length'];
  $body = '';
  for ($i = 0; $i < $length; $i++) {
    $chars = $charset;
    if ($i === 0 && $charset === '0123456789') $chars = '123456789';
    $body .= $chars[random_int(0, max(0, strlen($chars) - 1))];
  }
  $value = (string)($config['prefix'] ?? '') . $body . (string)($config['suffix'] ?? '');
  if ($charset === '0123456789' && ($config['prefix'] ?? '') === '' && ($config['suffix'] ?? '') === '') return (int)$value;
  return $value;
}

function slintorm_uuid(): string {
  $bytes = random_bytes(16);
  $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
  $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
  return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
}

function slintorm_fill_random(array &$data, array $meta, string $driver): void {
  foreach (slintorm_model_fields($meta) as $field => $definition) {
    if (!is_array($definition)) continue;
    $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
    $random = slintorm_meta_value($fieldMeta, 'random');
    if ($random !== null && $random !== false && !array_key_exists($field, $data)) $data[$field] = slintorm_generate_random($random);
    if ($driver === 'mongodb' && !array_key_exists($field, $data)) {
      $auto = slintorm_meta_has($fieldMeta, 'auto');
      $isPk = slintorm_meta_has($fieldMeta, 'primaryKey') || $field === 'id';
      if ($auto && $isPk) $data[$field] = slintorm_uuid();
    }
  }
}

function slintorm_bind(PDOStatement $stmt, array $params): void {
  $index = 1;
  foreach ($params as $value) {
    if ($value === null) $stmt->bindValue($index, null, PDO::PARAM_NULL);
    elseif (is_bool($value)) $stmt->bindValue($index, $value ? 1 : 0, PDO::PARAM_INT);
    elseif (is_int($value)) $stmt->bindValue($index, $value, PDO::PARAM_INT);
    elseif (is_float($value)) $stmt->bindValue($index, $value);
    else $stmt->bindValue($index, (string)$value, PDO::PARAM_STR);
    $index++;
  }
}

function slintorm_prepare_values(array $data, array $meta, bool $creating): array {
  $fields = slintorm_model_fields($meta);
  $out = [];
  $now = slintorm_now();
  foreach ($data as $key => $value) {
    if (!is_string($key)) continue;
    $field = $fields[$key] ?? [];
    $metaField = is_array($field['meta'] ?? null) ? $field['meta'] : [];
    if (slintorm_meta_has($metaField, 'omitdb') || slintorm_meta_has($metaField, 'omit')) continue;
    if (slintorm_meta_has($metaField, 'json') && !is_string($value)) $value = slintorm_json_encode($value);
    elseif (slintorm_meta_has($metaField, 'json') && is_string($value)) {
      $decoded = json_decode($value, true);
      if (json_last_error() === JSON_ERROR_NONE && is_array($decoded)) $value = slintorm_json_encode($decoded);
    }
    $out[$key] = slintorm_normalize_value($value);
  }
  if ($creating && !array_key_exists('createdAt', $out) && isset($fields['createdAt'])) $out['createdAt'] = $now;
  if (!array_key_exists('updatedAt', $out) && isset($fields['updatedAt'])) $out['updatedAt'] = $now;
  return $out;
}

function slintorm_url_quote(string $value): string {
  return rawurlencode($value);
}

function slintorm_http_request(string $method, string $url, array $headers, ?string $body = null, int $timeout = 15): array {
  if (!function_exists('curl_init')) {
    throw new RuntimeException('Slintorm PHP: the curl extension is required for HTTP database transports.');
  }
  $curl = curl_init($url);
  if ($curl === false) throw new RuntimeException('Slintorm PHP: could not initialise curl.');
  $responseHeaders = [];
  curl_setopt_array($curl, [
    CURLOPT_CUSTOMREQUEST => $method,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_FOLLOWLOCATION => false,
    CURLOPT_TIMEOUT => $timeout,
    CURLOPT_CONNECTTIMEOUT => min($timeout, 10),
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_HEADERFUNCTION => function ($handle, string $line) use (&$responseHeaders): int {
      $pos = strpos($line, ':');
      if ($pos !== false) {
        $name = strtolower(trim(substr($line, 0, $pos)));
        $value = trim(substr($line, $pos + 1));
        $responseHeaders[$name] = $value;
      }
      return strlen($line);
    },
  ]);
  if ($body !== null) curl_setopt($curl, CURLOPT_POSTFIELDS, $body);
  $text = curl_exec($curl);
  if ($text === false) {
    $error = curl_error($curl);
    curl_close($curl);
    throw new RuntimeException('Slintorm PHP: HTTP request failed: ' . $error . ' (' . $method . ' ' . $url . ')');
  }
  $status = (int)curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
  curl_close($curl);
  return [$status, (string)$text, $responseHeaders];
}

final class PostgrestTransport {
  private string $base;
  private string $schemaName;
  private ?string $key;
  private array $headers;
  private int $timeout;

  public function __construct(array $cfg = []) {
    $url = (string)($cfg['postgrestUrl'] ?? '');
    if ($url === '') {
      $candidate = slintorm_database_url($cfg);
      $scheme = slintorm_value_scheme($candidate);
      if ($scheme === 'http' || $scheme === 'https') $url = $candidate;
    }
    if ($url === '') $url = (string)(slintorm_env('VESK_POSTGREST_URL', '') ?? '');
    if ($url === '') {
      throw new RuntimeException('SlintORM PHP: PostgREST requires postgrestUrl, DATABASE_URL or VESK_POSTGREST_URL.');
    }
    $this->base = rtrim($url, '/');
    $this->schemaName = (string)($cfg['postgrestSchema'] ?? slintorm_env('VESK_POSTGREST_SCHEMA', 'public') ?? 'public');
    $key = $cfg['postgrestKey'] ?? slintorm_env('VESK_POSTGREST_KEY', '');
    $this->key = is_string($key) && $key !== '' ? $key : null;
    $extra = $cfg['postgrestHeaders'] ?? [];
    $this->headers = is_array($extra) ? $extra : [];
    $this->timeout = (int)($cfg['postgrestTimeoutMs'] ?? 15000) / 1000;
    if ($this->timeout < 1) $this->timeout = 15;
  }

  private function filterValue(mixed $value): string {
    if ($value === null) return 'null';
    if (is_bool($value)) return $value ? 'true' : 'false';
    if (is_array($value)) {
      $parts = [];
      foreach ($value as $item) $parts[] = $this->filterValue($item);
      return '(' . implode(',', $parts) . ')';
    }
    if (is_object($value)) return slintorm_json_encode($value);
    return str_replace([',', '(', ')'], ['%2C', '%28', '%29'], (string)$value);
  }

  private function renderFilter(array $filter): string {
    $ops = [
      '=' => 'eq', '!=' => 'neq', '<>' => 'neq', '>' => 'gt', '>=' => 'gte', '<' => 'lt', '<=' => 'lte',
      'LIKE' => 'like', 'NOT LIKE' => 'like', 'ILIKE' => 'ilike', 'NOT ILIKE' => 'ilike',
      'IS' => 'is', 'IS NOT' => 'is', 'IN' => 'in', 'NOT IN' => 'in', 'BETWEEN' => 'between',
    ];
    $raw = strtoupper((string)($filter['op'] ?? '='));
    $negated = !empty($filter['negate']) || str_starts_with($raw, 'NOT ');
    $op = $ops[$raw] ?? 'eq';
    $value = $filter['value'] ?? null;
    if ($negated && ($op === 'like' || $op === 'ilike')) return 'not.' . $op . '.' . $this->filterValue($value);
    if ($negated) $op = 'not.' . $op;
    if ($op === 'is') $value = $value === true ? 'true' : ($value === false ? 'false' : 'null');
    return $op . '.' . $this->filterValue($value);
  }

  private function buildUrl(array $cmd): string {
    $pairs = [];
    $select = $cmd['select'] ?? ['*'];
    if (!is_array($select)) $select = [$select];
    $pairs[] = 'select=' . slintorm_url_quote(implode(',', $select));
    foreach (($cmd['filters'] ?? []) as $filter) {
      if (!is_array($filter)) continue;
      $pairs[] = slintorm_url_quote((string)($filter['column'] ?? '')) . '=' . slintorm_url_quote($this->renderFilter($filter));
    }
    foreach (($cmd['orFilters'] ?? []) as $group) {
      $inner = [];
      foreach ($group as $filter) {
        if (!is_array($filter)) continue;
        $inner[] = slintorm_url_quote((string)($filter['column'] ?? '')) . '=' . slintorm_url_quote($this->renderFilter($filter));
      }
      if ($inner) $pairs[] = 'or=' . slintorm_url_quote('(' . implode(',', $inner) . ')');
    }
    foreach (($cmd['order'] ?? []) as $order) {
      $part = (string)($order['column'] ?? '') . '.' . strtolower((string)($order['dir'] ?? 'asc'));
      if (!empty($order['nulls'])) $part .= '.nulls' . $order['nulls'];
      $pairs[] = 'order=' . slintorm_url_quote($part);
    }
    if (isset($cmd['limit'])) $pairs[] = 'limit=' . (int)$cmd['limit'];
    if (isset($cmd['offset'])) $pairs[] = 'offset=' . (int)$cmd['offset'];
    return $this->base . '/' . rawurlencode((string)($cmd['table'] ?? '')) . ($pairs ? '?' . implode('&', $pairs) : '');
  }

  public function execute(array $cmd): array {
    $url = $this->buildUrl($cmd);
    $op = (string)($cmd['op'] ?? 'select');
    $method = 'GET';
    $body = null;
    if ($op === 'insert') { $method = 'POST'; $body = slintorm_json_encode($cmd['data'] ?? []); }
    elseif ($op === 'update') { $method = 'PATCH'; $body = slintorm_json_encode($cmd['data'] ?? []); }
    elseif ($op === 'delete') { $method = 'DELETE'; }
    elseif ($op !== 'select') { throw new RuntimeException('Slintorm PHP: unsupported PostgREST operation "' . $op . '".'); }

    $headers = ['Content-Type: application/json', 'Accept: application/json'];
    if ($this->key !== null) {
      $headers[] = 'apikey: ' . $this->key;
      $headers[] = 'Authorization: Bearer ' . $this->key;
    }
    if ($this->schemaName !== '' && $this->schemaName !== 'public') {
      $headers[] = 'Accept-Profile: ' . $this->schemaName;
      $headers[] = 'Content-Profile: ' . $this->schemaName;
    }
    foreach ($this->headers as $name => $value) $headers[] = (string)$name . ': ' . (string)$value;
    $prefer = [];
    if (!empty($cmd['returning'])) $prefer[] = 'return=representation';
    elseif ($op !== 'select') $prefer[] = 'return=minimal';
    if (($cmd['count'] ?? null) === 'exact') $prefer[] = 'count=exact';
    if ($prefer) $headers[] = 'Prefer: ' . implode(', ', $prefer);
    if (!empty($cmd['single']) || !empty($cmd['maybeSingle'])) $headers[] = 'Accept: application/vnd.pgrst.object+json';

    [$status, $text, $responseHeaders] = slintorm_http_request($method, $url, $headers, $body, $this->timeout);
    $total = null;
    $range = $responseHeaders['content-range'] ?? '';
    if (($cmd['count'] ?? null) === 'exact' && $range !== '') {
      $slash = strrpos($range, '/');
      if ($slash !== false) {
        $raw = substr($range, $slash + 1);
        if ($raw !== '*' && ctype_digit($raw)) $total = (int)$raw;
      }
    }
    if ($status === 200 || $status === 201 || $status === 204) {
      $rows = [];
      if ($text !== '') {
        $decoded = json_decode($text, true);
        if (json_last_error() === JSON_ERROR_NONE) $rows = is_array($decoded) ? $decoded : [$decoded];
      }
      $changes = $op === 'select' ? count($rows) : ($total !== null ? $total : count($rows));
      return ['rows' => $rows, 'changes' => $changes, 'total' => $total];
    }
    $decoded = $text !== '' ? json_decode($text, true) : null;
    $message = is_array($decoded) ? (string)($decoded['message'] ?? $decoded['hint'] ?? $decoded['error'] ?? ('HTTP ' . $status)) : ($text !== '' ? $text : ('HTTP ' . $status));
    throw new RuntimeException('Slintorm PHP: PostgREST error (' . $status . ') on ' . $method . ' ' . $url . ': ' . $message);
  }
}

final class ProxyTransport {
  private string $endpoint;
  private string $token;
  private array $headers;

  public function __construct(array $cfg = []) {
    $endpoint = (string)($cfg['proxyUrl'] ?? slintorm_env('VESK_PROXY_URL', '') ?? '');
    if ($endpoint === '') throw new RuntimeException('SlintORM PHP: proxy transport requires proxyUrl or VESK_PROXY_URL.');
    $token = (string)($cfg['proxyToken'] ?? slintorm_env('PROXY_AUTH_TOKEN', '') ?? '');
    if ($token === '') throw new RuntimeException('Slintorm PHP: proxy transport requires proxyToken or PROXY_AUTH_TOKEN.');
    $this->endpoint = $endpoint;
    $this->token = $token;
    $this->headers = is_array($cfg['proxyHeaders'] ?? null) ? $cfg['proxyHeaders'] : [];
  }

  public function execute(string $sql, array $params = []): array {
    $headers = ['Content-Type: application/json', 'Authorization: Bearer ' . $this->token];
    foreach ($this->headers as $name => $value) $headers[] = (string)$name . ': ' . (string)$value;
    $body = slintorm_json_encode(['sql' => $sql, 'params' => $params]);
    [$status, $text] = slintorm_http_request('POST', $this->endpoint, $headers, $body, 30);
    $decoded = $text !== '' ? json_decode($text, true) : null;
    if ($status < 200 || $status >= 300) {
      $message = is_array($decoded) && isset($decoded['error']) ? (string)$decoded['error'] : ('HTTP ' . $status . ': ' . $text);
      throw new RuntimeException('Slintorm PHP: proxy returned ' . $message);
    }
    if (!is_array($decoded)) throw new RuntimeException('Slintorm PHP: proxy returned an invalid JSON response.');
    if (!empty($decoded['error'])) throw new RuntimeException('Slintorm PHP: ' . (string)$decoded['error']);
    return [
      'rows' => is_array($decoded['rows'] ?? null) ? $decoded['rows'] : [],
      'changes' => isset($decoded['changes']) ? (int)$decoded['changes'] : count(is_array($decoded['rows'] ?? null) ? $decoded['rows'] : []),
      'lastID' => $decoded['lastID'] ?? null,
    ];
  }
}

final class MongoTransport {
  private \MongoDB\Driver\Manager $manager;
  private string $databaseName;
  private ?\MongoDB\Driver\Session $session = null;

  public function __construct(array $cfg = []) {
    if (!class_exists('\MongoDB\Driver\Manager')) {
      throw new RuntimeException('SlintORM PHP: the mongodb extension (ext-mongodb) is required for the MongoDB driver.');
    }
    $uri = slintorm_database_url($cfg);
    if ($uri === '') $uri = (string)(slintorm_env('VESK_MONGO_URI', '') ?? '');
    if ($uri === '') throw new RuntimeException('SlintORM PHP: MongoDB requires DATABASE_URL or VESK_MONGO_URI.');
    $name = (string)($cfg['databaseName'] ?? slintorm_env('VESK_MONGO_DB', '') ?? '');
    if ($name === '') $name = slintorm_url_database_name($uri);
    if ($name === '') $name = 'vesk';
    $this->databaseName = $name;
    $this->manager = new \MongoDB\Driver\Manager($uri);
  }

  private function objectId(mixed $value): mixed {
    if (is_string($value) && strlen($value) === 24 && ctype_xdigit($value) && class_exists('\MongoDB\BSON\ObjectId')) {
      return new \MongoDB\BSON\ObjectId($value);
    }
    return $value;
  }

  private function toMongo(mixed $value): mixed {
    if (!is_array($value)) return $value;
    if (array_is_list($value)) {
      $out = [];
      foreach ($value as $item) $out[] = $this->toMongo($item);
      return $out;
    }
    $out = [];
    foreach ($value as $key => $item) {
      $mapped = $key === 'id' ? '_id' : $key;
      $out[$mapped] = $this->toMongo($item);
    }
    return $out;
  }

  private function fromMongo(mixed $value): mixed {
    if (!is_array($value)) {
      if ($value instanceof \MongoDB\BSON\ObjectId) return (string)$value;
      if ($value instanceof \MongoDB\BSON\UTCDateTime) return $value->toDateTime()->format('Y-m-d H:i:s');
      return $value;
    }
    $out = [];
    foreach ($value as $key => $item) {
      $mapped = $key === '_id' ? 'id' : $key;
      $converted = $item instanceof \MongoDB\BSON\ObjectId ? (string)$item : $this->fromMongo($item);
      $out[$mapped] = $converted;
    }
    return $out;
  }

  private function filterFor(array $filter): array {
    $mapped = $this->toMongo($filter);
    foreach ($mapped as $key => $value) {
      if (is_array($value) && isset($value['$in'])) {
        $values = [];
        foreach ($value['$in'] as $item) $values[] = $this->objectId($item);
        $mapped[$key]['$in'] = $values;
      } elseif (is_scalar($value)) {
        $mapped[$key] = $key === '_id' ? $this->objectId($value) : $value;
      }
    }
    return $mapped;
  }

  private function namespaceFor(string $collection): string { return $this->databaseName . '.' . $collection; }

  public function execute(array $cmd): array {
    $action = (string)($cmd['action'] ?? 'find');
    $collection = (string)($cmd['collection'] ?? '');
    if ($collection === '') throw new RuntimeException('Slintorm PHP: MongoDB command requires a collection.');
    $ns = $this->namespaceFor($collection);
    $filter = $this->filterFor(is_array($cmd['filter'] ?? null) ? $cmd['filter'] : []);
    $session = $this->session;
    if ($action === 'find') {
      $options = [];
      if (!empty($cmd['projection'])) $options['projection'] = $cmd['projection'];
      if (!empty($cmd['sort'])) $options['sort'] = $cmd['sort'];
      if (isset($cmd['skip'])) $options['skip'] = (int)$cmd['skip'];
      if (isset($cmd['limit'])) $options['limit'] = (int)$cmd['limit'];
      if ($session !== null) $options['session'] = $session;
      $cursor = $this->manager->executeQuery($ns, new \MongoDB\Driver\Query($filter, $options));
      $rows = [];
      foreach ($cursor as $document) $rows[] = $this->fromMongo((array)$document);
      return ['rows' => $rows];
    }
    if ($action === 'insert') {
      $bulk = new \MongoDB\Driver\BulkWrite();
      $inserted = [];
      foreach (($cmd['data'] ?? []) as $row) {
        $mapped = $this->toMongo($row);
        foreach ($mapped as $key => $value) {
          if ($key === '_id' && is_scalar($value)) $mapped[$key] = $this->objectId($value);
        }
        $bulk->insert($mapped);
        $inserted[] = $this->fromMongo($mapped);
      }
      $options = $session !== null ? ['session' => $session] : [];
      $this->manager->executeBulkWrite($ns, $bulk, $options);
      return ['rows' => $inserted];
    }
    if ($action === 'update') {
      $bulk = new \MongoDB\Driver\BulkWrite();
      $bulk->update($filter, ['$set' => $this->toMongo(is_array($cmd['data'] ?? null) ? $cmd['data'] : [])], ['multi' => true]);
      $options = $session !== null ? ['session' => $session] : [];
      $result = $this->manager->executeBulkWrite($ns, $bulk, $options);
      return ['rows' => [], 'changes' => $result->getModifiedCount()];
    }
    if ($action === 'delete') {
      $bulk = new \MongoDB\Driver\BulkWrite();
      $bulk->delete($filter, ['limit' => 0]);
      $options = $session !== null ? ['session' => $session] : [];
      $result = $this->manager->executeBulkWrite($ns, $bulk, $options);
      return ['rows' => [], 'changes' => $result->getDeletedCount()];
    }
    if ($action === 'count') {
      $query = ['count' => $collection, 'query' => (object)$filter];
      $options = $session !== null ? ['session' => $session] : [];
      $result = $this->manager->executeCommand($this->databaseName, new \MongoDB\Driver\Command($query), $options);
      $rows = iterator_to_array($result);
      return ['rows' => [['count' => (int)($rows[0]->n ?? 0)]]];
    }
    if ($action === 'aggregate') {
      $pipeline = $cmd['pipeline'] ?? [];
      $command = ['aggregate' => $collection, 'pipeline' => $pipeline, 'cursor' => new \stdClass()];
      $options = $session !== null ? ['session' => $session] : [];
      $result = $this->manager->executeCommand($this->databaseName, new \MongoDB\Driver\Command($command), $options);
      $rows = iterator_to_array($result);
      $out = [];
      foreach (($rows[0]->cursor->firstBatch ?? []) as $document) $out[] = $this->fromMongo((array)$document);
      return ['rows' => $out];
    }
    throw new RuntimeException('Slintorm PHP: unknown MongoDB action "' . $action . '".');
  }

  public function beginTransaction(): void {
    if ($this->session !== null) return;
    $this->session = $this->manager->startSession();
    $this->session->startTransaction();
  }

  public function commitTransaction(): void {
    if ($this->session === null) return;
    try { $this->session->commitTransaction(); }
    finally { $this->session->endSession(); $this->session = null; }
  }

  public function abortTransaction(): void {
    if ($this->session === null) return;
    try { $this->session->abortTransaction(); }
    finally { $this->session->endSession(); $this->session = null; }
  }
}

final class QueryBuilder {
  private OrmManager $orm;
  private string $table;
  private array $wheres = [];
  private array $orders = [];
  private ?int $limitValue = null;
  private ?int $offsetValue = null;
  private array $columns = ['*'];
  private array $joins = [];
  private array $rawWheres = [];
  private array $mongoExtra = [];
  private array $groups = [];
  private array $havings = [];
  private array $preloads = [];
  private array $excludes = [];
  private array $afterFindHooks = [];
  private array $hints = [];
  private bool $distinct = false;
  private bool $withTrashed = false;
  private bool $dryRun = false;
  private bool $withoutMaskingEnabled = false;
  private ?string $cacheKey = null;
  private int $cacheTtl = 300;
  private static array $resultCache = [];

  public function __construct(OrmManager $orm, string $table) {
    $this->orm = $orm;
    $this->table = $table;
  }

  public function from(string $table): self {
    $this->table = $table;
    return $this;
  }

  public function select(string|array ...$columns): self {
    $flat = [];
    foreach ($columns as $column) {
      foreach ((array)$column as $item) $flat[] = $item;
    }
    $this->columns = $flat;
    return $this;
  }

  public function distinct(): self {
    $this->distinct = true;
    return $this;
  }

  public function withTrashed(): self {
    $this->withTrashed = true;
    return $this;
  }

  public function withTrashedIfNeeded(bool $with): self {
    if ($with) return $this->withTrashed();
    $field = slintorm_soft_delete_field(slintorm_model_meta($this->table));
    if ($field !== null && $this->orm->driver() !== 'postgrest') $this->whereNull($field);
    return $this;
  }

  public function whereRaw(string $sql, array $params = []): self {
    $this->rawWheres[] = ['and', $sql, array_values($params)];
    return $this;
  }

  public function orWhereRaw(string $sql, array $params = []): self {
    $this->rawWheres[] = ['or', $sql, array_values($params)];
    return $this;
  }

  public function whereBetween(string $column, array $range): self {
    $this->wheres[] = ['and', $column, 'BETWEEN', array_values($range)];
    return $this;
  }

  public function whereNotBetween(string $column, array $range): self {
    $this->wheres[] = ['and', $column, 'NOT BETWEEN', array_values($range)];
    return $this;
  }

  public function whereColumnsIn(array $columns, array $values): self {
    if (!$columns || !$values) return $this;
    if ($this->orm->driver() === 'mongodb') {
      $or = [];
      foreach ($values as $tuple) {
        $condition = [];
        foreach (array_values($columns) as $i => $column) $condition[(string)$column] = $tuple[$i] ?? null;
        $or[] = $condition;
      }
      $this->mongoExtra = array_merge($this->mongoExtra, ['$or' => $or]);
      return $this;
    }
    $quoted = [];
    foreach ($columns as $column) $quoted[] = slintorm_quote_ident((string)$column, $this->orm->driver());
    $placeholders = [];
    $params = [];
    foreach ($values as $tuple) {
      $row = [];
      foreach (array_values($columns) as $i => $column) {
        $row[] = '?';
        $params[] = $tuple[$i] ?? null;
      }
      $placeholders[] = '(' . implode(', ', $row) . ')';
    }
    return $this->whereRaw('(' . implode(', ', $quoted) . ') IN (' . implode(', ', $placeholders) . ')', $params);
  }

  public function whereRelated(string $path, string $column, mixed $value): self {
    if ($this->orm->driver() === 'mongodb') {
      throw new RuntimeException('whereRelated()/relatedTo() is not supported on MongoDB; use preload() or a SQL driver.');
    }
    if ($this->orm->driver() === 'postgrest') {
      throw new RuntimeException('whereRelated()/relatedTo() is not supported on PostgREST; use preload() or embed filters.');
    }
    $parts = array_values(array_filter(explode('.', $path), fn($part) => $part !== ''));
    if (count($parts) === 0) throw new RuntimeException('whereRelated requires a relation path.');
    $current = slintorm_model_meta($this->table);
    $currentTable = $this->table;
    $steps = [];
    foreach ($parts as $part) {
      $relation = null;
      foreach (slintorm_relations($current) as $candidate) {
        if (!is_array($candidate)) continue;
        if (($candidate['fieldName'] ?? null) === $part) { $relation = $candidate; break; }
      }
      if ($relation === null) throw new RuntimeException('whereRelated: unknown relation "' . $part . '" in path "' . $path . '".');
      $target = slintorm_model_meta((string)($relation['targetModel'] ?? ''));
      $foreignKey = $relation['foreignKey'] ?? ($relation['meta']['foreignKey'] ?? ($relation['meta']['foreignkey'] ?? null));
      if (!is_string($foreignKey) || $foreignKey === '') throw new RuntimeException('whereRelated: relation "' . $part . '" has no foreignKey.');
      $fields = slintorm_model_fields($current);
      $targetTable = slintorm_model_table((string)($relation['targetModel'] ?? ''), $target);
      $steps[] = [
        'targetTable' => $targetTable,
        'targetPK' => slintorm_primary_key($target),
        'foreignKey' => $foreignKey,
        'parentOwnsFK' => array_key_exists($foreignKey, $fields),
        'currentTable' => $currentTable,
        'currentPK' => slintorm_primary_key($current),
      ];
      $current = $target;
      $currentTable = $targetTable;
    }
    $driver = $this->orm->driver();
    $last = $steps[count($steps) - 1];
    $selectCol = $last['parentOwnsFK'] ? $last['targetPK'] : $last['foreignKey'];
    $rows = $this->orm->fetchAll(
      'SELECT ' . slintorm_quote_ident($selectCol, $driver) . ' AS v FROM ' . slintorm_quote_ident($last['targetTable'], $driver)
        . ' WHERE ' . slintorm_quote_ident($column, $driver) . ' = ?',
      [slintorm_normalize_value($value)],
    );
    $ids = [];
    foreach ($rows as $row) $ids[] = $row['v'];
    $ids = array_values(array_unique($ids, SORT_REGULAR));
    if (count($ids) === 0) return $this->whereRaw('1 = 0');
    for ($i = count($steps) - 1; $i >= 1; $i--) {
      $step = $steps[$i];
      $sql = $step['parentOwnsFK']
        ? 'SELECT ' . slintorm_quote_ident($step['currentPK'], $driver) . ' AS v FROM ' . slintorm_quote_ident($step['currentTable'], $driver)
          . ' WHERE ' . slintorm_quote_ident($step['foreignKey'], $driver) . ' IN (' . slintorm_placeholders($ids) . ')'
        : 'SELECT ' . slintorm_quote_ident($step['foreignKey'], $driver) . ' AS v FROM ' . slintorm_quote_ident($step['targetTable'], $driver)
          . ' WHERE ' . slintorm_quote_ident($step['targetPK'], $driver) . ' IN (' . slintorm_placeholders($ids) . ')';
      $rows = $this->orm->fetchAll($sql, $ids);
      $ids = [];
      foreach ($rows as $row) $ids[] = $row['v'];
      $ids = array_values(array_unique($ids, SORT_REGULAR));
      if (count($ids) === 0) return $this->whereRaw('1 = 0');
    }
    $first = $steps[0];
    $rootColumn = $first['parentOwnsFK'] ? $first['foreignKey'] : $first['currentPK'];
    return $this->whereRaw(
      slintorm_quote_ident($this->table, $driver) . '.' . slintorm_quote_ident($rootColumn, $driver)
        . ' IN (' . slintorm_placeholders($ids) . ')',
      $ids,
    );
  }

  public function relatedTo(string $targetModelName, string $column, mixed $value): self {
    $startName = null;
    foreach (slintorm_schema() as $name => $meta) {
      if (!is_array($meta)) continue;
      if (strcasecmp((string)$name, $this->table) === 0 || strcasecmp((string)($meta['table'] ?? ''), $this->table) === 0) {
        $startName = (string)$name;
        break;
      }
    }
    if ($startName === null) throw new RuntimeException('relatedTo: cannot resolve model for table "' . $this->table . '".');
    $queue = [[$startName, []]];
    $visited = [];
    $found = null;
    while (count($queue) > 0) {
      [$modelName, $path] = array_shift($queue);
      if (isset($visited[$modelName])) continue;
      $visited[$modelName] = true;
      $meta = slintorm_model_meta($modelName);
      if (strcasecmp($modelName, $targetModelName) === 0 || strcasecmp(slintorm_model_table($modelName, $meta), $targetModelName) === 0) {
        $found = $path;
        break;
      }
      foreach (slintorm_relations($meta) as $relation) {
        if (!is_array($relation)) continue;
        $target = (string)($relation['targetModel'] ?? '');
        if ($target === '' || isset($visited[$target])) continue;
        $next = $path;
        $next[] = (string)($relation['fieldName'] ?? '');
        $queue[] = [$target, $next];
      }
    }
    if ($found === null) throw new RuntimeException('relatedTo: no relation path found from "' . $startName . '" to "' . $targetModelName . '".');
    return $this->whereRelated(implode('.', $found), $column, $value);
  }

  public function whereLike(string $column, string $value): self {
    $this->wheres[] = ['and', $column, 'LIKE', $value];
    return $this;
  }

  public function whereNotLike(string $column, string $value): self {
    $this->wheres[] = ['and', $column, 'NOT LIKE', $value];
    return $this;
  }

  public function ILike(string $column, string $value): self {
    $this->wheres[] = ['and', $column, 'ILIKE', '%' . $value . '%'];
    return $this;
  }

  public function join(string $table, string $onLeft, string $op, string $onRight): self {
    $clause = 'JOIN ' . slintorm_quote_ident($table, $this->orm->driver()) . ' ON '
      . slintorm_quote_ident($onLeft, $this->orm->driver()) . ' ' . slintorm_operator($op) . ' '
      . slintorm_quote_ident($onRight, $this->orm->driver());
    if (!in_array($clause, $this->joins, true)) $this->joins[] = $clause;
    return $this;
  }

  public function leftJoin(string $table, string $onLeft, string $op, string $onRight): self {
    $clause = 'LEFT JOIN ' . slintorm_quote_ident($table, $this->orm->driver()) . ' ON '
      . slintorm_quote_ident($onLeft, $this->orm->driver()) . ' ' . slintorm_operator($op) . ' '
      . slintorm_quote_ident($onRight, $this->orm->driver());
    if (!in_array($clause, $this->joins, true)) $this->joins[] = $clause;
    return $this;
  }

  public function groupBy(string|array $columns): self {
    foreach ((array)$columns as $column) $this->groups[] = (string)$column;
    return $this;
  }

  public function having(string $sql, array $params = []): self {
    $this->havings[] = [$sql, array_values($params)];
    return $this;
  }

  public function preload(string $relation): self {
    $this->preloads[] = $relation;
    return $this;
  }

  public function exclude(string|array ...$columns): self {
    foreach ($columns as $column) {
      foreach ((array)$column as $item) $this->excludes[] = (string)$item;
    }
    return $this;
  }

  public function cache(string $key, int $ttlSeconds = 300): self {
    $this->cacheKey = $key;
    $this->cacheTtl = $ttlSeconds;
    return $this;
  }

  public static function clearCache(): void {
    self::$resultCache = [];
  }

  public function stream(int $batchSize = 100): \Generator {
    if ($batchSize <= 0) throw new RuntimeException('stream batchSize must be positive');
    $originalLimit = $this->limitValue;
    $originalOffset = $this->offsetValue ?? 0;
    $offset = $originalOffset;
    try {
      while (true) {
        $this->limitValue = $batchSize;
        $this->offsetValue = $offset;
        $rows = $this->get();
        if (count($rows) === 0) break;
        yield $rows;
        $offset += count($rows);
        if (count($rows) < $batchSize) break;
      }
    } finally {
      $this->limitValue = $originalLimit;
      $this->offsetValue = $originalOffset;
    }
  }

  public function withoutMasking(): self {
    $this->withoutMaskingEnabled = true;
    return $this;
  }

  public function afterFind(mixed $hook): self {
    $this->afterFindHooks[] = $hook;
    return $this;
  }

  public function removeExcluded(mixed $value, array $excludes): mixed {
    if (!is_array($value)) return $value;
    if (array_is_list($value)) {
      $out = [];
      foreach ($value as $item) $out[] = $this->removeExcluded($item, $excludes);
      return $out;
    }
    $out = [];
    foreach ($value as $key => $item) {
      if (in_array((string)$key, $excludes, true)) continue;
      $nested = [];
      foreach ($excludes as $exclude) {
        $prefix = (string)$key . '.';
        if (str_starts_with($exclude, $prefix)) $nested[] = substr($exclude, strlen($prefix));
      }
      $out[$key] = is_array($item) ? $this->removeExcluded($item, $nested) : $item;
    }
    return $out;
  }

  public function hint(string $sql): self {
    $this->hints[] = $sql;
    return $this;
  }

  public function indexHint(string ...$indexes): self {
    $quoted = [];
    foreach ($indexes as $index) $quoted[] = slintorm_quote_ident($index, $this->orm->driver());
    $this->hints[] = 'USE INDEX (' . implode(', ', $quoted) . ')';
    return $this;
  }

  public function commentHint(string $comment): self {
    if (str_contains($comment, '*/') || str_contains($comment, '/*')) {
      throw new RuntimeException('Slintorm PHP: unsafe comment hint rejected (contains a comment delimiter).');
    }
    $this->hints[] = '/* ' . $comment . ' */';
    return $this;
  }

  public function dryRun(): self {
    $this->dryRun = true;
    return $this;
  }

  public function paginate(int $page, int $perPage): self {
    $this->limitValue = max(0, $perPage);
    $this->offsetValue = max(0, ($page - 1) * $perPage);
    return $this;
  }

  public function where(string $column, mixed $operatorOrValue = null, mixed $value = self::UNSET): self {
    $operator = '=';
    $actual = $operatorOrValue;
    if ($value !== self::UNSET) {
      $operator = slintorm_operator((string)$operatorOrValue);
      $actual = $value;
    }
    if ($actual === null) return $this->whereNull($column);
    $this->wheres[] = ['and', $column, $operator, $actual];
    return $this;
  }

  public function orWhere(string $column, mixed $operatorOrValue = null, mixed $value = self::UNSET): self {
    $operator = '=';
    $actual = $operatorOrValue;
    if ($value !== self::UNSET) {
      $operator = slintorm_operator((string)$operatorOrValue);
      $actual = $value;
    }
    if ($actual === null) return $this->whereNull($column, 'or');
    $this->wheres[] = ['or', $column, $operator, $actual];
    return $this;
  }

  public function whereIn(string $column, array $values): self {
    if (count($values) === 0) {
      $this->wheres[] = ['and', '1', '=', 0];
      return $this;
    }
    $this->wheres[] = ['and', $column, 'IN', array_values($values)];
    return $this;
  }

  public function whereNotIn(string $column, array $values): self {
    if (count($values) === 0) return $this;
    $this->wheres[] = ['and', $column, 'NOT IN', array_values($values)];
    return $this;
  }

  public function whereNull(string $column, string $boolean = 'and'): self {
    $this->wheres[] = [strtolower($boolean), $column, 'IS NULL', null];
    return $this;
  }

  public function whereNotNull(string $column, string $boolean = 'and'): self {
    $this->wheres[] = [strtolower($boolean), $column, 'IS NOT NULL', null];
    return $this;
  }

  public function orderBy(string $column, string $direction = 'asc'): self {
    $dir = strtoupper($direction) === 'DESC' ? 'DESC' : 'ASC';
    $this->orders[] = [$column, $dir];
    return $this;
  }

  public function limit(int $value): self {
    $this->limitValue = max(0, $value);
    return $this;
  }

  public function offset(int $value): self {
    $this->offsetValue = max(0, $value);
    return $this;
  }

  private function whereSql(array &$params): string {
    if (count($this->wheres) === 0 && count($this->rawWheres) === 0) return '';
    $parts = [];
    $first = true;
    foreach ($this->wheres as $where) {
      [$boolean, $column, $operator, $value] = $where;
      $prefix = $first ? '' : ($boolean === 'or' ? ' OR ' : ' AND ');
      $first = false;
      $quoted = slintorm_quote_ident((string)$column, $this->orm->driver());
      if ($operator === 'IS NULL' || $operator === 'IS NOT NULL') {
        $parts[] = $prefix . $quoted . ' ' . $operator;
        continue;
      }
      if ($operator === 'IN' || $operator === 'NOT IN') {
        $parts[] = $prefix . $quoted . ' ' . $operator . ' (' . slintorm_placeholders($value) . ')';
        foreach ($value as $item) $params[] = slintorm_normalize_value($item);
        continue;
      }
      if ($operator === 'BETWEEN' || $operator === 'NOT BETWEEN') {
        $parts[] = $prefix . $quoted . ' ' . $operator . ' ? AND ?';
        $params[] = slintorm_normalize_value($value[0] ?? null);
        $params[] = slintorm_normalize_value($value[1] ?? null);
        continue;
      }
      if ($operator === 'ILIKE' || $operator === 'NOT ILIKE') {
        $sqlOp = $this->orm->driver() === 'postgres' ? $operator : str_replace('ILIKE', 'LIKE', $operator);
        $parts[] = $prefix . $quoted . ' ' . $sqlOp . ' ?';
        $params[] = slintorm_normalize_value($value);
        continue;
      }
      $parts[] = $prefix . $quoted . ' ' . $operator . ' ?';
      $params[] = slintorm_normalize_value($value);
    }
    foreach ($this->rawWheres as $raw) {
      [$boolean, $sql, $values] = $raw;
      $prefix = $first ? '' : ($boolean === 'or' ? ' OR ' : ' AND ');
      $first = false;
      $parts[] = $prefix . '(' . $sql . ')';
      foreach ($values as $item) $params[] = slintorm_normalize_value($item);
    }
    return ' WHERE ' . implode('', $parts);
  }

  private function selectSql(): string {
    $cols = [];
    foreach ($this->columns as $column) {
      if (!is_string($column)) { $cols[] = (string)$column; continue; }
      if (str_contains($column, '(') || str_contains($column, ' ')) { $cols[] = $column; continue; }
      $cols[] = slintorm_quote_ident($column, $this->orm->driver());
    }
    return implode(', ', $cols);
  }

  private function orderSql(): string {
    if (count($this->orders) === 0) return '';
    $parts = [];
    foreach ($this->orders as [$column, $direction]) {
      $parts[] = slintorm_quote_ident($column, $this->orm->driver()) . ' ' . $direction;
    }
    return ' ORDER BY ' . implode(', ', $parts);
  }

  private function limitSql(): string {
    $sql = '';
    if ($this->limitValue !== null) $sql .= ' LIMIT ' . $this->limitValue;
    if ($this->offsetValue !== null) $sql .= ' OFFSET ' . $this->offsetValue;
    return $sql;
  }

  private function groupSql(): string {
    if (count($this->groups) === 0) return '';
    $parts = [];
    foreach ($this->groups as $column) $parts[] = slintorm_quote_ident($column, $this->orm->driver());
    return ' GROUP BY ' . implode(', ', $parts);
  }

  private function havingSql(array &$params): string {
    if (count($this->havings) === 0) return '';
    $parts = [];
    foreach ($this->havings as [$sql, $values]) {
      $parts[] = '(' . $sql . ')';
      foreach ($values as $item) $params[] = slintorm_normalize_value($item);
    }
    return ' HAVING ' . implode(' AND ', $parts);
  }

  public function toSql(): array {
    $params = [];
    $sql = 'SELECT ' . ($this->distinct ? 'DISTINCT ' : '') . $this->selectSql()
      . ' FROM ' . slintorm_quote_ident($this->table, $this->orm->driver());
    if ($this->joins) $sql .= ' ' . implode(' ', $this->joins);
    $sql .= $this->whereSql($params);
    $sql .= $this->groupSql();
    $sql .= $this->havingSql($params);
    $sql .= $this->orderSql();
    $sql .= $this->limitSql();
    if ($this->hints) {
      $hints = implode(' ', $this->hints);
      $pos = strpos($sql, 'SELECT ');
      if ($pos !== false) $sql = substr($sql, 0, $pos + 7) . $hints . ' ' . substr($sql, $pos + 7);
    }
    return ['sql' => $sql, 'params' => $params];
  }

  private function cachedRows(): ?array {
    if ($this->cacheKey === null) return null;
    $entry = self::$resultCache[$this->cacheKey] ?? null;
    if (!is_array($entry)) return null;
    if (($entry['expires'] ?? 0) < microtime(true)) {
      unset(self::$resultCache[$this->cacheKey]);
      return null;
    }
    return is_array($entry['data'] ?? null) ? $entry['data'] : null;
  }

  private function storeCache(array $rows): void {
    if ($this->cacheKey === null) return;
    self::$resultCache[$this->cacheKey] = [
      'data' => $rows,
      'expires' => microtime(true) + $this->cacheTtl,
    ];
  }

  public function get(): array {
    if ($this->dryRun) {
      if ($this->orm->driver() === 'postgrest') return $this->postgrestCommand('select');
      return $this->toSql();
    }
    $cached = $this->cachedRows();
    if ($cached !== null) return $cached;
    if ($this->orm->driver() === 'postgrest') {
      $result = $this->orm->postgrest()->execute($this->postgrestCommand('select'));
      $rows = $result['rows'];
      $this->storeCache($rows);
      if ($this->preloads) $rows = $this->preloadPostgrestRows($rows);
      return $this->finalizeRows($rows);
    }
    if ($this->orm->driver() === 'mongodb') {
      $command = ['collection' => $this->table, 'action' => 'find', 'filter' => $this->mongoFilter()];
      if ($this->columns !== ['*']) {
        $projection = [];
        foreach ($this->columns as $column) if (is_string($column)) $projection[$column] = 1;
        if ($projection) $command['projection'] = $projection;
      }
      if ($this->orders) {
        $sort = [];
        foreach ($this->orders as [$column, $direction]) $sort[$column] = $direction === 'DESC' ? -1 : 1;
        $command['sort'] = $sort;
      }
      if ($this->offsetValue !== null) $command['skip'] = $this->offsetValue;
      if ($this->limitValue !== null) $command['limit'] = $this->limitValue;
      $rows = $this->orm->mongo()->execute($command)['rows'];
      $this->storeCache($rows);
      if ($this->preloads) $rows = $this->applyPreloads($rows);
      return $this->finalizeRows($rows);
    }
    $built = $this->toSql();
    $rows = $this->orm->fetchAll($built['sql'], $built['params']);
    $this->storeCache($rows);
    if ($this->preloads) $rows = $this->applyPreloads($rows);
    return $this->finalizeRows($rows);
  }

  private function mongoFilter(): array {
    if ($this->rawWheres) throw new RuntimeException('Slintorm PHP: whereRaw() is not supported on MongoDB.');
    if ($this->joins) throw new RuntimeException('Slintorm PHP: join() is not supported on MongoDB.');
    $filter = [];
    $or = [];
    foreach ($this->wheres as $where) {
      [$boolean, $column, $operator, $value] = $where;
      $condition = [];
      switch ($operator) {
        case 'IS NULL': $condition = null; break;
        case 'IS NOT NULL': $condition = ['$ne' => null]; break;
        case 'IN': $condition = ['$in' => array_values($value)]; break;
        case 'NOT IN': $condition = ['$nin' => array_values($value)]; break;
        case 'BETWEEN': $condition = ['$gte' => $value[0] ?? null, '$lte' => $value[1] ?? null]; break;
        case 'NOT BETWEEN': $condition = ['$or' => [['$lt' => $value[0] ?? null], ['$gt' => $value[1] ?? null]]]; break;
        case '=': $condition = $value; break;
        case '!=': case '<>': $condition = ['$ne' => $value]; break;
        case '>': $condition = ['$gt' => $value]; break;
        case '>=': $condition = ['$gte' => $value]; break;
        case '<': $condition = ['$lt' => $value]; break;
        case '<=': $condition = ['$lte' => $value]; break;
        case 'LIKE': case 'ILIKE':
          $condition = ['$regex' => str_replace('%', '.*', (string)$value), '$options' => 'i'];
          break;
        case 'NOT LIKE': case 'NOT ILIKE':
          $condition = ['$not' => ['$regex' => str_replace('%', '.*', (string)$value), '$options' => 'i']];
          break;
        default: $condition = $value;
      }
      if ($boolean === 'or') $or[] = [(string)$column => $condition];
      else $filter[(string)$column] = $condition;
    }
    if ($or) $filter['$or'] = $or;
    if ($this->mongoExtra) $filter = array_merge($filter, $this->mongoExtra);
    $softField = $this->withTrashed ? null : slintorm_soft_delete_field(slintorm_model_meta($this->table));
    if ($softField !== null) $filter[$softField] = null;
    return $filter;
  }

  private function finalizeRows(array $rows): array {
    $meta = slintorm_model_meta($this->table);
    $explicit = $this->columns === ['*'] ? null : array_values(array_filter($this->columns, 'is_string'));
    $encryptionKey = $this->orm->encryptionKey();
    $pk = slintorm_primary_key($meta);
    foreach ($rows as $index => $row) {
      if (!is_array($row)) continue;
      $clean = slintorm_sanitize_row($row, $meta, $explicit, $this->withoutMaskingEnabled);
      $rows[$index] = slintorm_apply_security_on_read(
        $clean,
        $meta,
        $encryptionKey,
        ['table' => $this->table, 'rowId' => $clean[$pk] ?? null],
      );
    }
    if ($this->excludes) {
      foreach ($rows as $index => $row) {
        if (!is_array($row)) continue;
        foreach ($this->excludes as $column) {
          if (!str_contains($column, '.')) unset($rows[$index][$column]);
        }
      }
    }
    foreach ($this->afterFindHooks as $hook) {
      if (!is_callable($hook)) throw new RuntimeException('afterFind hook must be callable.');
      $rows = $hook($rows);
      if (!is_array($rows)) throw new RuntimeException('afterFind hook must return an array of rows.');
    }
    return $rows;
  }

  public function getPaginated(int $page, int $perPage): array {
    if ($this->orm->driver() === 'postgrest') {
      $countCommand = $this->postgrestCommand('select');
      $countCommand['count'] = 'exact';
      $countResult = $this->orm->postgrest()->execute($countCommand);
      $total = (int)($countResult['total'] ?? count($countResult['rows']));
      $this->paginate($page, $perPage);
      return ['data' => $this->get(), 'total' => $total, 'page' => $page, 'lastPage' => max(1, (int)ceil($total / max(1, $perPage)))];
    }
    $countQuery = clone $this;
    $total = $countQuery->count();
    $this->paginate($page, $perPage);
    return ['data' => $this->get(), 'total' => $total, 'page' => $page, 'lastPage' => max(1, (int)ceil($total / max(1, $perPage)))];
  }

  private function postgrestEmbedTree(): array {
    $tree = [];
    foreach ($this->preloads as $path) {
      $parts = explode('.', (string)$path);
      $meta = slintorm_model_meta($this->table);
      $reference = &$tree;
      foreach ($parts as $part) {
        $relation = null;
        foreach (slintorm_relations($meta) as $candidate) {
          if (is_array($candidate) && ($candidate['fieldName'] ?? null) === $part) { $relation = $candidate; break; }
        }
        if ($relation === null) throw new RuntimeException('Slintorm PHP: preload("' . $path . '") is not a relation on ' . $this->table . '.');
        if (!isset($reference[$part])) $reference[$part] = [];
        $reference = &$reference[$part];
        $meta = slintorm_model_meta((string)($relation['targetModel'] ?? ''));
      }
      unset($reference);
    }
    return $tree;
  }

  private function postgrestEmbedSelect(array $tree): array {
    $out = [];
    foreach ($tree as $name => $children) {
      $inner = '*';
      if (is_array($children) && $children) {
        $inner .= ',' . implode(',', $this->postgrestEmbedSelect($children));
      }
      $out[] = $name . '(' . $inner . ')';
    }
    return $out;
  }

  private function postgrestEmbeds(): array {
    $tree = $this->postgrestEmbedTree();
    return $this->postgrestEmbedSelect($tree);
  }

  private function postgrestCommand(string $op, mixed $data = null): array {
    if ($this->rawWheres) throw new RuntimeException('Slintorm PHP: whereRaw() cannot be translated to PostgREST.');
    if ($this->joins) throw new RuntimeException('Slintorm PHP: join() cannot be translated to PostgREST. Use preload() instead.');
    if ($this->groups || $this->havings) throw new RuntimeException('Slintorm PHP: groupBy()/having() cannot be translated to PostgREST.');
    $meta = slintorm_model_meta($this->table);
    $select = $this->columns;
    foreach ($this->postgrestEmbeds() as $embed) $select[] = $embed;
    $filters = [];
    $orFilters = [];
    foreach ($this->wheres as $where) {
      [$boolean, $column, $operator, $value] = $where;
      $entry = ['column' => (string)$column, 'op' => $operator, 'value' => $value];
      if ($operator === 'IS NULL') { $entry = ['column' => (string)$column, 'op' => 'IS', 'value' => null]; }
      elseif ($operator === 'IS NOT NULL') { $entry = ['column' => (string)$column, 'op' => 'NOT IS', 'value' => null]; }
      elseif ($operator === 'BETWEEN' || $operator === 'NOT BETWEEN') {
        $entries = [
          ['column' => (string)$column, 'op' => $operator === 'BETWEEN' ? '>=' : '<', 'value' => $value[0] ?? null],
          ['column' => (string)$column, 'op' => $operator === 'BETWEEN' ? '<=' : '>', 'value' => $value[1] ?? null],
        ];
        if ($boolean === 'or') $orFilters[] = $entries; else foreach ($entries as $item) $filters[] = $item;
        continue;
      }
      if ($boolean === 'or') $orFilters[] = [$entry];
      else $filters[] = $entry;
    }
    $softField = $this->withTrashed ? null : slintorm_soft_delete_field($meta);
    if ($softField !== null) $filters[] = ['column' => $softField, 'op' => 'IS', 'value' => null];
    $command = [
      'op' => $op,
      'table' => $this->table,
      'select' => $select,
      'filters' => $filters,
      'orFilters' => $orFilters ?: null,
      'order' => $this->orders ? array_map(fn($order) => ['column' => $order[0], 'dir' => strtolower($order[1])], $this->orders) : null,
      'limit' => $this->limitValue,
      'offset' => $this->offsetValue,
      'returning' => $op !== 'select',
    ];
    if ($data !== null) $command['data'] = $data;
    return $command;
  }

  private function preloadPostgrestRows(array $rows): array {
    return $rows;
  }

  private function applyPreloads(array $rows): array {
    if (!$rows) return $rows;
    $meta = slintorm_model_meta($this->table);
    if (!slintorm_relations($meta)) return $rows;
    $grouped = [];
    foreach ($this->preloads as $path) {
      $parts = explode('.', $path);
      $root = array_shift($parts);
      if (!isset($grouped[$root])) $grouped[$root] = [];
      if ($parts) $grouped[$root][] = implode('.', $parts);
    }
    $parentPk = slintorm_primary_key($meta);
    foreach (array_keys($grouped) as $fieldName) {
      $relation = null;
      foreach (slintorm_relations($meta) as $candidate) {
        if (is_array($candidate) && ($candidate['fieldName'] ?? null) === $fieldName) { $relation = $candidate; break; }
      }
      if ($relation === null) {
        $known = [];
        foreach (slintorm_relations($meta) as $candidate) if (is_array($candidate)) $known[] = (string)($candidate['fieldName'] ?? '');
        throw new RuntimeException('Slintorm PHP: preload("' . $fieldName . '") is not a relation on ' . $this->table . '. Known relations: ' . implode(', ', $known) . '.');
      }
      $kind = (string)($relation['kind'] ?? '');
      $targetName = (string)($relation['targetModel'] ?? '');
      $targetMeta = slintorm_model_meta($targetName);
      if (!$targetMeta) { foreach ($rows as $i => $row) $rows[$i][$fieldName] = $kind === 'onetomany' || $kind === 'manytomany' ? [] : null; continue; }
      $targetTable = slintorm_model_table($targetName, $targetMeta);
      $targetPk = slintorm_primary_key($targetMeta);
      $foreignKey = (string)($relation['foreignKey'] ?? '');
      $relatedKey = (string)($relation['relatedKey'] ?? $targetPk);
      $nested = $grouped[$fieldName];
      $relatedRows = [];
      if ($kind === 'onetomany') {
        $ids = [];
        foreach ($rows as $row) if (isset($row[$parentPk])) $ids[$row[$parentPk]] = true;
        if ($ids) $relatedRows = (new QueryBuilder($this->orm, $targetTable))->from($targetTable)->whereIn($foreignKey, array_keys($ids))->get();
        if ($nested && $relatedRows) {
          $child = (new QueryBuilder($this->orm, $targetTable))->from($targetTable);
          $child->preloads = $nested;
          $relatedRows = $child->get();
        }
        $map = [];
        foreach ($relatedRows as $related) $map[(string)($related[$foreignKey] ?? '')][] = $related;
        foreach ($rows as $i => $row) $rows[$i][$fieldName] = $map[(string)($row[$parentPk] ?? '')] ?? [];
      } elseif ($kind === 'manytoone' || $kind === 'onetoone') {
        $parentHasFk = $kind === 'manytoone' || ($rows && array_key_exists($foreignKey, $rows[0]));
        $lookup = $parentHasFk ? $foreignKey : $parentPk;
        $targetLookup = $parentHasFk ? $targetPk : $foreignKey;
        $ids = [];
        foreach ($rows as $row) if (isset($row[$lookup])) $ids[(string)$row[$lookup]] = true;
        if ($ids) $relatedRows = (new QueryBuilder($this->orm, $targetTable))->from($targetTable)->whereIn($targetLookup, array_map(fn($v) => ctype_digit((string)$v) ? (int)$v : $v, array_keys($ids)))->get();
        if ($nested && $relatedRows) {
          $child = (new QueryBuilder($this->orm, $targetTable))->from($targetTable);
          $child->preloads = $nested;
          $relatedRows = $child->get();
        }
        $map = [];
        foreach ($relatedRows as $related) $map[(string)($related[$targetLookup] ?? '')] = $related;
        foreach ($rows as $i => $row) $rows[$i][$fieldName] = $map[(string)($row[$lookup] ?? '')] ?? null;
      } elseif ($kind === 'manytomany') {
        $through = (string)($relation['through'] ?? '');
        $ids = [];
        foreach ($rows as $row) if (isset($row[$parentPk])) $ids[(string)$row[$parentPk]] = true;
        if ($ids && $through !== '' && $foreignKey !== '' && $relatedKey !== '') {
          $junction = (new QueryBuilder($this->orm, $through))->from($through)->whereIn($foreignKey, array_keys($ids))->get();
          $targetIds = [];
          foreach ($junction as $j) if (isset($j[$relatedKey])) $targetIds[(string)$j[$relatedKey]] = true;
          if ($targetIds) $relatedRows = (new QueryBuilder($this->orm, $targetTable))->from($targetTable)->whereIn($targetPk, array_keys($targetIds))->get();
          if ($nested && $relatedRows) {
            $child = (new QueryBuilder($this->orm, $targetTable))->from($targetTable);
            $child->preloads = $nested;
            $relatedRows = $child->get();
          }
          $targetMap = [];
          foreach ($relatedRows as $related) $targetMap[(string)($related[$targetPk] ?? '')] = $related;
          $parentMap = [];
          foreach ($junction as $j) {
            $parentId = (string)($j[$foreignKey] ?? '');
            $targetId = (string)($j[$relatedKey] ?? '');
            if (isset($targetMap[$targetId])) $parentMap[$parentId][] = $targetMap[$targetId];
          }
          foreach ($rows as $i => $row) $rows[$i][$fieldName] = $parentMap[(string)($row[$parentPk] ?? '')] ?? [];
        } else {
          foreach ($rows as $i => $row) $rows[$i][$fieldName] = [];
        }
      }
    }
    return $rows;
  }

  public function first(): ?array {
    $clone = clone $this;
    $clone->limit(1);
    $rows = $clone->get();
    return $rows[0] ?? null;
  }

  public function count(string $column = '*'): int {
    if ($this->orm->driver() === 'postgrest') {
      $command = $this->postgrestCommand('select');
      $command['count'] = 'exact';
      $command['limit'] = null;
      $command['offset'] = null;
      $result = $this->orm->postgrest()->execute($command);
      return (int)($result['total'] ?? count($result['rows']));
    }
    if ($this->orm->driver() === 'mongodb') {
      $result = $this->orm->mongo()->execute(['collection' => $this->table, 'action' => 'count', 'filter' => $this->mongoFilter()]);
      return (int)($result['rows'][0]['count'] ?? 0);
    }
    $clone = clone $this;
    $clone->columns = ['COUNT(' . ($column === '*' ? '*' : slintorm_quote_ident($column, $this->orm->driver())) . ') AS aggregate'];
    $row = $clone->first();
    return (int)($row['aggregate'] ?? 0);
  }

  public function exists(): bool {
    return $this->count() > 0;
  }

  public function countDistinct(string $column): int {
    if ($this->orm->driver() === 'mongodb') {
      $pipeline = [];
      $filter = $this->mongoFilter();
      if (count($filter) > 0) $pipeline[] = ['$match' => (object)$filter];
      $pipeline[] = ['$group' => ['_id' => '$' . $column]];
      $pipeline[] = ['$count' => 'count'];
      $result = $this->orm->mongo()->execute(['collection' => $this->table, 'action' => 'aggregate', 'pipeline' => $pipeline]);
      return (int)($result['rows'][0]['count'] ?? 0);
    }
    if ($this->orm->driver() === 'postgrest') {
      $clone = clone $this;
      $clone->columns = [$column];
      $clone->distinct = true;
      return count($clone->get());
    }
    $clone = clone $this;
    $clone->columns = ['COUNT(DISTINCT ' . slintorm_quote_ident($column, $this->orm->driver()) . ') AS aggregate'];
    $row = $clone->first();
    return (int)($row['aggregate'] ?? 0);
  }

  public function value(string $column): mixed {
    $clone = clone $this;
    $clone->select($column);
    $row = $clone->first();
    return $row[$column] ?? null;
  }

  public function pluck(string $column): array {
    $clone = clone $this;
    $clone->select($column);
    $rows = $clone->get();
    $out = [];
    foreach ($rows as $row) $out[] = $row[$column] ?? null;
    return $out;
  }

  public function insert(mixed $data): array {
    $data = slintorm_data($data);
    $meta = slintorm_model_meta($this->table);
    slintorm_fill_random($data, $meta, $this->orm->driver());
    slintorm_validate_annotations($data, $meta);
    $pk = slintorm_primary_key($meta);
    $data = slintorm_apply_security_on_write(
      $data,
      $meta,
      $this->orm->encryptionKey(),
      ['table' => $this->table, 'rowId' => $data[$pk] ?? null],
    );
    $data = slintorm_prepare_values($data, $meta, true);
    if (count($data) === 0) throw new RuntimeException('Slintorm: insert requires at least one column.');
    if ($this->orm->driver() === 'postgrest') {
      $result = $this->orm->postgrest()->execute($this->postgrestCommand('insert', $data));
      return $result['rows'][0] ?? $data;
    }
    if ($this->orm->driver() === 'mongodb') {
      $result = $this->orm->mongo()->execute(['collection' => $this->table, 'action' => 'insert', 'data' => [$data]]);
      return $result['rows'][0] ?? $data;
    }
    $columns = array_keys($data);
    $params = array_values($data);
    $sql = 'INSERT INTO ' . slintorm_quote_ident($this->table, $this->orm->driver())
      . ' (' . implode(', ', array_map(fn($c) => slintorm_quote_ident($c, $this->orm->driver()), $columns)) . ')'
      . ' VALUES (' . slintorm_placeholders($params) . ')';
    $this->orm->execute($sql, $params);
    $pk = slintorm_primary_key($meta);
    if (!array_key_exists($pk, $data)) {
      $id = $this->orm->lastInsertId();
      if ($id !== '0' && $id !== '') $data[$pk] = ctype_digit($id) ? (int)$id : $id;
    }
    return $data;
  }

  private function primaryKeyFromWheres(string $pk): mixed {
    foreach ($this->wheres as $where) {
      if (($where[1] ?? null) === $pk && in_array((string)($where[2] ?? '='), ['=', 'IS'], true)) return $where[3] ?? null;
    }
    return null;
  }

  public function update(mixed $data): int {
    $data = slintorm_data($data);
    if (count($data) === 0) return 0;
    $meta = slintorm_model_meta($this->table);
    slintorm_validate_annotations($data, $meta);
    $pk = slintorm_primary_key($meta);
    $data = slintorm_apply_security_on_write(
      $data,
      $meta,
      $this->orm->encryptionKey(),
      ['table' => $this->table, 'rowId' => $data[$pk] ?? $this->primaryKeyFromWheres($pk)],
    );
    $data = slintorm_prepare_values($data, $meta, false);
    if ($this->orm->driver() === 'postgrest') {
      $result = $this->orm->postgrest()->execute($this->postgrestCommand('update', $data));
      return (int)$result['changes'];
    }
    if ($this->orm->driver() === 'mongodb') {
      $result = $this->orm->mongo()->execute(['collection' => $this->table, 'action' => 'update', 'filter' => $this->mongoFilter(), 'data' => $data]);
      return (int)$result['changes'];
    }
    $sets = [];
    $params = [];
    foreach ($data as $column => $value) {
      $sets[] = slintorm_quote_ident($column, $this->orm->driver()) . ' = ?';
      $params[] = $value;
    }
    $where = $this->whereSql($params);
    $sql = 'UPDATE ' . slintorm_quote_ident($this->table, $this->orm->driver()) . ' SET ' . implode(', ', $sets) . $where;
    return $this->orm->execute($sql, $params);
  }

  public function delete(): int {
    if ($this->orm->driver() === 'postgrest') {
      return (int)$this->orm->postgrest()->execute($this->postgrestCommand('delete'))['changes'];
    }
    if ($this->orm->driver() === 'mongodb') {
      return (int)$this->orm->mongo()->execute(['collection' => $this->table, 'action' => 'delete', 'filter' => $this->mongoFilter()])['changes'];
    }
    $params = [];
    $where = $this->whereSql($params);
    $sql = 'DELETE FROM ' . slintorm_quote_ident($this->table, $this->orm->driver()) . $where;
    return $this->orm->execute($sql, $params);
  }

  public function sum(string $column): float {
    return $this->aggregate('SUM', $column);
  }

  public function avg(string $column): ?float {
    $value = $this->aggregateRaw('AVG', $column);
    return $value === null ? null : (float)$value;
  }

  public function min(string $column): mixed {
    return $this->aggregateRaw('MIN', $column);
  }

  public function max(string $column): mixed {
    return $this->aggregateRaw('MAX', $column);
  }

  private function aggregate(string $fn, string $column): float {
    return (float)($this->aggregateRaw($fn, $column) ?? 0);
  }

  private function aggregateRaw(string $fn, string $column): mixed {
    $clone = clone $this;
    $clone->columns = [$fn . '(' . slintorm_quote_ident($column, $this->orm->driver()) . ') AS aggregate'];
    $row = $clone->first();
    return $row['aggregate'] ?? null;
  }

  public const UNSET = '__slintorm_unset__';
}

final class DBProxy {
  public function __construct(private OrmManager $orm) {}
  public function __get(string $name): Model {
    return $this->orm->model($name);
  }
  public function __isset(string $name): bool {
    return true;
  }
}

final class Model {
  public function __construct(private OrmManager $orm, private string $name) {}

  public function name(): string { return $this->name; }
  public function meta(): array { return slintorm_model_meta($this->name); }
  public function table(): string { return slintorm_model_table($this->name, $this->meta()); }
  public function primaryKey(): string { return slintorm_primary_key($this->meta()); }
  public function fields(): array { return slintorm_model_fields($this->meta()); }

  public function query(): QueryBuilder {
    return (new QueryBuilder($this->orm, $this->table()))->from($this->table());
  }

  private function withFilter(QueryBuilder $query, mixed $filter, mixed $opts = []): QueryBuilder {
    foreach (slintorm_data($filter) as $column => $value) {
      if (is_array($value) && isset($value['op']) && array_key_exists('value', $value)) {
        $query->where((string)$column, (string)$value['op'], $value['value']);
      } else {
        $query->where((string)$column, $value);
      }
    }
    $opts = slintorm_data($opts);
    if (empty($opts['withTrashed'])) $query->withTrashedIfNeeded(false);
    else $query->withTrashed();
    return $query;
  }

  public function all(array|object $filter = []): array { return $this->getAll($filter); }
  public function get(mixed $filter = [], mixed $opts = []): ?array {
    return $this->withFilter($this->query(), $filter, $opts)->first();
  }
  public function getAll(mixed $filter = [], mixed $opts = []): array {
    return $this->withFilter($this->query(), $filter, $opts)->get();
  }
  public function first(mixed $filter = [], mixed $opts = []): ?array {
    return $this->withFilter($this->query(), $filter, $opts)->first();
  }
  public function count(mixed $filter = null, mixed $opts = []): int {
    return $this->withFilter($this->query(), $filter ?? [], $opts)->count();
  }
  public function exists(mixed $filter = null, mixed $opts = []): bool {
    return $this->withFilter($this->query(), $filter ?? [], $opts)->exists();
  }

  public function validate(mixed $data, mixed $rules): void {
    slintorm_validate_rules(slintorm_data($data), slintorm_data($rules));
  }

  public function check(mixed $data, mixed $rules): ?array {
    try { $this->validate($data, $rules); return null; }
    catch (ValidationError $e) { return $e->errors; }
  }

  public function useDb(string $name): Model {
    $database = $this->orm->resolveDb($name);
    if ($database === null) throw new RuntimeException('Database "' . $name . '" not found. Register it with addDatabase().');
    return new Model($database, $this->name);
  }

  private function polyFields(): array {
    $typeField = null;
    $idField = null;
    foreach (slintorm_model_fields($this->meta()) as $field => $definition) {
      if (!is_array($definition)) continue;
      $fieldMeta = is_array($definition['meta'] ?? null) ? $definition['meta'] : [];
      if (slintorm_meta_has($fieldMeta, 'polymorphicType')) $typeField = (string)$field;
      if (slintorm_meta_has($fieldMeta, 'polymorphicId')) $idField = (string)$field;
    }
    return [$typeField, $idField];
  }

  private function morphTarget(string $value): ?array {
    $schema = slintorm_schema();
    $lower = strtolower($value);
    foreach ($schema as $modelName => $definition) {
      if (!is_array($definition)) continue;
      $table = (string)($definition['table'] ?? strtolower((string)$modelName));
      if (strtolower((string)$modelName) === $lower || strtolower($table) === $lower) return [(string)$modelName, $definition];
    }
    return null;
  }

  public function morphTo(?string $typeField = null, ?string $idField = null): ?array {
    $row = $this->query()->first();
    if ($row === null) return null;
    [$typeF, $idF] = $this->polyFields();
    $morphType = $row[$typeField ?? $typeF ?? 'commentableType'] ?? null;
    $morphId = $row[$idField ?? $idF ?? 'commentableId'] ?? null;
    if ($morphType === null || $morphType === '' || $morphId === null || $morphId === '') return null;
    $target = $this->morphTarget((string)$morphType);
    if ($target === null) return null;
    [$modelName, $definition] = $target;
    $model = new Model($this->orm, $modelName);
    return $model->query()->where(slintorm_primary_key($definition), $morphId)->first();
  }

  public function morphMany(string $morphValue, ?string $typeField = null): array {
    [$typeF] = $this->polyFields();
    $resolvedType = $typeField ?? $typeF ?? 'commentableType';
    return $this->query()->where($resolvedType, $morphValue)->get();
  }

  public function sum(string $column, mixed $filter = []): float {
    return $this->withFilter($this->query(), $filter)->sum($column);
  }

  public function avg(string $column, mixed $filter = []): ?float {
    return $this->withFilter($this->query(), $filter)->avg($column);
  }

  public function min(string $column, mixed $filter = []): mixed {
    return $this->withFilter($this->query(), $filter)->min($column);
  }

  public function max(string $column, mixed $filter = []): mixed {
    return $this->withFilter($this->query(), $filter)->max($column);
  }

  public function countDistinct(string $column, mixed $filter = []): int {
    return $this->withFilter($this->query(), $filter)->countDistinct($column);
  }

  public function truncate(): void {
    if ($this->orm->driver() === 'postgrest') {
      $pk = $this->primaryKey();
      foreach ($this->query()->select($pk)->get() as $row) {
        $this->query()->where($pk, $row[$pk])->delete();
      }
      return;
    }
    $this->query()->delete();
  }

  public function updateMany(mixed $filter, mixed $data): int {
    $filter = slintorm_data($filter);
    $data = slintorm_data($data);
    if (count($filter) === 0) throw new RuntimeException('updateMany filter cannot be empty');
    if (count($data) === 0) throw new RuntimeException('updateMany data cannot be empty');
    return $this->withFilter($this->query(), $filter, ['withTrashed' => true])->update($data);
  }

  public function deleteMany(mixed $filter): int {
    $filter = slintorm_data($filter);
    if (count($filter) === 0) throw new RuntimeException('deleteMany filter cannot be empty');
    return $this->withFilter($this->query(), $filter, ['withTrashed' => true])->delete();
  }

  public function findOrCreate(mixed $filter, mixed $defaults): array {
    $existing = $this->withFilter($this->query(), $filter)->first();
    if ($existing !== null) return ['record' => $existing, 'created' => false];
    return ['record' => $this->create(slintorm_data($defaults)), 'created' => true];
  }

  public function firstOrInit(mixed $filter, mixed $defaults = []): array {
    $existing = $this->withFilter($this->query(), $filter)->first();
    if ($existing !== null) return $existing;
    return array_merge(slintorm_data($defaults), slintorm_data($filter));
  }

  public function findInBatches(mixed $filter, int $batchSize, mixed $callback): void {
    if ($batchSize <= 0) throw new RuntimeException('batchSize must be positive');
    $page = 1;
    do {
      $query = $this->query();
      if ($filter !== null) $query = $this->withFilter($query, $filter);
      $rows = $query->paginate($page, $batchSize)->get();
      if (count($rows) > 0) {
        if (!is_callable($callback)) throw new RuntimeException('findInBatches callback must be callable');
        $callback($rows, $page);
      }
      $page++;
    } while (count($rows) >= $batchSize);
  }

  public function restore(mixed $filter = []): void {
    $field = slintorm_soft_delete_field($this->meta()) ?? 'deletedAt';
    $filter = slintorm_data($filter);
    if (count($filter) === 0) throw new RuntimeException('restore filter cannot be empty');
    $this->withFilter($this->query(), $filter, ['withTrashed' => true])->update([$field => null]);
  }

  public function withOne(mixed $relation): mixed {
    $row = $this->query()->preload((string)$relation)->first();
    return $row === null ? null : ($row[(string)$relation] ?? null);
  }

  public function withMany(mixed $relation): array {
    $row = $this->query()->preload((string)$relation)->first();
    return $row === null ? [] : ($row[(string)$relation] ?? []);
  }

  public function find(mixed $id, mixed $opts = []): ?array {
    return $this->withFilter($this->query()->where($this->primaryKey(), $id), [], $opts)->first();
  }

  public function findOrFail(mixed $id, mixed $opts = []): array {
    $row = $this->find($id, $opts);
    if ($row === null) throw new RuntimeException('Slintorm: ' . $this->name . ' not found.');
    return $row;
  }

  public function where(string $column, mixed $operatorOrValue = null, mixed $value = QueryBuilder::UNSET): QueryBuilder {
    return $this->query()->where($column, $operatorOrValue, $value);
  }

  public function orWhere(string $column, mixed $operatorOrValue = null, mixed $value = QueryBuilder::UNSET): QueryBuilder {
    return $this->query()->orWhere($column, $operatorOrValue, $value);
  }

  public function whereIn(string $column, array $values): QueryBuilder {
    return $this->query()->whereIn($column, $values);
  }

  public function orderBy(string $column, string $direction = 'asc'): QueryBuilder {
    return $this->query()->orderBy($column, $direction);
  }

  public function limit(int $value): QueryBuilder { return $this->query()->limit($value); }
  public function offset(int $value): QueryBuilder { return $this->query()->offset($value); }

  public function create(mixed $data): array {
    return $this->query()->insert($data);
  }

  public function insert(mixed $data): array {
    return $this->create($data);
  }

  public function insertMany(array $items): array {
    $rows = [];
    foreach ($items as $item) $rows[] = $this->create($item);
    return $rows;
  }

  /**
   * Node parity: update(where, data) updates every row matching 'where' and
   * returns the updated record (null when nothing matched). The legacy
   * single-argument form update(data) — primary key inside 'data' — keeps
   * working and keeps returning the affected row count.
   */
  public function update(mixed $filter, mixed $data = null): mixed {
    $filter = slintorm_data($filter);
    if ($data === null) {
      $pk = $this->primaryKey();
      if (!array_key_exists($pk, $filter)) throw new RuntimeException('Slintorm: update requires the primary key "' . $pk . '".');
      $id = $filter[$pk];
      unset($filter[$pk]);
      return $this->query()->where($pk, $id)->update($filter);
    }
    $data = slintorm_data($data);
    if (count($filter) === 0) throw new RuntimeException("Slintorm: Update 'where' condition required");
    if (count($data) === 0) throw new RuntimeException('Slintorm: Update data cannot be empty');
    $query = $this->query();
    foreach ($filter as $column => $value) $query->where((string)$column, $value);
    $query->update($data);
    return $this->get($filter);
  }

  public function upsert(mixed $filter, mixed $data): string {
    $filter = slintorm_data($filter);
    $data = slintorm_data($data);
    $query = $this->query();
    foreach ($filter as $column => $value) $query->where((string)$column, $value);
    $existing = $query->first();
    if ($existing !== null) {
      $update = $data;
      if (count($filter) > 0) $update = array_merge($update, $filter);
      $this->query()->where($this->primaryKey(), $existing[$this->primaryKey()])->update($update);
      return 'updated';
    }
    foreach ($filter as $column => $value) {
      if (!array_key_exists((string)$column, $data)) $data[(string)$column] = $value;
    }
    $this->create($data);
    return 'inserted';
  }

  public function firstOrCreate(mixed $filter, mixed $data = []): array {
    $existing = $this->withFilter($this->query(), $filter)->first();
    if ($existing !== null) return $existing;
    return $this->create(array_merge(slintorm_data($filter), slintorm_data($data)));
  }

  public function updateOrCreate(mixed $filter, mixed $data): array {
    $existing = $this->withFilter($this->query(), $filter)->first();
    if ($existing !== null) {
      $update = array_merge(slintorm_data($filter), slintorm_data($data));
      $this->query()->where($this->primaryKey(), $existing[$this->primaryKey()])->update($update);
      return $this->find($existing[$this->primaryKey()]) ?? $existing;
    }
    return $this->create(array_merge(slintorm_data($filter), slintorm_data($data)));
  }

  public function paginate(int $page, int $perPage): array {
    return $this->query()->getPaginated($page, $perPage);
  }

  /**
   * Node parity: delete(filter) removes (or soft-deletes) every row matching
   * the filter and returns the affected row count. The legacy scalar form
   * delete(id) keeps working.
   */
  public function delete(mixed $idOrFilter): int {
    if (is_array($idOrFilter) || is_object($idOrFilter)) {
      $filter = slintorm_data($idOrFilter);
      if (count($filter) === 0) throw new RuntimeException('Slintorm: Delete filter cannot be empty');
      return $this->deleteWhere($filter);
    }
    $softField = slintorm_soft_delete_field($this->meta());
    if ($softField !== null) {
      return $this->query()->where($this->primaryKey(), $idOrFilter)->update([$softField => slintorm_now()]);
    }
    return $this->query()->where($this->primaryKey(), $idOrFilter)->delete();
  }

  public function hardDelete(mixed $id): int {
    return $this->query()->where($this->primaryKey(), $id)->delete();
  }

  public function deleteWhere(mixed $where): int {
    $softField = slintorm_soft_delete_field($this->meta());
    if ($softField !== null) {
      $query = $this->withFilter($this->query(), $where);
      return $query->update([$softField => slintorm_now()]);
    }
    $query = $this->withFilter($this->query(), $where);
    return $query->delete();
  }

  public function updateWhere(mixed $where, mixed $data): int {
    $query = $this->withFilter($this->query(), $where);
    return $query->update($data);
  }

  public function preload(mixed $relation): array {
    $rows = $this->query()->preload((string)$relation)->get();
    return $rows;
  }
}

final class OrmManager {
  public array $cfg;
  private ?PDO $pdo = null;
  private string $driverName;
  private array $schema;
  private ?DBProxy $dbProxy = null;
  private ?PostgrestTransport $postgrestTransport = null;
  private ?ProxyTransport $proxyTransport = null;
  private ?MongoTransport $mongoTransport = null;
  private string $proxyLastId = '';
  private array $databases = [];

  public function __construct(array|object $cfg = []) {
    $cfg = is_array($cfg) ? $cfg : (array)$cfg;
    $this->cfg = $cfg;
    $this->schema = is_array($cfg['schema'] ?? null) ? $cfg['schema'] : slintorm_schema();
    $this->driverName = slintorm_driver($cfg);
  }

  public function driver(): string { return $this->driverName; }
  public function schema(): array { return $this->schema; }
  public function encryptionKey(): ?string {
    $key = $this->cfg['encryptionKey'] ?? slintorm_env('SLINTORM_ENCRYPTION_KEY', null);
    return is_string($key) && $key !== '' ? $key : null;
  }
  public function addDatabase(string $name, array $cfg = []): self {
    if (!isset($cfg['schema']) && $this->schema) $cfg['schema'] = $this->schema;
    $this->databases[$name] = new OrmManager($cfg);
    return $this;
  }
  public function getDatabase(string $name): ?OrmManager { return $this->databases[$name] ?? null; }
  public function removeDatabase(string $name): bool {
    if (!isset($this->databases[$name])) return false;
    unset($this->databases[$name]);
    return true;
  }
  public function resolveDb(string $name): ?OrmManager { return $this->databases[$name] ?? null; }
  public function execOn(string $name, string $sql, array $params = []): int {
    $database = $this->resolveDb($name);
    if ($database === null) throw new RuntimeException('Database "' . $name . '" not found. Register it with addDatabase().');
    return $database->execute($sql, $params);
  }
  public function postgrest(): PostgrestTransport {
    if (!$this->postgrestTransport instanceof PostgrestTransport) $this->postgrestTransport = new PostgrestTransport($this->cfg);
    return $this->postgrestTransport;
  }
  public function mongo(): MongoTransport {
    if (!$this->mongoTransport instanceof MongoTransport) $this->mongoTransport = new MongoTransport($this->cfg);
    return $this->mongoTransport;
  }
  public function proxy(): ?ProxyTransport {
    $url = (string)($this->cfg['proxyUrl'] ?? slintorm_env('VESK_PROXY_URL', '') ?? '');
    if ($url === '') return null;
    if (!$this->proxyTransport instanceof ProxyTransport) $this->proxyTransport = new ProxyTransport($this->cfg);
    return $this->proxyTransport;
  }
  public function pdo(): PDO {
    if ($this->pdo instanceof PDO) return $this->pdo;
    if ($this->driverName === 'mongodb') throw new RuntimeException('Slintorm PHP: MongoDB uses MongoTransport, not PDO.');
    if ($this->driverName === 'postgrest') throw new RuntimeException('Slintorm PHP: PostgREST uses PostgrestTransport, not PDO.');
    $dsn = slintorm_dsn($this->driverName, $this->cfg);
    [$urlUser, $urlPass] = slintorm_url_credentials(slintorm_database_url($this->cfg));
    $user = (string)($this->cfg['user'] ?? slintorm_env('VESK_DB_USER', '') ?? '');
    $pass = (string)($this->cfg['password'] ?? slintorm_env('VESK_DB_PASS', '') ?? '');
    if ($user === '') $user = $urlUser;
    if ($pass === '') $pass = $urlPass;
    $this->pdo = new PDO($dsn, $user, $pass, [
      PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
      PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
      PDO::ATTR_EMULATE_PREPARES => false,
    ]);
    return $this->pdo;
  }

  public function __get(string $name): mixed {
    if ($name === 'DB') {
      if (!$this->dbProxy instanceof DBProxy) $this->dbProxy = new DBProxy($this);
      return $this->dbProxy;
    }
    if ($name === 'adapter' || $name === 'orm') return $this;
    return $this->model($name);
  }

  public function model(string $name): Model {
    return new Model($this, $name);
  }

  public function defineModel(string $table, ?string $modelName = null, mixed $hooks = null): Model {
    $name = $modelName ?? $table;
    if ($name !== '' && isset($this->schema[$name]) && is_array($this->schema[$name]) && !isset($this->schema[$name]['table'])) {
      $this->schema[$name]['table'] = $table;
    }
    return $this->model($name);
  }

  public function table(string $table): QueryBuilder {
    return (new QueryBuilder($this, $table))->from($table);
  }

  public function query(): QueryBuilder {
    throw new RuntimeException('Slintorm: call orm.table("name") or orm.DB.Model.query().');
  }

  public function fetchAll(string $sql, array $params = []): array {
    if ($this->driverName === 'postgrest' || $this->driverName === 'mongodb') {
      throw new RuntimeException('Slintorm PHP: raw SQL is not available on the ' . $this->driverName . ' transport.');
    }
    $proxy = $this->proxy();
    if ($proxy !== null) {
      $result = $proxy->execute($sql, $params);
      if (isset($result['lastID']) && $result['lastID'] !== null) $this->proxyLastId = (string)$result['lastID'];
      return $result['rows'];
    }
    $stmt = $this->pdo()->prepare($sql);
    slintorm_bind($stmt, $params);
    $stmt->execute();
    return $stmt->fetchAll();
  }

  public function execute(string $sql, array $params = []): int {
    if ($this->driverName === 'postgrest' || $this->driverName === 'mongodb') {
      throw new RuntimeException('Slintorm PHP: raw SQL is not available on the ' . $this->driverName . ' transport.');
    }
    $proxy = $this->proxy();
    if ($proxy !== null) {
      $result = $proxy->execute($sql, $params);
      if (isset($result['lastID']) && $result['lastID'] !== null) $this->proxyLastId = (string)$result['lastID'];
      return $result['changes'];
    }
    $stmt = $this->pdo()->prepare($sql);
    slintorm_bind($stmt, $params);
    $stmt->execute();
    return $stmt->rowCount();
  }

  public function lastInsertId(): string {
    if ($this->proxy() !== null) return $this->proxyLastId;
    return (string)$this->pdo()->lastInsertId();
  }

  public function transaction(callable $fn): mixed {
    if ($this->driverName === 'postgrest') {
      throw new RuntimeException('Slintorm PHP: PostgREST does not support multi-statement transactions.');
    }
    if ($this->driverName === 'mongodb') {
      $mongo = $this->mongo();
      $mongo->beginTransaction();
      try {
        $result = $fn($this);
        $mongo->commitTransaction();
        return $result;
      } catch (Throwable $e) {
        $mongo->abortTransaction();
        throw $e;
      }
    }
    if ($this->proxy() !== null) {
      $this->execute('BEGIN');
      try {
        $result = $fn($this);
        $this->execute('COMMIT');
        return $result;
      } catch (Throwable $e) {
        $this->execute('ROLLBACK');
        throw $e;
      }
    }
    $pdo = $this->pdo();
    $pdo->beginTransaction();
    try {
      $result = $fn($this);
      $pdo->commit();
      return $result;
    } catch (Throwable $e) {
      if ($pdo->inTransaction()) $pdo->rollBack();
      throw $e;
    }
  }

  public function savepoint(string $name = ''): void {
    $this->execute('SAVEPOINT ' . ($name !== '' ? $name : 'sp_' . bin2hex(random_bytes(4))));
  }

  public function rollbackTo(string $name): void {
    $this->execute('ROLLBACK TO SAVEPOINT ' . $name);
  }

  public function close(): void {
    $this->pdo = null;
  }
}

function createORM(array $cfg = []): OrmManager {
  return new OrmManager($cfg);
}

function db(OrmManager|array|null $orm = null): OrmManager {
  if ($orm instanceof OrmManager) return $orm;
  if (is_array($orm)) return new OrmManager($orm);
  return new OrmManager();
}

function schema(?OrmManager $orm = null): array {
  return $orm instanceof OrmManager ? $orm->schema() : slintorm_schema();
}
`;
