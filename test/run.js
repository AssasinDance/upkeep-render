/* ============================================================================
   АВТОМАТИЧЕСКИЕ ТЕСТЫ «upkeep» (npm test)
   ----------------------------------------------------------------------------
   Проверяют:
     1) общие правила public/shared.js (соседи, контуры, кэш, бонус 1-го хода,
        бинарная куча Дейкстры, BFS, единый ИИ);
     2) отсутствие победы за сбор всех реликвий;
     3) завершение затяжных партий по лимиту MAX_ROUNDS (победитель и ничья);
     4) устойчивость server.js к некорректным пакетам и /ws/%;
     5) инкрементальную передачу scoreHistoryDelta;
     6) стресс-тест 60 партий ботов на сервере;
     7) полное прохождение 25 шагов обучения на клиенте.
   ============================================================================ */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const sharedSrc = fs.readFileSync(path.join(root, 'public/shared.js'), 'utf8');
const srvSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

// 1. Загрузка общего модуля
const sCtx = vm.createContext({ Math, Array, Object, Set, Map, Uint8Array, Int32Array });
vm.runInContext(sharedSrc, sCtx);
const Shared = sCtx.UpkeepShared;

// Предвычисление соседей
const nbTbl7 = Shared.getNeighborsTable(7);
assert.equal(nbTbl7.length, 49);
assert.deepEqual(Array.from(Shared.neighbors(0, 7)), [7, 1]);
assert.equal(Shared.getNeighborsTable(7), nbTbl7, 'Таблица соседей должна кэшироваться');

// Бонус первого хода
assert.equal(Shared.firstTurnBonus(1, 1, 2), 0);
assert.equal(Shared.firstTurnBonus(1, 2, 2), 2, 'В дуэли второй игрок получает +2');
assert.equal(Shared.firstTurnBonus(1, 2, 4), 0);
assert.equal(Shared.firstTurnBonus(1, 3, 4), 1);
assert.equal(Shared.firstTurnBonus(1, 4, 4), 2);
assert.equal(Shared.firstTurnBonus(2, 2, 2), 0);

// Контуры не захватывают вражеские клетки и корректно кэшируются
{
  const N = 5;
  const g = Array.from({ length: 25 }, () => ({ o: 0, base: false, def: 0, lvl: 0, tree: false, wall: false, relic: null }));
  g[1 * N + 2].o = 1; g[3 * N + 2].o = 1; g[2 * N + 1].o = 1; g[2 * N + 3].o = 1;
  const cacheEmpty = Shared.buildEnclosedCache(g, N, 1);
  assert.deepEqual(Array.from(cacheEmpty.all), [2 * N + 2]);
  assert.equal(Shared.isCellInEnclosed(g, N, 2 * N + 2, 1, cacheEmpty), true);
  assert.equal(Shared.shouldRefreshPlan({ target: -1, pathSet: new Set() }, -1, g, 1, 1, false), false, 'Без цели и новой видимости план не должен пересчитываться на каждом шаге');
  assert.equal(Shared.shouldRefreshPlan({ target: -1, pathSet: new Set() }, -1, g, 1, 1, true), true, 'При изменении видимости план должен обновляться');
  assert.equal(Shared.getEnclosedComponentAt(g, N, 2 * N + 2, 1, cacheEmpty).length, 1);
  g[2 * N + 2].o = 2;
  assert.equal(Shared.findEnclosedCells(g, N, 1, -1).length, 0, 'Контур не должен захватывать врага');
}

// 2. Загрузка UpkeepRoom из server.js
const roomStart = srvSrc.indexOf('class UpkeepRoom {');
const roomEnd = srvSrc.indexOf('/* ============================================================================\n   HTTP + WEBSOCKET СЕРВЕР');
const rCtx = vm.createContext({
  Shared, ROM: Shared.ROM, MAXL: Shared.MAXL, COLN: Shared.COLN,
  RELIC_KEYS: Shared.RELIC_KEYS, RELICS: Shared.RELICS, S: Shared.S,
  console, Math, Array, Object, Set, Map, String, Number, Boolean, Uint8Array, Int32Array, RegExp, JSON, Date,
  setTimeout: () => 0, clearTimeout: () => {}, setImmediate: () => 0, clearImmediate: () => {}
});
vm.runInContext(srvSrc.slice(roomStart, roomEnd) + '\nthis.UpkeepRoom = UpkeepRoom;', rCtx);

