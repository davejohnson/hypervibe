import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ensureEngineBinary } from './install.js';
import { encryptionEnvironment } from './workspace.js';
import { runTofu } from './runner.js';

type File = {path:string; bytes:string};

/** Ask the packaged engine to authenticate each native encrypted partition. The private state is read
 * inside this function. Only its lineage/serial and resource identity digest contribute to the review. */
export async function verifyOwnerEngineState(files: File[]): Promise<{partitions:number; managedResources:number; identityDigest:string}> {
  const states=files.filter(file=>file.path.endsWith('/terraform.tfstate'));
  const hash=createHash('sha256');
  let managedResources=0;
  if (!states.length) return {partitions:0, managedResources, identityDigest:hash.digest('hex')};
  const binary=await ensureEngineBinary();
  if(!binary.ok) throw new Error('The private OpenTofu engine is unavailable to verify management state.');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hypervibe-verify-owner-'));
  try {
    for (const state of states) {
      const key=files.find(f=>f.path===state.path.replace(/terraform\.tfstate$/,'passphrase.enc'));
      if(!key) throw new Error();
      const passphrase=Buffer.from(key.bytes,'base64').toString('utf8');
      fs.writeFileSync(path.join(directory,'terraform.tfstate'),Buffer.from(state.bytes,'base64'),{mode:0o600});
      const checked=await runTofu({kind:'pull-state'},{binary:binary.binary,workingDirectory:directory,
        env:encryptionEnvironment(passphrase),redact:[passphrase],maxStdoutBytes:128*1024*1024});
      if(checked.exitCode!==0 || checked.interrupted || checked.truncated) throw new Error();
      const native=JSON.parse(checked.stdout);
      if(native.version!==4 || typeof native.lineage!=='string' || !native.lineage || !Number.isSafeInteger(native.serial) || !Array.isArray(native.resources)) throw new Error();
      hash.update(JSON.stringify([state.path,native.lineage,native.serial]));
      for(const resource of native.resources) {
        if(resource.mode==='data') continue;
        if(resource.mode!=='managed' || typeof resource.type!=='string' || typeof resource.name!=='string' || !Array.isArray(resource.instances)) throw new Error();
        for (const instance of resource.instances) {
          // Providers can expose composite identity attributes instead of a string id. Hash the full raw instance.
          hash.update(JSON.stringify([resource.module,resource.type,resource.name,resource.provider,instance]));
          managedResources++;
        }
      }
    }
    return {partitions:states.length, managedResources, identityDigest:hash.digest('hex')};
  } catch { throw new Error('The private engine could not authenticate and read every owned state partition with its original passphrase. Preserve the source state.'); }
  finally { fs.rmSync(directory,{recursive:true,force:true}); }
}
