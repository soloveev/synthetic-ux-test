#!/usr/bin/env node
// One private local study per server. No product-specific routes or hidden solution paths.
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { resolve, join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { appendFile, readFile, mkdir, writeFile, access, realpath } from 'node:fs/promises';

const [command, location, ...args] = process.argv.slice(2);
const check = (v, msg) => { if (!v) throw new Error(msg); };
const log = (file, obj) => appendFile(file, JSON.stringify(obj)+'\n');
const pathFor = root => join(process.platform==='darwin'?'/tmp':tmpdir(),
  'ux-'+createHash('sha256').update(root).digest('hex').slice(0,24)+'.sock');
const usage = 'node session.mjs serve ROOT PLAN.json | do ROOT/сеансы/ID ACTION [args] | stop ROOT';
const sleep = n => new Promise(ok=>setTimeout(ok,n));

async function openSession(browser, root, id, cfg) {
  const {url, tasks, width=1280, height=800, mobile=false, waitMs=500, storageKeys=[], captureCopy=false}=cfg;
  const dir=join(root,'сеансы',id), journal=join(dir,'действия.jsonl'), audit=join(root,'анализ',id+'.jsonl');
  const origin=new URL(url).origin;
  const context=await browser.newContext({viewport:{width,height}, deviceScaleFactor:1, isMobile:mobile,
    hasTouch:mobile, serviceWorkers:'block', acceptDownloads:false});
  await context.route('**/*', route=>{
    if(cfg.readOnly && !['GET','HEAD'].includes(route.request().method()))return route.abort();
    const u=new URL(route.request().url());
    return u.origin===origin && !u.username && !u.password ? route.continue() : route.abort();
  });
  // Only the exact local endpoint named by the moderator may open a live connection.
  await context.routeWebSocket('**/*', socket=>{
    const ws=new URL(socket.url());
    if(ws.origin===origin.replace(/^http:/,'ws:') && !ws.username && !ws.password &&
      cfg.socketPath && ws.pathname===cfg.socketPath) socket.connectToServer();
    else socket.close();
  });
  let copy=null;
  if(captureCopy) {
    await context.exposeBinding('__uxCopy',(_,value)=>{copy=String(value);});
    await context.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>window.__uxCopy(String(value))}});
    });
  }
  const page=await context.newPage();
  page.setDefaultTimeout(5000);
  let popup=false;
  page.on('popup',p=>{popup=true;p.close().catch(()=>{});});
  const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
  check(response?.ok() && new URL(page.url()).origin===origin,'Не загрузился локальный экран '+id);
  await page.evaluate(()=>document.fonts.ready);
  await sleep(waitMs);
  let step=0,n=0,finished=false,menu=null,previous;
  const point=(x,y)=>check(Number.isFinite(x)&&Number.isFinite(y)&&x>=0&&y>=0&&x<width&&y<height,'Вне кадра');
  return async ([action,...parts])=>{
    check(!finished,'Сессия завершена');
    const input=parts.join(' '), txt=input.trim(), [x,y,a,b]=parts.map(Number);
    const isNote=['expect','note','next'].includes(action);
    if(isNote)check(txt,'Нужна короткая реплика.');
    if(menu && !isNote && !['view','choose'].includes(action) && !(action==='key'&&txt==='Escape'))
      throw Error('Открыт список. Выбери пункт или закрой Escape.');
    switch(action){
      case 'view': case 'expect': case 'note': case 'next': break;
      case 'tap': {
        point(x,y);
        const info=await page.evaluate(([x,y])=>{
          const el=document.elementFromPoint(x,y);
          if(!el?.matches('select:enabled:not([multiple])')||el.size>1)return null;
          return {index:[...document.querySelectorAll('select')].indexOf(el), options:[...el.options].map((o,i)=>({
            i,text:o.label,disabled:o.matches(':disabled'),selected:o.selected,hidden:o.hidden||o.parentElement.hidden
          })).filter(o=>!o.hidden)};
        },[x,y]);
        if(info) menu=info;
        else if(mobile) await page.touchscreen.tap(x,y);
        else await page.mouse.click(x,y);
        break;
      }
      case 'choose': {
        const option=menu?.options[x-1];
        check(option&&!option.disabled,'Пункт недоступен');
        await page.locator('select').nth(menu.index).selectOption({index:option.i});menu=null;break;
      }
      case 'hover': point(x,y);check(!mobile,'Нет мыши');await page.mouse.move(x,y);break;
      case 'scroll': {
        const [dy,dx=0,cx=Math.floor(width/2),cy=Math.floor(height/2)]=parts.map(Number);
        point(cx,cy);check(Number.isFinite(dy)&&Number.isFinite(dx),'Нужно расстояние прокрутки');
        await page.mouse.move(cx,cy);await page.mouse.wheel(dx,dy);break;
      }
      case 'drag':
        point(x,y);point(a,b);
        if(mobile){
          const cdp=await context.newCDPSession(page);
          const send=(type,touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
          try {
            await send('touchStart',[{x,y}]);
            for(let i=1;i<=16;i++)await send('touchMove',[{x:x+(a-x)*i/16,y:y+(b-y)*i/16}]);
            await send('touchEnd',[]);
          } finally {await cdp.detach();}
        } else {
          await page.mouse.move(x,y);await page.mouse.down();
          try {await page.mouse.move(a,b,{steps:18});} finally {await page.mouse.up();}
        }
        break;
      case 'type': check(input,'Нужен текст');await page.keyboard.insertText(input);break;
      case 'key':
        check(!/(Meta|Control)\+.*[cvx]$/i.test(txt),'Системный буфер недоступен');
        if(menu)menu=null;else await page.keyboard.press(txt);break;
      case 'back': await page.goBack({waitUntil:'domcontentloaded'});break;
      case 'reload': await page.reload({waitUntil:'domcontentloaded'});break;
      default: throw Error('Неизвестная команда');
    }
    await sleep(isNote?0:waitMs);
    const seq=String(++n).padStart(3,'0'), screen='кадры/'+seq+'.png';
    const options=menu?.options.map((o,i)=>(i+1)+'. '+o.text+(o.disabled?' (недоступно)':'')+(o.selected?' ✓':''));
    const warning=popup?'Новая вкладка недоступна на стенде.':undefined;
    popup=false;
    const event={seq,stage:String.fromCharCode(65+step),task:tasks[step],action,args:parts,previous,screen,options,warning};
    await page.screenshot({path:join(dir,screen),timeout:9000});
    await log(journal,event);
    previous=screen;
    // Snapshot the state before exposing any new task. Never include full URLs, cookies or arbitrary storage.
    const query=cfg.queryKeys?Object.fromEntries([...new URL(page.url()).searchParams].filter(([key])=>cfg.queryKeys.includes(key))):undefined;
    if(action==='next'){
      const state=storageKeys.length?await page.evaluate(keys=>Object.fromEntries(keys.map(k=>[k,localStorage.getItem(k)])),storageKeys):undefined;
      await log(audit,{seq,stage:event.stage,query,state,copy:captureCopy?copy:undefined});
      finished=++step===tasks.length;
      if(finished)await context.close();
    }else if(query)await log(audit,{seq,stage:event.stage,query});
    return [warning,options?.join('\n'),join(dir,screen),finished?'Конец сессии. Запиши result.md.':
      String.fromCharCode(65+step)+' · '+tasks[step]].filter(Boolean).join('\n');
  };
}