// Отсутствие победы за сбор всех реликвий
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-NORE', getConnections: () => [] });
  rr.N = 7; rr.enableRelics = true;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.startMatch();
  rr.totalRelics = 3;
  // Ставим реликвии на пустые клетки, чтобы случайно не перезаписать базу игрока 2
  const empties = rr.g.map((c, idx) => (!c.base && !c.wall ? idx : -1)).filter(idx => idx >= 0);
  rr.g[empties[0]].o = 1; rr.g[empties[0]].relic = 'knife';
  rr.g[empties[1]].o = 1; rr.g[empties[1]].relic = 'ram';
  rr.g[empties[2]].o = 1; rr.g[empties[2]].relic = 'wall';
  assert.equal(rr.checkWinner(), false);
  rr.turn = 10;
  assert.equal(rr.checkWinner(), false);
}

// Лимит раундов MAX_ROUNDS: победа по территории и ничья
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-LIM1', getConnections: () => [] });
  rr.N = 7;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.startMatch();
  rr.g[0].o = 1; rr.g[1].o = 1;
  rr.turn = Shared.MAX_ROUNDS + 1;
  assert.equal(rr.checkWinner(), true);
  assert.equal(rr.over, true);
  assert.equal(rr.winner, 1, 'Должен победить игрок 1 по числу клеток');
}
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-LIM2', getConnections: () => [] });
  rr.N = 7;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.startMatch();
  rr.turn = Shared.MAX_ROUNDS + 1;
  assert.equal(rr.checkWinner(), true);
  assert.equal(rr.winner, 0, 'При равенстве клеток должна быть ничья');
}

// Валидация некорректных пакетов и инкрементальный scoreHistoryDelta
{
  const sent = [];
  const conn = { id: 'c1', send: d => sent.push(JSON.parse(d)) };
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-VAL', getConnections: () => [conn] });
  rr.onConnect(conn, 'cid1');
  for (const p of [
    'bad json', 'null', '[]', '{}', '{"type":1}',
    '{"type":"configure","N":7.5,"slots":[null,null]}',
    '{"type":"set_color","color":"red"}',
    '{"type":"act","cell":"x"}',
    '{"type":"act","cell":1.5}'
  ]) rr.onMessage(p, conn);
  rr.startMatch();
  const s1 = sent[sent.length - 1];
  assert.equal(s1.scoreHistoryReset, true);
  assert.equal(s1.scoreHistoryDelta.length, 1);
  rr.broadcastState();
  const s2 = sent[sent.length - 1];
  assert.equal(s2.scoreHistoryReset, false);
  assert.equal(s2.scoreHistoryDelta.length, 0, 'Повторная отправка без нового раунда не должна слать всю историю');
}

// Безопасность normalizeRoomId для /ws/%
{
  const normMatch = srvSrc.match(/function normalizeRoomId[\s\S]*?\n\}/);
  const nCtx = vm.createContext({ decodeURIComponent, String });
  vm.runInContext(normMatch[0], nCtx);
  assert.equal(nCtx.normalizeRoomId('%'), '');
  assert.equal(nCtx.normalizeRoomId('upk-ab12'), 'UPK-AB12');
}

