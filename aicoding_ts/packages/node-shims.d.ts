declare const process: {
  cwd(): string;
  env: Record<string, string | undefined>;
  platform: string;
  kill(pid: number, signal?: string): void;
};

declare type FsDirent = {
  name: string;
  isDirectory(): boolean;
  isFile?(): boolean;
};

declare module 'node:fs' {
  export const promises: {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    readFile(path: string): Promise<Buffer>;
    readFile(path: string, options: string): Promise<string>;
    writeFile(path: string, data: string, options?: string): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): Promise<void>;
    cp(source: string, destination: string, options?: {
      recursive?: boolean; force?: boolean; errorOnExist?: boolean; filter?(source: string, destination: string): boolean | Promise<boolean>;
    }): Promise<void>;
    stat(path: string): Promise<{ isDirectory(): boolean; size: number }>;
    realpath(path: string): Promise<string>;
    readdir(path: string, options?: { withFileTypes?: boolean }): Promise<Array<string | FsDirent>>;
  };
}

declare module 'node:fs/promises' {
  export const readFile: typeof import('node:fs').promises.readFile;
  export const writeFile: typeof import('node:fs').promises.writeFile;
  export const mkdir: typeof import('node:fs').promises.mkdir;
  export const cp: typeof import('node:fs').promises.cp;
  export const rename: typeof import('node:fs').promises.rename;
  export const rm: typeof import('node:fs').promises.rm;
  export const stat: typeof import('node:fs').promises.stat;
  export const realpath: typeof import('node:fs').promises.realpath;
  export const readdir: typeof import('node:fs').promises.readdir;
}

declare module 'fs' {
  export const promises: typeof import('node:fs').promises;
}

declare module 'fs/promises' {
  export const readFile: typeof import('node:fs').promises.readFile;
  export const writeFile: typeof import('node:fs').promises.writeFile;
  export const mkdir: typeof import('node:fs').promises.mkdir;
  export const cp: typeof import('node:fs').promises.cp;
  export const rename: typeof import('node:fs').promises.rename;
  export const rm: typeof import('node:fs').promises.rm;
  export const stat: typeof import('node:fs').promises.stat;
  export const readdir: typeof import('node:fs').promises.readdir;
}

declare module 'node:path' {
  export function dirname(path: string): string;
  export function extname(path: string): string;
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...parts: string[]): string;
  export function isAbsolute(path: string): boolean;
  export function parse(path: string): { root: string };
  export const sep: string;
}

declare module 'path' {
  export function dirname(path: string): string;
  export function extname(path: string): string;
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...parts: string[]): string;
  export function isAbsolute(path: string): boolean;
  export function parse(path: string): { root: string };
  export const sep: string;
}

declare module 'node:crypto' {
  export function randomUUID(): string;
  export function randomBytes(size: number): Uint8Array;
  export function createHash(algorithm: string): { update(data: string): { digest(encoding: 'hex'): string } };
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      run(...values: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
      get(...values: unknown[]): unknown;
      all(...values: unknown[]): unknown[];
    };
    close(): void;
  }
}

declare module 'node:dns/promises' {
  export function lookup(hostname: string, options: { all: true }): Promise<Array<{ address: string; family: number }>>;
}

declare module 'node:http' {
  export type IncomingMessage = {
    url?: string;
    method?: string;
    headers: Record<string, string | undefined>;
    on(event: 'close', listener: () => void): void;
    on(event: 'data', listener: (chunk: string | Buffer) => void): void;
    on(event: 'end', listener: () => void): void;
    on(event: 'error', listener: (error: unknown) => void): void;
  };
  export type ServerResponse = {
    writeHead(statusCode: number, headers?: Record<string, string>): void;
    write(chunk: string | Buffer): void;
    end(chunk?: string | Buffer): void;
  };
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void): {
    listen(port: number, callback?: () => void): void;
  };
}

declare module 'http' {
  export { IncomingMessage, ServerResponse, createServer } from 'node:http';
}

declare module 'child_process' {
  export function execFile(
    file: string,
    args: string[],
    options: {
      cwd?: string;
      maxBuffer?: number;
      windowsHide?: boolean;
      detached?: boolean;
      env?: Record<string, string | undefined>;
    },
    callback: (error: unknown, stdout: string, stderr: string) => void,
  ): { pid?: number; kill(): void };
  export function spawn(command: string, args?: string[], options?: { env?: Record<string, string | undefined>; stdio?: Array<'pipe' | 'ignore' | 'inherit'> }): {
    stdout: { on(event: 'data', listener: (chunk: { toString(encoding?: string): string }) => void): void };
    stderr: { on(event: 'data', listener: (chunk: { toString(encoding?: string): string }) => void): void };
    stdin: { write(data: string): void };
    kill(): void;
  };
}

declare module 'node:child_process' {
  export { execFile, spawn } from 'child_process';
}
