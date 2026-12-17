import { readFileSync } from 'node:fs';
import { z } from 'zod';

const previous = z.object({
  tagName: z.string(),
  assets: z.array(z.object({ name: z.string() })),
}).parse(JSON.parse(readFileSync(process.argv[2], 'utf8')));
const updating = previous.assets.some(asset => asset.name === 'Hypervibe.appinstaller');
const settings = process.env.WINDOWS_SIGNING;
if (!settings) {
  // Once clients use the latest release for updates, omitting the installer
  // from a subsequent release would break every installed subscription.
  if (updating) throw new Error('Restore WINDOWS_SIGNING before releasing to existing Windows users.');
  console.log('installer=false');
} else {
  const signing = z.object({
    publisher: z.string().regex(/^CN=[^\r\n]+$/),
    endpoint: z.string().regex(/^https:\/\/[a-z0-9-]+\.codesigning\.azure\.net\/?$/),
    account: z.string().regex(/^[a-zA-Z0-9-]+$/),
    profile: z.string().regex(/^[a-zA-Z0-9-]+$/),
    clientId: z.string().uuid(),
    tenantId: z.string().uuid(),
    subscriptionId: z.string().uuid(),
  }).strict();
  let config;
  try {
    config = JSON.parse(settings);
  } catch {
    throw new Error('WINDOWS_SIGNING must be a JSON object.');
  }
  if (!signing.safeParse(config).success) throw new Error('Check WINDOWS_SIGNING against the Windows release guide.');
  if (updating) {
    console.log('updating=true');
    const version = tag => {
      if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Expected stable release tags.');
      return tag.slice(1).split('.').map(Number);
    };
    const current = version(process.env.GITHUB_REF_NAME);
    const prior = version(previous.tagName);
    const change = current.findIndex((part, index) => part !== prior[index]);
    if (change < 0 || current[change] < prior[change]) throw new Error('Windows updates require a higher release version.');
  }
  console.log('installer=true');
}
