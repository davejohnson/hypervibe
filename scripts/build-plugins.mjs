import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'rolldown';

const root = new URL('../', import.meta.url);
export const FIRST_PARTY_PLUGINS = ['testmail', 'gcp-gpu', 'appstoreconnect', 'cloudflare', 'sendgrid', 'stripe'];

export async function buildPlugins() {
  await Promise.all(
    FIRST_PARTY_PLUGINS.map((name) => build({
      input: fileURLToPath(new URL(`plugins/${name}/src/index.ts`, root)),
      platform: 'node',
      resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
      output: {
        format: 'esm',
        file: fileURLToPath(new URL(`plugins/${name}/dist/index.js`, root)),
      },
    }))
  );
}

export default async function prepareTestPlugins() {
  await buildPlugins();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await buildPlugins();
}
