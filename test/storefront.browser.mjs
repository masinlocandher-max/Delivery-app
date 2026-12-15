import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir=await mkdtemp(join(tmpdir(),'pahaliw-qa-'));
await mkdir('test-results',{recursive:true});
const port=3189,base='http://127.0.0.1:'+port;
const server=spawn(process.execPath,['server/index.js'],{env:{...process.env,NODE_ENV:'test',PORT:String(port),DB_PATH:join(dir,'qa.db'),SEED:'1',APP_SECRET:'browser-test-secret',HATID_ACCEPT_ORDERS:'0'},stdio:'inherit'});
let browser;
try{
  let ready=false;
  for(let i=0;i<80;i++){try{const r=await fetch(base+'/api/catalog/merchants');if(r.ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,250));}
  assert.ok(ready,'Server starts');
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  for(const [name,viewport] of [['mobile',{width:390,height:844}],['desktop',{width:1440,height:900}]]){
    const context=await browser.newContext({viewport});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    // Avoid requesting external tile servers during offline-capable interface tests.
    await page.route('https://**/*',route=>route.abort());
    await page.goto(base+'/');
    await page.getByRole('heading',{name:'Local stores'}).waitFor();
    await page.getByRole('heading',{name:'Shop products'}).waitFor();
    assert.equal(await page.locator('a[href="/merchant/"],a[href="/rider/"],a[href="/admin/"]').count(),0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'No horizontal overflow');
    await page.screenshot({path:'test-results/'+name+'-home.png',fullPage:true});
    await page.getByRole('button',{name:'Make a request →'}).click();
    await page.getByLabel('Store or pickup name').fill('Unlisted test store');
    await page.getByLabel('Pickup address').fill('Test pickup address');
    await page.getByLabel('Delivery address').fill('Test delivery address');
    await page.getByLabel('Special instructions').fill('Collect a permitted parcel');
    await page.getByLabel('Request type').selectOption('pickup');
    await page.locator('input[name=confirm_allowed]').check();
    await page.screenshot({path:'test-results/'+name+'-special-request.png',fullPage:true});
    await page.getByRole('button',{name:'Sign up to submit request'}).click();
    await page.getByRole('button',{name:'Continue browsing'}).click();
    assert.equal(await page.getByLabel('Special instructions').inputValue(),'Collect a permitted parcel');
    await page.getByRole('button',{name:'← Home'}).click();
    await page.locator('.shop-product .btn').first().click();
    await page.locator('.cart-bar').waitFor();
    await page.locator('#tabbar button').filter({hasText:'Cart'}).click();
    await page.getByRole('heading',{name:'My cart'}).waitFor();
    await page.getByRole('button',{name:'Create account',exact:true}).waitFor();
    await page.screenshot({path:'test-results/'+name+'-cart.png',fullPage:true});
    await page.getByRole('button',{name:'Create account',exact:true}).click();
    await page.getByLabel('Full name').fill('QA '+name);
    await page.getByLabel('Email',{exact:true}).fill(name+'@example.test');
    await page.getByLabel('Mobile number').fill('09171234567');
    await page.locator('input[name=password]').fill('example-password');
    await page.locator('input[name=confirm_password]').fill('example-password');
    await page.locator('input[name=accepted_terms]').check();
    await page.screenshot({path:'test-results/'+name+'-signup.png',fullPage:true});
    await page.getByRole('button',{name:'Create account',exact:true}).click();
    await page.getByRole('heading',{name:'Checkout',exact:true}).waitFor();
    assert.ok(await page.evaluate(()=>JSON.parse(localStorage.getItem('hatid.cart')).merchant_id),'Cart preserved after signup');
    assert.equal(await page.locator('input[value=cod]').count(),0);
    assert.deepEqual(errors,[]);
    await context.close();
  }
}finally{await browser?.close();server.kill();await new Promise(r=>server.once('exit',r));await rm(dir,{recursive:true,force:true});}
