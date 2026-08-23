import { resolve } from 'node:path';
import { loadEnvFile } from './packages/config/load-env.ts';

await loadEnvFile(resolve(process.cwd(), '.env'));

const { startRuntimeServer } = await import('./apps/runtime/server.ts');

startRuntimeServer();
