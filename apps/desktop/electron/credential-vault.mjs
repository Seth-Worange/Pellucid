import { randomBytes } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const prefix='pellucid-session-v1:';
const valid=value=>typeof value==='string' && value.length>0 && value.length<=8192 && !/[\s\0]/.test(value);

export async function cloudCredential(directory,storage,{key,value,portrait,withPortrait},platform=process.platform) {
  if (typeof key!=='string' || !/^[a-f0-9]{64}$/.test(key)) return null;
  const path=join(directory,'cloud-'+key+'.bin');
  if (value===null) {
    try { await unlink(path); } catch (error) { if (error.code!=='ENOENT') throw error; }
    return 'cleared';
  }
  if (!await storage.isAsyncEncryptionAvailable()) return null;
  if (platform==='linux' && !['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(storage.getSelectedStorageBackend())) return null;

  // Bind the ciphertext to this project and device. Old protected tokens
  // upgrade on the next successful refresh. Never fall back to plaintext.
  if (value===undefined) {
    const info=await lstat(path);
    if (!info.isFile() || info.size>128*1024) return null;
    const {result}=await storage.decryptStringAsync(await readFile(path));
    if (!result.startsWith(prefix)) return valid(result) ? result : null;
    const record=JSON.parse(result.slice(prefix.length));
    if (record?.key!==key || !valid(record.token)) return null;
    return withPortrait && record.portrait ? {token:record.token,portrait:record.portrait} : record.token;
  }
  if (!valid(value)) return null;
  // A single atomic, OS-protected record keeps the optional thumbnail paired
  // with the login, including on token rotation, account changes and logout.
  const bytes=await storage.encryptStringAsync(prefix+JSON.stringify({key,token:value,portrait}));
  if (!Buffer.isBuffer(bytes) || !bytes.length) return null;
  const temp=path+'.'+randomBytes(8).toString('hex')+'.tmp';
  try {
    await writeFile(temp,bytes,{flag:'wx',mode:0o600});
    await rename(temp,path);
  } finally { await unlink(temp).catch(()=>{}); }
  return null;
}
