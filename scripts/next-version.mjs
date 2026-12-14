import { fileURLToPath } from 'node:url';

const FEATURE_TYPES = new Set(['feat', 'feature', 'ft']);

export function nextVersion(current, message) {
  const match = /^\s*([a-zA-Z]+)(?:\([^)]*\))?!?:/.exec(message);
  const type = match ? match[1].toLowerCase() : '';
  const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(current);
  if (!version) throw new Error(`invalid current version: ${current}`);
  const [, majorText, minorText, patchText] = version;
  const major = Number(majorText);
  const minor = Number(minorText);
  const patch = Number(patchText);
  if (FEATURE_TYPES.has(type)) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const current = process.argv[2] ?? '';
  const message = process.argv.slice(3).join(' ');
  process.stdout.write(nextVersion(current, message));
}
