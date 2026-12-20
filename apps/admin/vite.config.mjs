import {defineConfig} from 'vite';
import {readFileSync} from 'node:fs';

export default defineConfig(({command})=>{
  const config = {base:'/console/', publicDir:false, build:{outDir:'dist/console', assetsInlineLimit:0}};
  if(command==='serve'){
    // The dev proxy accepts only the already verified test origin (no credentials).
    const target = readFileSync(new URL('../../cloud/.env.operator-origin',import.meta.url),'utf8').trim();
    if(new URL(target).origin!==target || !target.startsWith('https://')) throw Error('Invalid Worker origin');
    config.server={proxy:{'^/(admin|console/config)$':{target,changeOrigin:true}}};
  }
  return config;
});
