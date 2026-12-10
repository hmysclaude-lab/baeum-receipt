import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mergeConfig } from 'vite';
import base from '../../vite.config.ts';

/**
 * The repository's own Vite build (plugins, chunks) with one difference: env files are read from a directory of
 * the local stack, never from the repository root. The root holds `.env.local` with the production Supabase
 * address; this build must not read it. The two VITE_ values come from the process environment that
 * scripts/local-stack/stack.mjs sets (the pretend server's address and its dummy key), and the output directory
 * from `--outDir` on the command line.
 */
const here = path.dirname(fileURLToPath(import.meta.url));

const envDir = process.env.LOCAL_STACK_ENV_DIR;
if (!envDir || !path.resolve(envDir).startsWith(path.join(here, '.build') + path.sep)) {
  throw new Error('vite.local.config.mjs is run by scripts/local-stack/stack.mjs (LOCAL_STACK_ENV_DIR must be a directory under scripts/local-stack/.build).');
}
for (const name of ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']) {
  if (!process.env[name]) throw new Error(`vite.local.config.mjs: ${name} is not set (run the build through scripts/local-stack/stack.mjs).`);
}
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.VITE_SUPABASE_URL)) {
  throw new Error('vite.local.config.mjs: VITE_SUPABASE_URL must be the pretend server on 127.0.0.1.');
}

export default mergeConfig(base, {
  root: path.resolve(here, '../..'),
  envDir,
  build: { emptyOutDir: true },
});
