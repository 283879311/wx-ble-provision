// node tools/acceptance-page-selftest.js  （独立进程，只使用模拟 BLE）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../utils/session');
const Ble = require('../utils/ble');
const a = require('../utils/acceptance');
const loopback = require('../utils/loopback');
const check = require('../utils/gateway-check');
const store = require('../utils/accept-store');
const storage = new Map();
let confirm = true;
global.getApp = () => ({ globalData: {} });
global.wx = {
  getStorageSync: k => structuredClone(storage.get(k)),
  setStorageSync: (k,v) => storage.set(k, structuredClone(v)),
  removeStorageSync: k => storage.delete(k),
  showModal: o => o.success({confirm}), showToast() {},
};
let definition;
global.Page = p => { definition = p; };
function load(name) {
  const file = '../pages/' + name + '/' + name;
  require(file);
  const src = fs.readFileSync(path.join(__dirname, file + '.wxml'), 'utf8');
  for (const m of src.matchAll(/(?:bind|catch)\w+="(\w+)"/g)) assert.equal(typeof definition[m[1]], 'function', m[1]);
  const def = definition;
  return () => Object.assign({}, def, {
    data: structuredClone(def.data), setData(o) { Object.assign(this.data, o); },
  });
}
const quickPage = load('t4'), manualPage = load('t3'), gatewayPage = load('gateway'), hubPage = load('accept');
const event = dataset => ({currentTarget: {dataset}});
const fakeRows = () => a.skipRest('断链').map(r => r.manual ? r : Object.assign(r, a.pass('已验证')));

test('快速自检 8 组覆盖 10 项，报告和首页同结论，部分执行不冒充完整通过', () => {
  const p = quickPage();
  p._meta = () => ({});
  p.onLoad();
  assert.equal(p.data.cards.length,8);
  assert.deepEqual(a.QUICK_IDS.map(id=>a.CHECKS.findIndex(c=>c.id===id)+1),[1,2,3,17,5,6,8,9,10,11]);
  const rows = fakeRows().filter(r=>a.QUICK_IDS.includes(r.id));
  p._finish(rows,false);
  assert.equal(p.data.verdictKind,'ok');
  assert.ok(p.data.report.includes(p.data.verdict));
  assert.match(p.data.report,/17\. 登录/);
  assert.doesNotMatch(p.data.report,/10 次 network.scan/);
  assert.equal(store.lineOf('t4').kind,'ok');
  p._finish(rows.slice(0,1),true);
  assert.notEqual(store.lineOf('t4').kind,'ok');
  assert.match(p.data.verdict,/单项/);
  rows[0].status='expected';
  p._finish(rows,false);
  assert.equal(p.data.verdictKind,'warn');
});

test('完整回归保留 17 项和 8 项人工，#4 #7 正确标为 P1，#25 不提示执行', () => {
  const p = quickPage();
  p._meta = () => ({});
  p.onMode(event({mode:'full'}));
  assert.equal(p.data.cards.length,17);
  assert.deepEqual(p.data.cards.filter(c=>c.tier==='p1').map(c=>c.no),['#4','#7']);
  const rows = fakeRows();
  p._finish(rows,false);
  assert.equal(p.data.summary.pass,17);
  assert.equal(p.data.summary.blocked,1);
  assert.equal(p.data.summary.not_run,7);
  assert.match(p.data.verdict,/17\/17.*不可签收/);
  assert.equal(p.data.verdictKind,'ok');
  assert.equal(p.data.executionText,'自动回归 17/17 通过。');
  assert.equal(p.data.signoffKind,'warn');
  assert.match(p.data.signoffText,/不可签收.*3 项未执行.*1 项客观条件/);
  const hub=hubPage();
  hub._loadSummaries();
  const badge=hub.data.summaries.t4;
  assert.equal(badge.kind,'ok');
  assert.equal(badge.text,'自动回归 17/17 通过');
  assert.equal(badge.signoffKind,'warn');
  assert.match(badge.signoff,/T4-A 签收条件未满足/);
  assert.ok(p.data.report.includes(p.data.verdict));
  assert.doesNotMatch(p.data.report,/点「受控改密卡」/);
  rows[3].status='fail';
  p._finish(rows,false);
  assert.equal(store.lineOf('t4').kind,'fail');
  assert.equal(p.data.verdictKind,'fail');
});

