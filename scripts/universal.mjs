import { formatCliError } from '../src/cli/errors.mjs';
import { manage } from '../src/cli/manager.mjs';
import { isDirectEntry } from '../src/cli/entry.mjs';
export * from '../src/cli/manager.mjs';

if(isDirectEntry(import.meta.url, 'universal.mjs')){
  manage(process.argv.slice(2)).then(r=>{
    if(r?.selectionRequired&&Array.isArray(r.recommendedCommands)&&r.recommendedCommands.length){
      console.error('No clients selected for initial install. Recommended commands:\n' +
        r.recommendedCommands.map(cmd=>'  '+cmd).join('\n'));
    }
    console.log(JSON.stringify(r,null,2));
    if(typeof r?.exitCode==='number'&&r.exitCode!==0)process.exitCode=r.exitCode;
  }).catch(e=>{
    console.error(formatCliError(e,{debug:process.argv.includes('--debug')}));
    if(e.rollback)console.error('回滚结果：'+JSON.stringify(e.rollback));
    process.exitCode=typeof e?.exitCode==='number'?e.exitCode:1;
  });
}
