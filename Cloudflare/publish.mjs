import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';

const token=process.env.CAPITAL_GROUP_BOT_TOKEN?.trim();
delete process.env.CAPITAL_GROUP_BOT_TOKEN;
const config=JSON.parse(readFileSync(new URL('./wrangler.jsonc',import.meta.url),'utf8'));
const workflow=config.workflows[0].name;
const cli='node_modules/wrangler/bin/wrangler.js';
const env={...process.env,WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_SANITIZE:'true'};

function run(args,{input,json=false}={}) {
  const r=spawnSync(process.execPath,[cli,...args],{
    env,input,encoding:'utf8',
    stdio:[input===undefined?'inherit':'pipe',json?'pipe':'inherit','inherit']
  });
  if(r.status!==0) throw new Error('Шаг Cloudflare «'+args.slice(0,2).join(' ')+'» не завершился. Смотрите сообщение Wrangler выше.');
  if(json) return JSON.parse(r.stdout);
}
async function chooseAccount(){
  const accounts=run(['whoami','--json'],{json:true}).accounts||[];
  if(!accounts.length) throw new Error('Для размещения нужен вход в аккаунт Cloudflare Workers Free.');
  if(accounts.length===1)return accounts[0].id;
  accounts.forEach((a,i)=>console.log((i+1)+'. '+a.name));
  const prompt=createInterface({input:process.stdin,output:process.stdout});
  try{
    const index=Number(await prompt.question('Номер аккаунта с тарифом Workers Free: '))-1;
    if(!accounts[index])throw new Error('Аккаунт не выбран.');
    return accounts[index].id;
  }finally{prompt.close();}
}
const errors={
  invalid_token:'Telegram отклонил токен. Возьмите API Token этого бота в BotFather.',
  missing_token:'Cloudflare ещё не видит секрет CAPITAL_GROUP_BOT_TOKEN.',
  missing_url:'Cloudflare ещё не видит адрес этого бота.',
  other_webhook:'У бота уже подключён другой сервер. Его адрес сохранён.',
  unconfirmed:'Telegram пока не подтвердил подключение.',
  telegram_network:'Сервер Cloudflare не получил ответ от Telegram.'
};
try {
  if(token && !/^\d+:[\w-]+$/.test(token)) throw new Error('Скопируйте токен из BotFather целиком.');
  if (!/^https:\/\/initiative-passport-bot\.[a-z0-9-]+\.workers\.dev\/telegram$/.test(config.vars?.PILOT_WEBHOOK_URL || '')) throw new Error('В wrangler.jsonc укажите собственный поддомен workers.dev вместо YOUR-SUBDOMAIN.');
  env.CLOUDFLARE_ACCOUNT_ID=await chooseAccount();
  console.log('Публикую текущую версию бота с Workers AI в Cloudflare…');
  run(['deploy','--keep-vars']);
  if(token) {
    console.log('Сохраняю токен в секретах опубликованного бота…');
    run(['secret','put','CAPITAL_GROUP_BOT_TOKEN'],{input:token});
  } else {
    const secrets=run(['secret','list','--format','json'],{json:true});
    if(!secrets.some(item=>item.name==='CAPITAL_GROUP_BOT_TOKEN')) {
      throw new Error('Токен ещё не сохранён. Откройте файл запуска снова и вставьте токен из BotFather.');
    }
  }
  const id=randomUUID();
  console.log('Cloudflare проверяет токен и подключает Telegram…');
  run(['workflows','trigger',workflow,'{}','--id',id,'--json'],{json:true});
  for(let i=0;i<30;i++){
    await pause(1800);
    const s=run(['workflows','instances','describe',workflow,id,'--json'],{json:true});
    const step=s.steps?.find(item=>item.name?.startsWith('connect-telegram') && item.success===true);
    let result=s.output ?? step?.output;
    if(typeof result==='string') {try{result=JSON.parse(result);}catch{result=undefined;}}
    if(result?.code==='connected' && /^[a-z0-9_]+$/i.test(result.username)) {
      console.log('\nTelegram подключён к Cloudflare. Ссылка для участников: https://t.me/'+result.username);
      console.log('Можно закрыть Терминал и отправить боту /start с телефона.');
      break;
    }
    if(result?.code) throw new Error(errors[result.code] || 'Telegram вернул код '+result.code+'.');
    if(s.success===false || ['errored','terminated'].includes(s.status))throw new Error('Проверка завершилась ошибкой в Cloudflare Workflows.');
    if(i===29)throw new Error('Cloudflare продолжает проверку. Номер запуска: '+id);
  }
} catch(e){
  console.error(e instanceof SyntaxError?'Не удалось прочитать ответ Cloudflare Wrangler.':e.message);
  process.exitCode=1;
}