test('旧版完整回归摘要无需重新跑，网关配置回读独立显示', () => {
  store.save('t4', {
    mode:'full', partial:false, label:'回归', verdictKind:'warn',
    pass:17, fail:0, expected:0, not_run:7, incomplete:0, blocked:1,
    verdict:'自动回归 17/17 通过。不可签收（P0）：3 项未执行，1 项阻塞',
  });
  store.save('gateway', {label:'配置回读',verdictKind:'ok'});
  const hub=hubPage();
  hub._loadSummaries();
  const {t4,gateway}=hub.data.summaries;
  assert.equal(t4.text,'自动回归 17/17 通过');
  assert.equal(t4.kind,'ok');
  assert.equal(t4.signoffKind,'warn');
  assert.equal(gateway.text,'配置回读 · 通过');
  assert.equal(gateway.signoff,undefined);
  assert.equal(store.get('t4').verdictKind,'warn'); // 只读兼容，不篡改旧存档
  store.save('t4', { mode:'full', partial:false, verdictKind:'warn', pass:16, fail:0,
    verdict:'自动回归 16/17 通过。不可签收（P0）' });
  assert.equal(store.lineOf('t4').kind,'warn');
});

test('自动项缺证、预期、重复都不能显示全通过，切换模式清空签收提示', () => {
  const p=quickPage();
  p._meta=()=>({});
  p.onMode(event({mode:'full'}));
  for (const change of [
    rows=>Object.assign(rows[10],{status:'skip',reason:'incomplete'}),
    rows=>Object.assign(rows[7],{status:'expected'}),
    rows=>{rows[7]=rows[6];},
  ]) {
    const rows=fakeRows();
    change(rows);
    p._finish(rows,false);
    assert.equal(store.lineOf('t4').kind,'warn');
    assert.doesNotMatch(store.lineOf('t4').text,/17\/17 通过/);
  }
  p.onMode(event({mode:'quick'}));
  assert.equal(p.data.signoffText,'');
  assert.equal(p.data.executionText,'');
});

test('缺失人工行时自动回归仍可通过，整机签收信息必须独立告警', () => {
  const rows=fakeRows().filter(r=>!r.manual);
  const v=a.verdictOf(rows,{mode:'full'});
  assert.equal(v.kind,'ok');
  assert.equal(v.signoffKind,'warn');
  assert.match(v.signoffText,/不完整，不可签收/);
});

test('断链前置失败保留 #11/#21 证据不完整、人工待办和禁令', () => {
  const rows = a.skipRest('断链');
  assert.deepEqual(rows.filter(r=>a.stateOf(r)==='incomplete').map(r=>r.id),['reconnect','relink3']);
  assert.equal(rows.filter(r=>r.reason==='manual').length,7);
  assert.equal(a.stateOf(rows[24]),'blocked');
});

test('T3 重置也不能解锁 #25', async () => {
  const p=manualPage();
  p.onLoad();
  p.onReset();
  const locked=p.data.manuals.find(m=>m.locked);
  assert.equal(locked.status,'blocked');
  let called=false;
  await p._runManual(locked.id,async()=>{called=true;});
  assert.equal(called,false);
});