// Стресс-тест 60 партий ботов с фиксированным seed (воспроизводимые результаты)
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const _origRandom = Math.random;
Math.random = mulberry32(42);
let wins = { aggro: 0, safe: 0, uni: 0, draw: 0 };
for (let i = 0; i < 60; i++) {
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-ST' + i, getConnections: () => [] });
  rr.N = 8;
  rr.enableRelics = (i % 2 === 0);
  const order = ['aggro', 'safe', 'uni', 'aggro'];
  rr.slots = order.map((st, idx) => ({ role: 'bot', color: idx + 1, strat: st, connId: null, ready: true, name: Shared.COLN[idx + 1] }));
  rr.startMatch();
  while (!rr.over) {
    rr.runBotTurnInstant(rr.activeOwner);
    if (!rr.over) rr.stepNextOwner();
  }
  assert.ok(rr.turn <= Shared.MAX_ROUNDS + 1, `Партия превысила лимит: turn=${rr.turn}`);
  if (rr.winner === 0) wins.draw++;
  else wins[rr.strats[rr.winner]]++;
}
Math.random = _origRandom;

// Проверка 25 шагов обучения на клиенте
{
  const scripts = [...htmlSrc.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const mainJs = scripts[scripts.length - 1][1];
  const el = () => ({
    style: {}, classList: { toggle(){}, add(){}, remove(){}, contains(){ return false; } },
    addEventListener(){}, setAttribute(){}, appendChild(){}, querySelectorAll(){ return []; },
    closest(){ return el(); }, focus(){},
    innerHTML: '', textContent: '', value: '7', checked: false, disabled: false, className: ''
  });
  const multBtns = ['1','5','10','30'].map(v => Object.assign(el(), { dataset: { mult: v } }));
  const modeBtns = ['classic','rect'].map(v => Object.assign(el(), { dataset: { mode: v } }));
  const elems = new Map();
  const $ = id => { if (!elems.has(id)) elems.set(id, el()); return elems.get(id); };
  const cCtx = vm.createContext({
    document: {
      getElementById: $, createElement: () => el(),
      documentElement: { style: { setProperty(){} } }, querySelectorAll: sel => sel === '#mult-bar .tbtn' ? multBtns : (sel === '#mode-bar .mode-btn' ? modeBtns : []), addEventListener(){}
    },
    window: { UpkeepShared: Shared, addEventListener(){}, AudioContext: null, webkitAudioContext: null, location: { protocol: 'https:', host: 'example.com' } },
    localStorage: { getItem(){ return null; }, setItem(){} },
    navigator: { clipboard: { writeText(){} } },
    console, setTimeout: fn => { fn(); return 1; }, clearTimeout(){},
    Math, Array, Object, Set, Map, String, Number, Boolean, Uint8Array, Int32Array, RegExp, JSON, Date, el
  });
  const patched = mainJs
    .replace(/function showScreen[\s\S]*?\n\}/, 'function showScreen(){}')
    .replace(/function buildGrid[\s\S]*?\n\}/, 'function buildGrid(){ cells = Array.from({length:N*N}, ()=>({b:el(),m:el(),lv:el(),d:el(),rc:[el(),el(),el(),el()]})); }')
    .replace(/function playSfx[\s\S]*?\n\}/, 'function playSfx(){}')
    .replace(/function spawnPop[\s\S]*?\n\}/, 'function spawnPop(){}')
    .replace(/function shakeGrid[\s\S]*?\n\}/, 'function shakeGrid(){}')
    .replace(/function pulseCell[\s\S]*?\n\}/, 'function pulseCell(){}')
    .replace(/function renderRelicBar[\s\S]*?\n\}/, 'function renderRelicBar(){}')
    .replace(/connectNetRoom\([^)]*\);/g, '');
  cCtx.multBtns = multBtns; cCtx.modeBtns = modeBtns;
  vm.runInContext(patched, cCtx);
  vm.runInContext(`
    actionMult = 30; clickMode = 'rect';
    startTutorial();
    if (actionMult !== 1 || clickMode !== 'classic') throw new Error('startTutorial должен сбрасывать множитель и режим');
    TUT_STEPS[0].setup();
    // Используем НАСТОЯЩИЙ playScriptedBot() без подмены (теперь в нём реальные canAct и botAp!)
    for (let i = 0; i < TUT_STEPS.length; i++) {
      const s = TUT_STEPS[i];
      if (s.clickAp) { tutStepIdx++; continue; }
      if (i === 9) {
        // Шаг 10: проверяем отображение часов ◷ на ожидающих клетках (например, C4)
        renderTutorial();
        if (cells[tAt(3, 2)].m.textContent !== '◷') throw new Error('Ожидающая клетка C4 должна показывать ◷');
        if (!cells[tAt(3, 2)].b.className.includes('pending-base')) throw new Error('Нет класса pending-base на C4');
        // Проверка отказа при нехватке AP
        const prevAp = ap;
        ap = 0;
        const denied = handleTutorialClick(s.target());
        if (denied !== null || ap !== 0) throw new Error('Действие без AP должно отклоняться');
        ap = prevAp;
        // Проверка сохранения actionMult при откате Назад
        actionMult = 5; rel[2][1] = 17;
        handleTutorialClick(s.target());
        rel[2][1] = 3;
        prevTutorialStep();
        if (actionMult !== 5) throw new Error('Назад должен сохранять выбранный actionMult');
        if (rel[2][1] !== 17) throw new Error('Назад должен восстанавливать матрицу отношений rel');
        actionMult = 1;
      }
      if (i === 11) {
        // Шаг 12: проверяем настоящую кнопку ×5 (укрепляет D4 ровно на оставшиеся 2 AP)
        document.querySelectorAll('#mult-bar .tbtn')[1].onclick();
        if (actionMult !== 5) throw new Error('Клик по data-mult=5 должен ставить actionMult=5');
        handleTutorialClick(s.target());
        document.querySelectorAll('#mult-bar .tbtn')[0].onclick();
        if (tutStepIdx !== 12) throw new Error('×5 на шаге 12 должен завершить ход и перейти к шагу 13');
        continue;
      }
      if (i === 22) {
        // Шаг 23 (лесопилка D1 → База I): проверяем настоящую работу множителя ×10 за ОДИН клик!
        document.querySelectorAll('#mult-bar .tbtn')[2].onclick();
        if (actionMult !== 10) throw new Error('Клик по кнопке data-mult=10 должен ставить actionMult=10');
        handleTutorialClick(s.target());
        if (!g[tAt(0, 3)].base) throw new Error('×10 должен превратить D1 в базу I за один клик');
        actionMult = 1;
        continue;
      }
      while (tutStepIdx === i) handleTutorialClick(s.target());
    }
    if (handleTutorialClick(tAt(0,6)) !== 'enclose') throw new Error('Bonus contour failed');
    const rectBtn = document.querySelectorAll('#mode-bar .mode-btn')[1];
    if (!rectBtn.disabled) throw new Error('В обучении кнопка rect должна быть отключена');
    rectBtn.onclick();
    if (clickMode !== 'classic') throw new Error('В обучении clickMode должен оставаться classic');
    exitTutorial();
    if (rectBtn.disabled) throw new Error('После выхода из обучения кнопка rect должна включаться');
    rectBtn.onclick();
    if (clickMode !== 'rect') throw new Error('После выхода из обучения клик по rect должен переключать clickMode');
  `, cCtx);
}


