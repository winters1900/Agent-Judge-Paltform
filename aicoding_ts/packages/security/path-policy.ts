import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';

export class PathPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathPolicyError';
  }
}

export function normalizeRelativePath(input: string, options: { allowEmpty?: boolean } = {}): string {
  const raw = String(input ?? '').trim();
  if (raw.includes('\0')) throw new PathPolicyError('Path contains a NUL byte');
  if (/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|\\\\\?\\|\\\\\.\\)/.test(raw) || isAbsolute(raw)) {
    throw new PathPolicyError(`Absolute and UNC paths are not allowed: ${input}`);
  }

  const normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new PathPolicyError(`Parent traversal is not allowed: ${input}`);
  }
  if (segments.some((segment) => segment.includes(':'))) {
    throw new PathPolicyError(`Alternate data streams are not allowed: ${input}`);
  }
  if (segments.some((segment) => segment === '.' || segment === '')) {
    throw new PathPolicyError(`Invalid path segment: ${input}`);
  }

  const result = segments.join('/');
  if (!result && !options.allowEmpty) throw new PathPolicyError('Path cannot be empty');
  return result;
}

export function assertSafePathSegment(input: string): string {
  const value = String(input ?? '').trim();
  if (!value || value === '.' || value === '..' || /[\\/:\0]/.test(value)) {
    throw new PathPolicyError(`Invalid path segment: ${input}`);
  }
  return value;
}

export function assertSafeWorkspaceRoot(input: string): string {
  const root = resolve(input);
  if (root === parse(root).root) throw new PathPolicyError('A filesystem root cannot be used as a workspace');
  return root;
}

export function resolveContainedPath(
  rootInput: string,
  relativeInput: string,
  options: { allowRoot?: boolean } = {},
): string {
  const root = assertSafeWorkspaceRoot(rootInput);
  const normalized = normalizeRelativePath(relativeInput, { allowEmpty: options.allowRoot });
  const target = resolve(root, ...normalized.split('/').filter(Boolean));
  const fromRoot = relative(root, target);
  if (fromRoot === '' && options.allowRoot) return target;
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new PathPolicyError(`Path escapes workspace: ${relativeInput}`);
  }
  return target;
}

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Resolve the closest existing ancestor so writes through symlinks/junctions cannot
 * escape the workspace. Call immediately before a filesystem side effect.
 */
export async function assertNoSymlinkEscape(rootInput: string, targetInput: string): Promise<void> {
  const root = assertSafeWorkspaceRoot(rootInput);
  const rootReal = await realpath(root).catch(() => root);
  let cursor = resolve(targetInput);

  while (true) {
    try {
      await stat(cursor);
      const cursorReal = await realpath(cursor);
      if (isOutside(rootReal, cursorReal)) throw new PathPolicyError(`Resolved path escapes workspace: ${targetInput}`);
      return;
    } catch (error) {
      if (error instanceof PathPolicyError) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw new PathPolicyError(`Unable to validate path: ${targetInput}`);
      cursor = parent;
    }
  }
}