function echo(options={}) {
  const state={ on:!!options.on, sub:true, sets:[], sizes:[] };
  let listener;
  const ble={connected:true, deviceId:'A',sessionId:1,
    on(_,fn){ listener=fn;return ()=>{listener=null;}; },
    async subscribe(){ state.sub=true;return true; },
    async unsubscribe(){ state.sub=false;return !options.reject; },
    async write(_,b) {
      assert.ok(state.on);
      state.sizes.push(b.length);
      if (!state.sub && !options.leak) return;
      listener(b);
      if (options.tail) setTimeout(()=>listener(new Uint8Array([0])),25);
      if (options.extra) listener(new Uint8Array([1]));
    },
  };
  const protocol={loggedIn:true, stats:{authRetries:0},lastTxHasToken:true,
    async configGet(){return {datapipe:{loopback:state.on}};},
    async dataLoopback(v){state.sets.push(v);state.on=v;return {loopback:v};},
    async networkStatus(){ if(options.error) throw Error('timeout'); return {}; },
  };
  return {state,ble,protocol};
}
test('DATA 退订前后都开着回环，复订后验证正向对照并还原',async()=>{
  const ctx=echo();
  const r=await a.runCheck('data',ctx);
  assert.equal(r.status,'pass',r.detail);
  assert.deepEqual(ctx.state.sizes,[20,200,600,640,20,20]);
  assert.deepEqual(ctx.state.sets,[true,false]);
});
for (const [flag,pattern] of [['extra',/21B/],['tail',/21B/],['leak',/退订后仍收到/],['reject',/退订未成功/]]) {
  test('DATA 拒绝误通过 '+flag,async()=>{
    const ctx=echo({[flag]:true});
    const r=await a.runCheck('data',ctx);
    assert.equal(r.status,'fail');
    assert.match(r.detail,pattern);
    assert.equal(ctx.state.on,false);
    assert.equal(ctx.state.sub,true);
  });
}
test('微信拒绝退订时保留订阅状态',async()=>{
  const b=new Ble();
  b.resolved={chars:{DATA_TX:{id:'3'}}};
  b.subscribed.DATA_TX=true;
  wx.notifyBLECharacteristicValueChange=o=>o.fail({errCode:10008});
  assert.equal(await b.unsubscribe('DATA_TX'),false);
  assert.equal(b.subscribed.DATA_TX,true);
});
test('#20 失败后仍还原初始开启的回环，新会话禁止旧任务写入',async()=>{
  const ctx=echo({on:true,error:true});
  assert.equal((await a.runCheck('loopback-status',ctx)).status,'fail');
  assert.deepEqual(ctx.state.sets,[true,true]);
  const restore=await loopback.begin(ctx,false);
  ctx.ble.sessionId++;
  await assert.rejects(restore,/会话/);
  assert.deepEqual(ctx.state.sets,[true,true,false]);
});
test('回环原值缺失不写，恢复后回读不符不判通过',async()=>{
  const ctx=echo();
  ctx.protocol.configGet=async()=>({});
  await assert.rejects(loopback.begin(ctx,true),/loopback/);
  assert.deepEqual(ctx.state.sets,[]);
  const other=echo();
  other.protocol.dataLoopback=async()=>{other.state.on=true;};
  const r=await a.runCheck('loopback-status',other);
  assert.equal(r.status,'fail');
  assert.match(r.detail,/还原失败/);
});

