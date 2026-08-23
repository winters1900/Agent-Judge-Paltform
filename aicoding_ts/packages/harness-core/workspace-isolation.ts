import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { resolveContainedPath } from '../security/path-policy.ts';

const COPY_SKIP_DIRECTORIES = new Set([
  '.git', '.svn', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', 'out',
  '__pycache__', '.pytest_cache', '.cache', '.venv', 'vendor',
]);

type DirectoryEntry = { name: string; isDirectory(): boolean; isFile(): boolean };

function shouldSkip(sourceRoot: string, candidate: string): boolean {
  const path = relative(sourceRoot, candidate);
  if (!path) return false;
  return path.split(/[\\/]/).some((segment) => COPY_SKIP_DIRECTORIES.has(segment));
}

async function measureWorkspace(root: string, maxBytes: number, maxFiles: number) {
  let bytes = 0;
  let files = 0;
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }) as DirectoryEntry[];
    for (const entry of entries) {
      const absolute = resolve(directory, entry.name);
      if (shouldSkip(root, absolute)) continue;
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        const info = await stat(absolute);
        files += 1;
        bytes += Number(info.size ?? 0);
        if (files > maxFiles) throw new Error(`Workspace isolation exceeds file limit (${maxFiles})`);
        if (bytes > maxBytes) throw new Error(`Workspace isolation exceeds byte limit (${maxBytes})`);
      }
    }
  }
  await visit(root);
  return { bytes, files };
}

export async function createIsolatedWorkspaceCopy(options: {
  sourceRoot: string;
  attemptsRoot: string;
  attemptId: string;
  maxBytes?: number;
  maxFiles?: number;
}) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.attemptId)) throw new Error(`Invalid attempt id: ${options.attemptId}`);
  const sourceRoot = resolve(options.sourceRoot);
  const attemptsRoot = resolve(options.attemptsRoot);
  const attemptDirectory = resolveContainedPath(attemptsRoot, options.attemptId);
  const workspaceRoot = resolveContainedPath(attemptDirectory, 'workspace');
  let exists = false;
  try { await stat(attemptDirectory); exists = true; } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  if (exists) throw new Error(`Attempt workspace already exists: ${options.attemptId}`);

  const limits = await measureWorkspace(
    sourceRoot,
    options.maxBytes ?? 256 * 1024 * 1024,
    options.maxFiles ?? 50_000,
  );
  await mkdir(dirname(workspaceRoot), { recursive: true });
  await cp(sourceRoot, workspaceRoot, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (source) => !shouldSkip(sourceRoot, source),
  });

  return {
    sourceRoot,
    workspaceRoot,
    artifactPath: ['attempts', options.attemptId, 'workspace'].join(sep),
    ...limits,
    async cleanup() {
      const verified = resolveContainedPath(attemptsRoot, options.attemptId);
      await rm(verified, { recursive: true, force: true });
    },
  };
}