// Проверка: при превращении лесопилки в базу защита (10) сохраняется, turnOrder корректный, chooseBotMove возвращает { cell, cost }
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-T2B', getConnections: () => [] });
  rr.N = 7;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.startMatch();
  assert.deepEqual([...rr.turnOrder].sort(), [1, 2], 'turnOrder должен содержать всех игроков');
  const eIdx = rr.g.findIndex(c => !c.base && !c.wall);
  rr.g[eIdx] = { o: 1, base: false, def: 9, lvl: 0, tree: true, wall: false, relic: null };
  const res = rr.applyAction(eIdx, 1);
  assert.equal(res.r, 'tree2base');
  assert.equal(rr.g[eIdx].base, true);
  assert.equal(rr.g[eIdx].def, 10, 'Защита при превращении лесопилки в базу НЕ должна сбрасываться');
  const mv = rr.pickBotMove(rr.activeOwner, rr.ap, null, rr.getVisibleSet(rr.activeOwner));
  assert.ok(mv && Number.isInteger(mv.cell) && Number.isInteger(mv.cost), 'pickBotMove должен возвращать { cell, cost }');
}


assert.ok(htmlSrc.includes("el.onclick = e =>"), 'В buildGrid должен быть делегированный обработчик клика el.onclick');
assert.ok(htmlSrc.includes('<option value="32">32 × 32</option>'), 'Должна быть опция 32×32');
assert.ok(srvSrc.includes('msg.N <= 32'), 'Сервер должен принимать сетки до 32×32');