function gateway() {
  storage.clear();
  confirm=true;
  const route={data_route_uart1:2,data_route_ble:5,data_route_mqtt:2};
  const cfg={
    datapipe:{saved:route,effective:{...route},loopback:false,mqtt_exclusive:false},
    uart:{uart_baudrate:115200,uart_data_bits:8,uart_stop_bits:1,uart_parity_mode:'none'},
  };
  const saved={baudrate:115200,data_bits:8,parity:0,stop_bits:1};
  const rt={...saved,runtime_available:true,driver_installed:true,active:{...saved},last_apply_error:''};
  const writes=[];
  const ble={sessionId:3,deviceId:'dev1',connected:true};
  const protocol={
    async deviceInfo(){return {device_id:'C8E4',build_sha:'741022d8d'};},
    async configGet(domains){assert.deepEqual(domains,['datapipe','uart']);return cfg;},
    async uartRuntime(){return rt;},
    async configSet(patch){
      writes.push(patch);
      if ('uart_baudrate' in patch) {
        rt.baudrate=cfg.uart.uart_baudrate=patch.uart_baudrate;
        return {saved:true,applied:false,restart_required:true};
      }
      Object.assign(route,patch);
      cfg.datapipe.effective={...route};
      return {saved:true,applied:true,restart_required:false};
    },
  };
  function page(){
    const p=gatewayPage();
    p._ctx=()=>({ble,protocol});
    p._ensureForManual=async()=>true;
    p._syncState=()=>{};
    return p;
  }
  return {cfg,rt,page,ble,protocol,writes};
}
test('网关入口与注册路径一致，默认读取只查当前状态，不写配置',async()=>{
  const card=hubPage().data.cards.find(c=>c.key==='gateway');
  assert.ok(require('../app.json').pages.includes(card.path.slice(1)));
  const g=gateway(),p=g.page();
  await p.onRead();
  assert.equal(p.data.rows.length,6);
  assert.equal(p.data.verdictKind,'ok',p.data.report);
  assert.match(p.data.report,/仅核验配置/);
  assert.equal(g.writes.length,0);
  confirm=false;
  p.onToggle({...event({index:1}),detail:{value:true}});
  await p.onWrite(event({kind:'route'}));
  assert.equal(g.writes.length,0);
});
test('独占按保存位图判断，开启回环时生效位图单独校验',()=>{
  const {cfg,rt}=gateway();
  const dp=cfg.datapipe;
  dp.saved.data_route_ble=4;
  dp.saved.data_route_mqtt=3;
  dp.loopback=true;
  dp.effective={data_route_uart1:1,data_route_ble:2,data_route_mqtt:4};
  assert.match(check.inspect(cfg,rt).errors.join(),/独占/);
  dp.mqtt_exclusive=true;
  assert.deepEqual(check.inspect(cfg,rt).errors,[]);
  dp.effective.data_route_ble=5;
  assert.match(check.inspect(cfg,rt).errors.join(),/生效/);
  dp.saved.data_route_ble=8;
  assert.throws(()=>check.inspect(cfg,rt),/位图/);
});
test('C8E4 回读 2/5/1，UART 驱动 115201 8N1，实际配置一致', () => {
  const {cfg,rt}=gateway();
  cfg.datapipe.saved.data_route_mqtt=1;
  cfg.datapipe.effective.data_route_mqtt=1;
  rt.active.baudrate=115201;
  const r=check.inspect(cfg,rt);
  assert.deepEqual(r.errors,[]);
  assert.equal(r.exclusive,false);
  assert.deepEqual(r.rows.filter(v=>v.active).map(v=>v.label),
    ['UART1 → BLE','BLE → UART1','BLE → MQTT','MQTT → UART1']);
});

