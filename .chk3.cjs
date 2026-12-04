// SSR-render the whole app with a mocked electron bridge to catch runtime render errors
const {createSSRApp,h}=require('vue');
const {renderToString}=require('vue/server-renderer');
const fs=require('fs'),path=require('path');
const {parse,compileScript,compileTemplate}=require('@vue/compiler-sfc');
function compile(f){const src=fs.readFileSync(f,'utf8');const {descriptor}=parse(src,{filename:f});
  const s=compileScript(descriptor,{id:'x',inlineTemplate:true,template:{compilerOptions:{isCustomElement:()=>false}}});
  return s.content;}
// transform ESM imports into require
const Module=require('module');const orig=Module._extensions['.js'];
const cache={};
require.extensions['.vue']=function(m,f){
  if(cache[f])return m._compile(cache[f],f);
  let code=compile(f);
  code=code.replace(/import\s+(\{[^}]+\}|[\w$]+|\*\s+as\s+[\w$]+)\s+from\s+['"]([^'"]+)['"]/g,(a,n,p)=>{
    const r=resolve(p,f);return `const ${n.replace(/\s+as\s+/g,':')} = require(${JSON.stringify(r)});`;})
    .replace(/export default/,'module.exports.default =').replace(/\bexport (const|function|let)\b/g,'module.exports.$1 = $1 =');
  cache[f]=code;m._compile(code,f);};
function resolve(p,from){if(p.endsWith('.vue'))return path.resolve(path.dirname(from),p);return p;}
// stub css + store deps
require.extensions['.css']=()=>({});
