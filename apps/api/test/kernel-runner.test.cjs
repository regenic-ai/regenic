const assert=require('node:assert/strict');
const {test}=require('node:test');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdtemp,writeFile,readFile,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');const {join}=require('node:path');
const {PluginApplyJournal,pluginRevision}=require('../dist/plugin-apply-journal');

test('runner recovery has a persistent budget and never loops forever on a crashing core',{timeout:15000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'regenic-runner-crash-'));let child;
 try{
  const journal=new PluginApplyJournal(root);await journal.initialize();
  const target={demo:{version:'2',enabled:true,source:'npm'}};
  const op=await journal.accept({ key: 'crash', expectedRevision: pluginRevision(target) }, async () => ({
   target, before: {}, bootId: 'old',
  }));
  await journal.update(op.id,{phase:'restarting',attempts:1});
  const fixture=join(root,'crash.cjs');const marker=join(root,'starts.log');
  await writeFile(fixture,`require('node:fs').appendFileSync(${JSON.stringify(marker)},String(process.pid)+String.fromCharCode(10));process.exit(1);`);
  child=spawn(process.execPath,['--experimental-sqlite','-e','require(process.argv[1]).runKernelRunner(process.argv[2]);',require.resolve('../dist/kernel-runner'),fixture],{env:{...process.env,REGENIC_PLUGIN_DIR:root},stdio:['ignore','ignore','pipe']});
  const [code]=await once(child,'exit');assert.equal(code,1);
  const starts=(await readFile(marker,'utf8')).split('\n').filter(Boolean);assert.equal(starts.length,2);
  assert.equal((await journal.get(op.id)).phase,'failed');assert.equal(await journal.active(),null);
 }finally{child?.kill('SIGKILL');await rm(root,{recursive:true,force:true});}
});