test('UART 驱动实值、安装状态、保存值都必须一致，允许分频误差',()=>{
  const {cfg,rt}=gateway();
  rt.active.baudrate=115201;
  assert.deepEqual(check.inspect(cfg,rt).errors,[]);
  rt.active.baudrate=9600;
  rt.active.parity=2;
  rt.stop_bits=2;
  assert.equal(check.inspect(cfg,rt).errors.length,3);
  rt.driver_installed=false;
  assert.match(check.inspect(cfg,rt).errors.join(),/驱动/);
  assert.throws(()=>check.diff('uart',[],[0,8,'none',1]),/UART/);
  assert.deepEqual(check.diff('uart',[9600,8,'none',1],[9600,7,'odd',2]),
    {uart_data_bits:7,uart_parity_mode:'odd',uart_stop_bits:2});
});
test('路由只改选中方向，重新打开仍能还原原始配置',async()=>{
  const g=gateway(),p=g.page();
  await p.onRead();
  p.onToggle({...event({index:1}),detail:{value:true}});
  await p.onWrite(event({kind:'route'}));
  assert.equal(p.data.verdictKind,'ok',p.data.report);
  assert.deepEqual(g.writes,[{data_route_uart1:6}]);
  const next=g.page();
  await next.onRead();
  assert.equal(next.data.backups.route,'2/5/2');
  await next.onWrite(event({kind:'route',restore:true}));
  assert.deepEqual(g.writes[1],{data_route_uart1:2});
  assert.equal(next.data.backups.route,undefined);
  assert.match(next.data.report,/已恢复/);
});
test('确认后若设备变化或状态被其他端修改则取消写入',async()=>{
  for (const change of [g=>g.ble.sessionId++,g=>g.ble.deviceId='B',g=>g.cfg.datapipe.saved.data_route_ble=4]) {
    const g=gateway(),p=g.page();
    await p.onRead();
    p.onToggle({...event({index:1}),detail:{value:true}});
    change(g);
    await p.onWrite(event({kind:'route'}));
    assert.equal(g.writes.length,0);
    assert.equal(p.data.verdictKind,'fail');
  }
});
test('UART 写入只记待核验，必须重连并读取驱动，恢复也需再次核验',async()=>{
  const g=gateway(),p=g.page();
  await p.onRead();
  p.onUart({...event({index:0}),detail:{value:'9600'}});
  await p.onWrite(event({kind:'uart'}));
  assert.deepEqual(g.writes,[{uart_baudrate:9600}]);
  assert.equal(p.data.verdictKind,'warn',p.data.report);
  await p.onRead();
  assert.equal(p.data.verdictKind,'warn',p.data.report);
  g.rt.active.baudrate=9600;
  await p.onRead();
  assert.equal(p.data.verdictKind,'warn');
  g.ble.sessionId++;
  const next=g.page();
  await next.onRead();
  assert.equal(next.data.verdictKind,'ok',next.data.report);
  assert.equal(next.data.backups.uart,'115200 8N1');
  await next.onWrite(event({kind:'uart',restore:true}));
  assert.equal(next.data.verdictKind,'warn');
  g.ble.sessionId++;
  await next.onRead();
  assert.equal(next.data.verdictKind,'fail');
  assert.ok(next.data.backups.uart);
  g.rt.active.baudrate=115201;
  await next.onRead();
  assert.equal(next.data.backups.uart,undefined);
  assert.equal(next.data.verdictKind,'ok');
});
test('写入超时后仍有原值，不能将未生效目标记为通过',async()=>{
  const g=gateway(),p=g.page();
  await p.onRead();
  g.protocol.configSet=async()=>{throw new Error('timeout');};
  p.onToggle({...event({index:1}),detail:{value:true}});
  await p.onWrite(event({kind:'route'}));
  assert.equal(p.data.verdictKind,'fail');
  await p.onRead();
  assert.equal(p.data.verdictKind,'fail');
  assert.equal(p.data.backups.route,'2/5/2');
  await p.onWrite(event({kind:'route',restore:true}));
  assert.equal(p.data.verdictKind,'ok');
  assert.equal(p.data.backups.route,undefined);
});

test('压测准备时离开页面，只还原一次且不会启动收发',async()=>{
  const p=load('stress')();
  p.onLoad();
  let restores=0;
  const flags=[];
  p._setGlobalRunning=v=>flags.push(v);
  p._autoLink=async()=>({ok:true});
  p._applyLoopback=async()=>{
    p._restore=async()=>{restores++;return '还原';};
    p.onUnload();
    return {ok:true};
  };
  await p.onStart();
  assert.equal(restores,1);
  assert.deepEqual(flags,[true,false]);
  assert.equal(p._run,null);
});

test('#11 不漏掉订阅到探测期间的旧 DATA，探测超时记证据不完整',async()=>{
  for(const timeout of [false,true]){
    const ctx=echo();
    let bytes=0;
    ctx.target={deviceId:'A',name:'C8E4'};
    Object.assign(ctx.ble,{
      snapshot(){return {sessionId:this.sessionId,pendingBytes:0,dataBytes:bytes};},
      async disconnect(){return {closed:true};},
      async waitForAdvertising(){return {seen:true,ms:500};},
      async connect(){this.sessionId++;},
      async discover(){return {missing:[]};},
    });
    Object.assign(ctx.protocol,{
      token:'old',hasCredentials(){return true;},
      async relogin(){this.token='new';},
      snapshot(){return {unmatched:0,pending:0};},
      async rawCall(cmd,args,o){
        if(o.token==='old') {
          if(timeout) throw {code:'timeout'};
          bytes+=7;
        }
        throw {code:'unauthorized'};
      },
    });
    const result=await a.runCheck('reconnect',ctx);
    assert.equal(a.stateOf(result),timeout?'incomplete':'fail',result.detail);
    assert.match(result.detail,timeout?/timeout/:/提前收到 7B/);
  }
});