// Excel-нотация столбцов для 32×32
assert.equal(Shared.colLabel(0), 'A');
assert.equal(Shared.colLabel(25), 'Z');
assert.equal(Shared.colLabel(26), 'AA');
assert.equal(Shared.colLabel(31), 'AF');

// Проверка генерации 24×24 и 32×32 (по 20 карт каждого размера):
// 1) все 4 базы проходимы; 2) все проходимые клетки связны; 3) стен ровно wc; 4) у каждого игрока есть ход
for (const sz of [24, 32]) {
  const maxWc = Shared.wallCountFor(sz);
  for (let gi = 0; gi < 20; gi++) {
    const rr = new rCtx.UpkeepRoom({ id: `UPK-BG-${sz}-${gi}`, getConnections: () => [] });
    rr.N = sz;
    rr.slots = [1, 2, 3, 4].map(c => ({ role: 'bot', color: c, strat: 'uni', connId: null, ready: true, name: Shared.COLN[c] }));
    rr.startMatch();
    let walls = 0, freeCount = 0, firstFree = -1, basesFound = 0;
    for (let i = 0; i < rr.g.length; i++) {
      if (rr.g[i].wall) walls++;
      else { freeCount++; if (firstFree === -1) firstFree = i; }
      if (rr.g[i].base) {
        basesFound++;
        assert.equal(!!rr.g[i].wall, false, `База на ${sz}×${sz} не должна быть стеной`);
      }
    }
    assert.equal(basesFound, 4, `На ${sz}×${sz} должно быть 4 проходимых базы`);
    assert.equal(walls, maxWc, `На ${sz}×${sz} стен ${walls} !== целевого ${maxWc}`);
    // Проверяем связность всех проходимых клеток
    const seen = new Uint8Array(rr.g.length);
    const q = [firstFree]; seen[firstFree] = 1;
    for (let h = 0; h < q.length; h++) {
      for (const y of rr.nb(q[h])) if (!rr.g[y].wall && !seen[y]) { seen[y] = 1; q.push(y); }
    }
    assert.equal(q.length, freeCount, `На ${sz}×${sz} есть отрезанные проходимые клетки`);
    // У каждого игрока есть хотя бы 1 легальное стартовое действие
    for (let p = 1; p <= 4; p++) {
      const hasMove = rr.g.some((_, i) => rr.canAct(i, p) && rr.cost(i, p) <= rr.apFor(p));
      assert.equal(hasMove, true, `На ${sz}×${sz} у игрока ${p} нет стартового хода`);
    }
  }
}

// Проверка дельта-передачи клеток (cellDeltas)
{
  const sent = [];
  const conn = { id: 'dc1', send: d => sent.push(JSON.parse(d)) };
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-CD', getConnections: () => [conn] });
  rr.N = 10;
  rr.onConnect(conn, 'cid_cd');
  rr.startMatch();
  const sFull = sent[sent.length - 1];
  assert.ok(Array.isArray(sFull.cells) && sFull.cells.length === 100, 'Первый снимок должен содержать полный cells');
  rr.broadcastState();
  const sDeltaEmpty = sent[sent.length - 1];
  assert.equal(sDeltaEmpty.cells, undefined, 'Повторный снимок без изменений не должен слать cells');
  assert.deepEqual(sDeltaEmpty.cellDeltas, [], 'Пустое дельта-обновление');
}