async function serve(root,planPath) {
  const plan=JSON.parse(await readFile(planPath,'utf8'));
  check(Object.keys(plan).length>0,'Пустой план');
  for(const [id,c] of Object.entries(plan)){
    check(/^[A-Za-z0-9_-]{1,48}$/.test(id),'Неверный ID');
    const u=new URL(c.url);
    check(u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)&&!u.username&&!u.password,'Только локальный HTTP без авторизации');
    check(Array.isArray(c.tasks)&&c.tasks.length>0&&c.tasks.length<=26&&c.tasks.every(t=>typeof t==='string'&&t.trim()),'Проверь tasks');
    check(!c.storageKeys || (Array.isArray(c.storageKeys)&&c.storageKeys.every(k=>typeof k==='string'&&k.length)), 'Проверь storageKeys');
    check(!c.queryKeys || (Array.isArray(c.queryKeys)&&c.queryKeys.every(k=>typeof k==='string'&&k.length)), 'Проверь queryKeys');
    check(c.socketPath===undefined || (typeof c.socketPath==='string' && /^\/(?!\/)[^?#]+$/.test(c.socketPath)), 'Проверь socketPath');
    const dir=join(root,'сеансы',id);
    await mkdir(dir,{recursive:true});
    for(const f of [join(dir,'кадры'),join(dir,'действия.jsonl'),join(dir,'result.md'),join(root,'анализ',id+'.jsonl')]){
      try{await access(f);throw Error('Серия уже начата. Выбери новый каталог.');}catch(e){if(e.code!=='ENOENT')throw e;}
    }
  }
  const req=createRequire(resolve(process.env.UX_PW_ROOT||process.cwd(),'package.json'));
  const {chromium}=req('playwright');
  const browser=await chromium.launch({headless:true});
  const sessions=new Map(),busy=new Set();
  try{
    await mkdir(join(root,'анализ'),{recursive:true});
    for(const [id,cfg] of Object.entries(plan)){
      const dir=join(root,'сеансы',id);
      await mkdir(join(dir,'кадры'));
      await writeFile(join(dir,'действия.jsonl'),'',{flag:'wx'});
      await writeFile(join(root,'анализ',id+'.jsonl'),'',{flag:'wx'});
      sessions.set(id,await openSession(browser,root,id,cfg));
    }
    const server=createServer(socket=>{
      let raw='';socket.setEncoding('utf8');socket.setTimeout(30000,()=>socket.destroy());
      socket.on('error',()=>{});
      socket.on('data',part=>{
        raw+=part;
        if(raw.length>64000)return socket.destroy();
        if(!raw.includes('\n'))return;
        socket.removeAllListeners('data');
        (async()=>{
          const [id,...request]=JSON.parse(raw);
          if(id===null){
            check(!busy.size,'Выполняется действие');
            socket.end(JSON.stringify({text:'Остановлено'}));server.close();await browser.close();return;
          }
          check(sessions.has(id)&&!busy.has(id),'Сессия недоступна');
          busy.add(id);
          try{socket.end(JSON.stringify({text:await sessions.get(id)(request)}));}
          finally{busy.delete(id);}
        })().catch(e=>{console.error(e.message);socket.end(JSON.stringify({error:'Действие недоступно. Проверь кадр, при сбое сообщи модератору.'}));});
      });
    });
    server.listen(pathFor(root));await once(server,'listening');
    console.log('Готово',browser.version(),[...sessions.keys()].join(' '));
    process.once('SIGINT',()=>{server.close();browser.close();});
    process.once('SIGTERM',()=>{server.close();browser.close();});
  }catch(e){await browser.close();throw e;}
}

async function main(){
  process.umask(0o077);
  check(location && ['serve','do','stop'].includes(command),usage);
  const local=await realpath(location);
  if(command==='serve')return serve(local,args[0]);
  const root=command==='do'?dirname(dirname(local)):local;
  if(command==='do')check(basename(dirname(local))==='сеансы' && args.length,usage);
  const client=createConnection(pathFor(root));
  client.setEncoding('utf8');
  client.setTimeout(35000,()=>client.destroy(Error('Тайм-аут. Проверь кадр перед повтором.')));
  await once(client,'connect');
  client.write(JSON.stringify(command==='do'?[basename(local),...args]:[null])+'\n');
  let raw='';for await(const part of client)raw+=part;
  const result=JSON.parse(raw);
  if(result.error)throw Error(result.error);
  console.log(result.text);
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
