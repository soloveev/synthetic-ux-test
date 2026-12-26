#!/usr/bin/env node
// Render one attempt without re-running it or rewriting original evidence.
import { access, readFile, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';

const [dir,mode]=process.argv.slice(2);
if(!dir || (mode&&mode!=='--write'))throw Error('node trace.mjs ROOT/сеансы/ID [--write]');
const rows=(await readFile(join(dir,'действия.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
if(!rows.length)throw Error('Нет действий');
const safe=text=>String(text).replace(/[\n\r]+/g,' ').replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replace(/([\\`_*\[\]|])/g,'\\$1');
const lines=['# '+safe(basename(dir))+' · синтетическая сессия','','[Исходная запись](действия.jsonl)'];
let index=0, previous, task, count=0;
for(const r of rows){
  if(r.stage!==String.fromCharCode(65+index)||r.previous!==previous||!Array.isArray(r.args)||
    r.screen!=='кадры/'+r.seq+'.png'||!/^\d+$/.test(r.seq)||Number(r.seq)!==++count)
    throw Error('Нарушена последовательность у шага '+r.seq+'. Сверь исходник и сбои стенда.');
  await access(join(dir,r.screen));
  if(!task){
    task=r.task;
    lines.push('','## '+r.stage,'',safe(task),'','| Кадр | Действие или реплика |','|---|---|');
  }
  if(r.task!==task)throw Error('Условие изменилось внутри этапа '+r.stage);
  const title=({expect:'**Ожидание**',note:'Наблюдение',next:'**Ответ**'})[r.action]||safe(r.action);
  const detail=[title,safe(r.args.join(' ')),r.options?safe(r.options.join(' / ')):'',r.warning?safe(r.warning):''].filter(Boolean);
  lines.push('| ['+r.seq+']('+r.screen+') | '+detail.join(' ')+' |');
  previous=r.screen;
  if(r.action==='next'){index++;task=undefined;}
}
if(task)lines.push('','Последний этап остался без ответа.');
const output=lines.join('\n')+'\n';
if(mode==='--write')await writeFile(join(dir,'Журнал.md'),output,{flag:'wx'});
else process.stdout.write(output);