// Адаптивный размер пакета ИИ для больших карт
assert.equal(Shared.aiBatchSizeFor(16), 1);
assert.equal(Shared.aiBatchSizeFor(24), 10);
assert.equal(Shared.aiBatchSizeFor(32), 12);

// Сетевые тесты: несколько клиентов, изоляция тумана войны и переподключение по clientId
{
  const hostMsgs = [], guestMsgs = [], specMsgs = [];
  const cHost = { id: 'h1', send: d => hostMsgs.push(JSON.parse(d)) };
  const cGuest = { id: 'g1', send: d => guestMsgs.push(JSON.parse(d)) };
  const cSpec = { id: 's1', send: d => specMsgs.push(JSON.parse(d)) };
  const conns = [cHost, cGuest];
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-MULTI', getConnections: () => conns });
  rr.N = 12;
  rr.slots = [
    { role: 'host', color: 1, strat: 'random', connId: null, clientId: null, ready: true, name: 'Синий' },
    { role: 'wait', color: 2, strat: 'random', connId: null, clientId: null, ready: false, name: 'Красный' }
  ];
  rr.onConnect(cHost, 'cid_host');
  rr.onConnect(cGuest, 'cid_guest');
  rr.onMessage(JSON.stringify({ type: 'toggle_ready' }), cGuest);
  rr.onMessage(JSON.stringify({ type: 'start' }), cHost);
  assert.equal(rr.started, true);

  // Оба клиента видят свои стартовые снимки с разным личным туманом войны
  const hLast = hostMsgs[hostMsgs.length - 1];
  const gLast = guestMsgs[guestMsgs.length - 1];
  assert.equal(hLast.you, 1);
  assert.equal(gLast.you, 2);
  assert.ok(hLast.cells.some(c => c.fog), 'У хоста должен быть туман войны');
  assert.ok(gLast.cells.some(c => c.fog), 'У гостя должен быть туман войны');

  // Гость отключается (закрыл браузер) и возвращается с тем же clientId -> остаётся в слоте 2!
  conns.splice(conns.indexOf(cGuest), 1);
  rr.onClose(cGuest);
  const cGuestBack = { id: 'g2', send: d => guestMsgs.push(JSON.parse(d)) };
  conns.push(cGuestBack);
  rr.onConnect(cGuestBack, 'cid_guest');
  const gRecon = guestMsgs[guestMsgs.length - 1];
  assert.equal(gRecon.you, 2, 'Переподключившийся гость должен вернуться в свой слот 2, а не стать наблюдателем');
  assert.ok(Array.isArray(gRecon.cells) && gRecon.cells.length === 144, 'После переподключения должен прийти полный снимок cells');
  assert.equal(gRecon.scoreHistoryReset, true, 'После переподключения должна прийти полная история очков');

  // Третий лишний клиент во время активной игры становится наблюдателем (you = 0)
  conns.push(cSpec);
  rr.onConnect(cSpec, 'cid_spec');
  const sLast = specMsgs[specMsgs.length - 1];
  assert.equal(sLast.you, 0, 'Посторонний клиент во время игры должен быть наблюдателем');
}


// Тест отложенного расширения баз V уровня: защита сохраняется, база появляется в начале след. хода владельца
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-DELAY', getConnections: () => [] });
  rr.N = 7;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.g = Array.from({ length: 49 }, () => ({ o: 0, base: false, def: 0, lvl: 0, tree: false, wall: false, relic: null }));
  const center = 3 * 7 + 3;
  rr.g[center] = { o: 1, base: true, def: 4, lvl: 5, tree: false, wall: false, relic: null };
  for (const nbIdx of rr.nb(center)) rr.g[nbIdx] = { o: 1, base: false, def: 0, lvl: 0, tree: false, wall: false, relic: null };
  const targetNb = rr.nb(center)[0];
  // Клик по соседней клетке укрепляет её, но НЕ превращает сразу в базу I
  const r1 = rr.applyAction(targetNb, 1);
  assert.equal(r1.r, 'fort');
  assert.equal(rr.g[targetNb].base, false, 'До следующего хода клетка должна ждать (◷)');
  assert.equal(rr.g[targetNb].def, 1);
  // В начале следующего хода владельца 1 все ожидающие клетки становятся базами I с сохранением защиты!
  const promoted = rr.promotePendingBases(1);
  assert.equal(promoted.length, 4);
  assert.equal(rr.g[targetNb].base, true);
  assert.equal(rr.g[targetNb].lvl, 1);
  assert.equal(rr.g[targetNb].def, 1, 'Защита при отложенном появлении базы I должна сохраняться');
}

