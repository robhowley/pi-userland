import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

type Invalid = (location: string, reason: string) => never;

export function requiredString(value: unknown, location: string, invalid: Invalid): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(location, 'must be a nonempty string');
  }
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) {
    invalid(location, 'must not contain control characters or line breaks');
  }
  return value;
}

export function resolveConfiguredPath(
  value: unknown,
  base: string,
  location: string,
  invalid: Invalid,
): string {
  const path = requiredString(value, location, invalid);
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\'))
    return resolve(join(homedir(), path.slice(2)));
  if (path.startsWith('~')) invalid(location, 'must use ~/ for a home-relative path');
  return resolve(base, path);
}