// Тест пакетного setImmediate-пути (delay === 0) на сервере
{
  const immQueue = [];
  const pCtx = vm.createContext({
    Shared, ROM: Shared.ROM, MAXL: Shared.MAXL, COLN: Shared.COLN,
    RELIC_KEYS: Shared.RELIC_KEYS, RELICS: Shared.RELICS, S: Shared.S,
    console, Math, Array, Object, Set, Map, String, Number, Boolean, Uint8Array, Int32Array, RegExp, JSON, Date,
    setTimeout: () => 0, clearTimeout: () => {},
    setImmediate: fn => { immQueue.push(fn); return immQueue.length; },
    clearImmediate: () => {}
  });
  vm.runInContext(srvSrc.slice(roomStart, roomEnd) + '\nthis.UpkeepRoom = UpkeepRoom;', pCtx);
  const rr = new pCtx.UpkeepRoom({ id: 'UPK-IMM', getConnections: () => [] });
  rr.N = 24;
  rr.spdIdx = 2; // Мгнов. (chunked setImmediate)
  rr.slots = [1, 2, 3, 4].map(c => ({ role: 'bot', color: c, strat: 'uni', connId: null, ready: true, name: Shared.COLN[c] }));
  rr.startMatch();
  let ticks = 0;
  while (immQueue.length && ticks < 25) {
    const fn = immQueue.shift();
    fn();
    ticks++;
  }
  assert.ok(ticks > 1, 'Пакетный режим должен выполняться через очередь setImmediate');
  assert.ok(rr.turn >= 1, 'После пакетных тиков состояние партии корректно');
}


// Тест: Колба превращает ♣ в базу I и сбрасывает защиту до 0; без Колбы 10 защиты сохраняются
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-FLASK', getConnections: () => [] });
  rr.N = 7; rr.enableRelics = true;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.g = Array.from({ length: 49 }, () => ({ o: 0, base: false, def: 0, lvl: 0, tree: false, wall: false, relic: null }));
  rr.g[0] = { o: 1, base: false, def: 3, lvl: 0, tree: true, wall: false, relic: 'flask' };
  const rf = rr.applyAction(0, 1);
  assert.equal(rf.r, 'alchemy');
  assert.equal(rr.g[0].base, true);
  assert.equal(rr.g[0].def, 0, 'Колба сбрасывает защиту лесопилки до 0');
}

// Тест приоритета: Стена (5 Р) важнее Ножа (0 Р) для базы/лесопилки без защиты
{
  const rr = new rCtx.UpkeepRoom({ id: 'UPK-WK', getConnections: () => [] });
  rr.N = 7; rr.enableRelics = true;
  rr.slots = [
    { role: 'bot', color: 1, strat: 'uni', connId: null, ready: true, name: 'Синий' },
    { role: 'bot', color: 2, strat: 'uni', connId: null, ready: true, name: 'Красный' }
  ];
  rr.g = Array.from({ length: 49 }, () => ({ o: 0, base: false, def: 0, lvl: 0, tree: false, wall: false, relic: null }));
  rr.g[0] = { o: 1, base: true, def: 0, lvl: 1, tree: false, wall: false, relic: 'knife' };
  rr.g[1] = { o: 2, base: true, def: 0, lvl: 1, tree: false, wall: false, relic: 'wall' };
  assert.equal(rr.cost(1, 1), 5, 'Стена (5 Р) должна иметь приоритет над Ножом (0 Р)');
}

console.log('ALL_TESTS_PASSED', JSON.stringify(wins));
