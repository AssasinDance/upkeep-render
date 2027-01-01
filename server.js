/* ============================================================================
   СЕРВЕР КОМНАТ «upkeep» ДЛЯ RENDER (Node.js + ws)
   ----------------------------------------------------------------------------
   Каждая комната (например, UPK-492A) работает как отдельный авторитетный сервер:
     - хранит реальную карту g, отношения rel, очередь ходов и слоты участников;
     - валидирует каждый ход игрока (сейчас ли его ход, хватает ли AP, окружена ли база);
     - автоматически выполняет ходы ботов с учётом реликвий, обхода защиты (Дейкстра),
       связи территорий и дипломатии;
     - фильтрует туман войны ПЕРЕД отправкой снимка каждому игроку, чтобы никто не мог
       подсмотреть скрытые клетки через DevTools (реликвии всегда видны всем).

   ПРАВИЛО КОММЕНТИРОВАНИЯ:
     Все новые механики и изменения в правилах сопровождайте понятными комментариями
     на русском языке, синхронно с клиентом public/index.html.
   ============================================================================ */

import vm from 'node:vm';
import zlib from 'node:zlib';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_JS = fs.readFileSync(path.join(PUBLIC_DIR, 'shared.js'), 'utf8');
const SHARED_JS_GZ = zlib.gzipSync(Buffer.from(SHARED_JS, 'utf8'));
const _sharedCtx = vm.createContext({ Math, Array, Object, Set, Map, Uint8Array });
vm.runInContext(SHARED_JS, _sharedCtx);
const Shared = _sharedCtx.UpkeepShared;
const { ROM, MAXL, COLN, RELIC_KEYS, RELICS, S } = Shared;

class UpkeepRoom {
  constructor(room) {
    this.room = room;
    this.hostConnId = null;

    // Параметры лобби (до старта партии)
    this.N = 8;
    this.enableRelics = false;
    this.spdIdx = 0; // Серверные интервалы: 0: 1× (220ms), 1: 3× (65ms), 2: Мгнов. (0ms)
    this.botTimer = null;
    this.matchId = 0;
    this.slots = [
      { role: 'host', color: 1, strat: 'random', connId: null, clientId: null, ready: true,  name: 'Хост' },
      { role: 'wait', color: 2, strat: 'random', connId: null, clientId: null, ready: false, name: 'Игрок 2' },
      { role: 'bot',  color: 3, strat: 'random', connId: null, clientId: null, ready: true,  name: 'Зелёный' },
      { role: 'bot',  color: 4, strat: 'random', connId: null, clientId: null, ready: true,  name: 'Жёлтый' }
    ];

    // Игровое состояние (инициализируется в startMatch)
    this.started = false;
    this.over = false;
    this.g = [];
    this.rel = [];
    this.strats = {};          // slotIdx (1..PL) -> ключ стратегии бота
    this.activeRelicKeys = [];
    this.totalRelics = 0;
    this.turn = 1;
    this.activeOwner = 1;
    this.turnOrder = [];
    this.turnPos = 0;
    this.ap = 0;
    this.lastIdx = -1;
    this.lastMsg = '';
    this.logs = [];
    this.scoreHistory = [];
    this.winner = 0;
  }

  stopBotTimer() {
    if (this.botTimer) { clearTimeout(this.botTimer); clearImmediate(this.botTimer); this.botTimer = null; }
  }

  /* --- Утилиты сетки --- */
  nb(i) { return Shared.neighbors(i, this.N); }
  cheb(a, b) {
    const N = this.N;
    return Math.max(Math.abs((a / N | 0) - (b / N | 0)), Math.abs(a % N - b % N));
  }
  manh(a, b) {
    const N = this.N;
    return Math.abs((a / N | 0) - (b / N | 0)) + Math.abs(a % N - b % N);
  }
  coord(i) { return Shared.colLabel(i % this.N) + ((i / this.N | 0) + 1); }
  cnt(o) { return this.g.filter(t => t.o === o).length; }
  passableCount() { return this.g.filter(t => !t.wall).length; }
  hasRelic(who, key) { return who > 0 && this.g.some(t => t.o === who && t.relic === key); }
  countRelics(who) { return this.g.filter(t => t.o === who && t.relic).length; }
  isBaseSurrounded(idx, who) { return this.nb(idx).every(j => this.g[j].o === who || this.g[j].wall); }
  findMaxBaseNeighbor(i, who) {
    for (const j of this.nb(i)) {
      const t = this.g[j];
      if (t.o === who && t.base && t.lvl === MAXL && this.isBaseSurrounded(j, who)) return j;
    }
    return -1;
  }
  /* Клетка в ожидании превращения в базу I в начале следующего хода (лесопилки ♣ исключены). */
  isPendingBase(i, who) {
    const t = this.g[i];
    return !t.wall && !t.tree && !t.relic && t.o === who && !t.base && this.findMaxBaseNeighbor(i, who) !== -1;
  }
  cost(i, who, encCache = null) {
    const t = this.g[i];
    if (t.wall) return this.hasRelic(who, 'pick') ? 0 : 99;
    if (t.o === who && t.base) return t.lvl < MAXL ? t.lvl : 1;
    if (t.o !== who && !t.wall && Shared.isCellInEnclosed(this.g, this.N, i, who, encCache)) return 0;
    if (t.o !== 0 && t.o !== who && t.def === 0) {
      // Стена (5 Р) имеет приоритет над Ножом (0 Р) для баз и лесопилок без защиты
      if ((t.base || t.tree) && this.hasRelic(t.o, 'wall')) return 5;
      if (this.hasRelic(who, 'knife')) return 0;
    }
    return 1;
  }
  canAct(i, who, encCache = null) {
    const t = this.g[i];
    if (t.wall) return this.hasRelic(who, 'pick') && this.nb(i).some(j => this.g[j].o === who);
    // Свою базу до V ур. можно улучшать при окружении; на V ур. — свободно укреплять
    if (t.o === who) return t.base ? (t.lvl < MAXL ? this.isBaseSurrounded(i, who) : true) : true;
    // Клетка внутри готового замкнутого контура также кликабельна (бесплатный захват области за 0 Р)
    if (Shared.isCellInEnclosed(this.g, this.N, i, who, encCache)) return true;
    return this.nb(i).some(j => this.g[j].o === who);
  }
  apFor(who) {
    let income = 1;
    for (let i = 0; i < this.g.length; i++) {
      const t = this.g[i];
      if (t.o !== who) continue;
      if (t.base) income += t.lvl + this.nb(i).filter(j => this.g[j].base || this.g[j].tree).length;
      if (t.tree) income += 1;
    }
    return income;
  }
  /* Компенсация первого хода: в дуэли +2 второму; на 3+ игроков 0/0/+1/+2 по turnOrder */
  firstTurnBonus(who) {
    const orderIdx = this.turnOrder && this.turnOrder.length ? this.turnOrder.indexOf(who) + 1 : who;
    return Shared.firstTurnBonus(this.turn, orderIdx, this.slots.length);
  }
  aliveOwners() {
    const res = [];
    for (let o = 1; o <= this.slots.length; o++) if (this.cnt(o) > 0) res.push(o);
    return res;
  }

  /* Область видимости для участника who (реликвии видны всегда всем!) */
  getVisibleSet(who) {
    if (this.over || this.cnt(who) === 0) return null; // наблюдателям и в конце — вся карта
    const vis = new Set();
    const N = this.N;
    for (let i = 0; i < this.g.length; i++) {
      const t = this.g[i];
      if (t.relic) vis.add(i);
      if (t.o !== who) continue;
      const rad = t.base ? 1 + t.lvl : 2;
      const r0 = i / N | 0, c0 = i % N;
      const rMin = Math.max(0, r0 - rad), rMax = Math.min(N - 1, r0 + rad);
      const cMin = Math.max(0, c0 - rad), cMax = Math.min(N - 1, c0 + rad);
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) vis.add(r * N + c);
      }
    }
    return vis;
  }

  /* --- Журнал, история счёта и дипломатия --- */
  /* Запись в журнал; cells — затронутые клетки для фильтрации по туману войны */
  addLog(who, text, cells = null) {
    this.logs.unshift({ t: this.turn, who, text, cells });
    if (this.logs.length > 80) this.logs.length = 80;
  }
  recordScores() {
    const row = [0];
    for (let o = 1; o <= this.slots.length; o++) row.push(this.cnt(o));
    const last = this.scoreHistory[this.scoreHistory.length - 1];
    if (last && last.t === this.turn) last.s = row;
    else this.scoreHistory.push({ t: this.turn, s: row });
  }
  penalizeRelation(victim, attacker, cell, prevBaseLvl) {
    if (!victim || victim === attacker) return 0;
    const delta = cell.base ? 5 + prevBaseLvl * 5 : cell.tree ? 5 : 1;
    this.rel[victim][attacker] -= delta;
    const allyBonus = cell.base ? 4 : cell.tree ? 2 : 1;
    for (let third = 1; third <= this.slots.length; third++) {
      if (third === victim || third === attacker) continue;
      if (this.rel[third][victim] <= -5 && this.rel[third][attacker] < 25) {
        this.rel[third][attacker] = Math.min(25, this.rel[third][attacker] + allyBonus);
      }
    }
    return delta;
  }
  decayRelations() {
    const PL = this.slots.length;
    for (let a = 1; a <= PL; a++) {
      for (let b = 1; b <= PL; b++) if (a !== b && this.rel[a][b] < 0) this.rel[a][b] += 1;
    }
  }
  penalizeLeader() {
    const living = this.aliveOwners().map(o => ({ o, c: this.cnt(o) })).sort((a, b) => b.c - a.c);
    if (living.length < 2) return;
    const gap = living[0].c - living[1].c;
    if (gap < 10) return;
    const leader = living[0].o;
    for (let a = 1; a <= this.slots.length; a++) {
      if (a !== leader && this.cnt(a) > 0) this.rel[a][leader] -= 5;
    }
    this.addLog(leader, `Лидер ${COLN[this.slots[leader - 1].color].toLowerCase()} (отрыв ${gap} кл.): отношение всех -5`);
  }

  /* --- Правило связи территорий --- */
  pruneDisconnected() {
    const dropped = [];
    for (let o = 1; o <= this.slots.length; o++) {
      const seen = new Set(), q = [];
      for (let i = 0; i < this.g.length; i++) {
        const t = this.g[i];
        if (t.o === o && (t.base || t.tree)) { seen.add(i); q.push(i); }
      }
      while (q.length) {
        const x = q.pop();
        for (const y of this.nb(x)) {
          if (this.g[y].o === o && !seen.has(y)) { seen.add(y); q.push(y); }
        }
      }
      for (let i = 0; i < this.g.length; i++) {
        if (this.g[i].o === o && !seen.has(i)) {
          this.g[i].o = 0; this.g[i].def = 0;
          dropped.push({ i, owner: o });
        }
      }
    }
    if (dropped.length) {
      const byOwner = {};
      for (const d of dropped) (byOwner[d.owner] ||= []).push(this.coord(d.i));
      for (const oStr of Object.keys(byOwner)) {
        const o = +oStr, list = byOwner[o];
        const detail = list.length <= 4 ? list.join(', ') : `${list.length} кл.`;
        this.addLog(o, `${COLN[this.slots[o - 1].color]}: потеряна связь (${detail})`, dropped.filter(d => d.owner === o).map(d => d.i));
      }
    }
    return dropped;
  }

  /* Ищет все клетки, замкнутые контуром игрока who с учётом стен и краёв сетки:
     - стены и клетки who образуют границы контура;
     - ЛЮБОЙ контур (0, 1 или 2 соседних края) захватывается, ТОЛЬКО если внутри НЕТ врагов;
     - компоненты у 2 противоположных или 3–4 краёв считаются открытыми.
     extraIdx >= 0 используется ИИ для предпросмотра захвата. */
  findEnclosedCells(who, extraIdx = -1) {
    return Shared.findEnclosedCells(this.g, this.N, who, extraIdx);
  }

  getEnclosedComponentAt(idx, who) {
    return Shared.getEnclosedComponentAt(this.g, this.N, idx, who);
  }

  isCellInEnclosed(idx, who) {
    return Shared.isCellInEnclosed(this.g, this.N, idx, who);
  }

  captureEnclosedComponent(comp, who) {
    const g = this.g;
    for (const i of comp) {
      const t = g[i];
      const prevOwner = t.o, prevBaseLvl = t.base ? t.lvl : 0;
      t.o = who; t.def = 0;
      if (prevOwner > 0 && prevOwner !== who) this.penalizeRelation(prevOwner, who, t, prevBaseLvl);
    }
    // Запись в журнал добавляется вызывающим кодом один раз, чтобы не дублировать её.
    return comp;
  }

  simulateEnclosure(idx, who) {
    return Shared.simulateEnclosure(this.g, this.N, idx, who);
  }

  /* --- Генерация карты и старт партии --- */
  startMatch() {
    this.stopBotTimer();
    this.matchId++;
    const N = this.N, PL = this.slots.length;
    const ks = ['aggro', 'safe', 'uni'];
    this.strats = {};
    this.slots.forEach((sl, idx) => {
      if (sl.role === 'bot') {
        this.strats[idx + 1] = sl.strat === 'random' ? ks[Math.random() * 3 | 0] : sl.strat;
      }
    });

    this.g = Array.from({ length: N * N }, () => ({ o: 0, base: false, def: 0 }));
    // Гарантируем, что на старте ни одна база не окажется в досягаемости 1-го хода
    // (на старте 4 Р позволяют пройти до 4 шагов по Манхэттену, поэтому на полях 7+ держим minD ≥ 5).
    let pos, minD = Math.max(5, Math.round(N * 0.72));
    const floorD = N >= 7 ? 5 : 3;
    for (let att = 0; ; att++) {
      pos = [];
      let tries = 0;
      while (pos.length < PL && tries < 350) {
        tries++;
        const a = Math.random() * N * N | 0;
        if (pos.every(b => this.manh(a, b) >= minD)) pos.push(a);
      }
      if (pos.length === PL) break;
      if (att % 80 === 79 && minD > floorD) minD--;
      else if (att > 700 && minD > 2) minD--;
    }
    // Случайное перемешивание стартовых позиций устраняет геометрическую асимметрию спавна
    Shared.shuffle(pos);
    pos.forEach((p, k) => { this.g[p] = { o: k + 1, base: true, home: k + 1, def: 0, lvl: 1 }; });

    const wc = Shared.wallCountFor(N);
    const conn = () => {
      let first = -1, freeCount = 0;
      for (let i = 0; i < this.g.length; i++) {
        if (!this.g[i].wall) { freeCount++; if (first === -1) first = i; }
      }
      if (freeCount === 0) return false;
      const seen = new Uint8Array(this.g.length);
      const q = [first]; seen[first] = 1;
      for (let h = 0; h < q.length; h++) {
        for (const y of this.nb(q[h])) if (!this.g[y].wall && !seen[y]) { seen[y] = 1; q.push(y); }
      }
      return q.length === freeCount;
    };
    if (N <= 16) {
      for (let w = 0; w < wc; w++) {
        const cand = [...this.g.keys()].filter(j => !this.g[j].base && !this.g[j].wall);
        const wt = cand.map(j => { const a = this.nb(j).filter(x => this.g[x].wall).length; return a ? 1 + 10 * a * a : 1; });
        let placed = false;
        while (cand.length && !placed) {
          let r = Math.random() * wt.reduce((s, x) => s + x, 0), p = 0;
          while (p < cand.length - 1 && r >= wt[p]) { r -= wt[p]; p++; }
          const j = cand[p]; this.g[j].wall = true;
          if (conn()) placed = true;
          else { this.g[j].wall = false; cand.splice(p, 1); wt.splice(p, 1); }
        }
      }
    } else {
      // Для больших карт (N > 16) строим протяжённые линейные хребты вместо округлых куч:
      // случайный луч длиной 6 + floor(random * max(8, floor(N / 2))) с редкими поворотами на 90°.
      const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
      let placed = 0, ridges = 0;
      while (placed < wc && ridges < wc) {
        ridges++;
        let r = (Math.random() * N) | 0, c = (Math.random() * N) | 0;
        let dIdx = (Math.random() * 4) | 0;
        const len = 6 + ((Math.random() * Math.max(8, Math.floor(N * 0.5))) | 0);
        for (let step = 0; step < len && placed < wc; step++) {
          if (r < 0 || r >= N || c < 0 || c >= N) break;
          const idx = r * N + c;
          if (!this.g[idx].base && !this.g[idx].wall) {
            // Принимаем новый сегмент стены ТОЛЬКО если вся карта остаётся связной
            this.g[idx].wall = true;
            if (conn()) placed++;
            else this.g[idx].wall = false;
          }
          if (Math.random() < 0.22) dIdx = (dIdx + (Math.random() < 0.5 ? 1 : 3)) & 3;
          r += dirs[dIdx][0];
          c += dirs[dIdx][1];
        }
      }
    }

    const tc = Math.round(Math.sqrt(N * N));
    let k = 0, cs = [...this.g.keys()].filter(j => !this.g[j].base && !this.g[j].wall && !pos.some(p => this.cheb(p, j) < 2));
    while (k < tc && cs.length) {
      const j = cs.splice(Math.random() * cs.length | 0, 1)[0];
      this.g[j].tree = true; k++;
      cs = cs.filter(x => this.cheb(x, j) >= 2);
    }

    this.activeRelicKeys = [];
    if (this.enableRelics) {
      // Число реликвий: N<=6 → 1, N<=10 → 3, N>=11 → 5
      const jitter = N <= 6 ? 1 : 2;
      const anchors = N <= 6
        ? [[N / 2 | 0, N / 2 | 0]]
        : N <= 10
          ? [[0, 0], [N - 1, N - 1], [N / 2 | 0, N / 2 | 0]]
          : [[0, 0], [0, N - 1], [N - 1, 0], [N - 1, N - 1], [N / 2 | 0, N / 2 | 0]];
      const rKeys = [...RELIC_KEYS];
      for (let i = rKeys.length - 1; i > 0; i--) {
        const j = Math.random() * (i + 1) | 0;
        [rKeys[i], rKeys[j]] = [rKeys[j], rKeys[i]];
      }
      anchors.forEach(([ar, ac], idx) => {
        let chosen = -1;
        for (let tries = 0; tries < 40; tries++) {
          const rr = Math.max(0, Math.min(N - 1, ar + ((Math.random() * (jitter * 2 + 1)) | 0) - jitter));
          const cc = Math.max(0, Math.min(N - 1, ac + ((Math.random() * (jitter * 2 + 1)) | 0) - jitter));
          const ci = rr * N + cc;
          if (!this.g[ci].base && !this.g[ci].wall && !this.g[ci].tree && !this.g[ci].relic) { chosen = ci; break; }
        }
        if (chosen === -1) {
          let bestD = 1e9;
          for (let i = 0; i < this.g.length; i++) {
            if (this.g[i].base || this.g[i].wall || this.g[i].relic) continue;
            const d = Math.abs((i / N | 0) - ar) + Math.abs((i % N) - ac);
            if (d < bestD) { bestD = d; chosen = i; }
          }
        }
        if (chosen !== -1) { this.g[chosen].relic = rKeys[idx]; this.activeRelicKeys.push(rKeys[idx]); }
      });
    }
    this.totalRelics = this.activeRelicKeys.length;

    this.rel = Array.from({ length: PL + 1 }, (_, a) =>
      Array.from({ length: PL + 1 }, (_, b) => (a > 0 && b > 0 && a !== b) ? (Math.random() * 26 | 0) : 0)
    );
    this.started = true;
    this.over = false;
    this.winner = 0;
    this.turn = 1;
    this.turnOrder = Shared.shuffle(Array.from({ length: PL }, (_, i) => i + 1));
    this.turnPos = 0;
    this.activeOwner = this.turnOrder[0];
    this.ap = this.apFor(this.activeOwner) + this.firstTurnBonus(this.activeOwner);
    this.lastIdx = -1;
    this.logs = [];
    this.scoreHistory = [];
    this.lastMsg = 'Партия началась!';
    this.recordScores();
    for (const [oStr, st] of Object.entries(this.strats)) {
      const o = +oStr;
      this.addLog(o, `${COLN[this.slots[o - 1].color]}: стратегия — ${S[st].d}`);
    }
    this.broadcastState();
    this.maybeRunBots();
  }

  /* --- Выполнение действия и проверка победы --- */
  applyAction(i, who) {
    const t = this.g[i];
    if (t.wall && this.hasRelic(who, 'pick')) { t.wall = false; t.o = 0; return { r: 'mine', src: -1 }; }
    // Клик по клетке внутри готового замкнутого контура бесплатно захватывает всю область (0 Р)
    if (t.o !== who && !t.wall) {
      const comp = this.getEnclosedComponentAt(i, who);
      if (comp.length) {
        this.captureEnclosedComponent(comp, who);
        return { r: 'enclose', src: -1, count: comp.length };
      }
    }
    if (t.o === who) {
      if (t.base) {
        if (t.lvl < MAXL) {
          t.lvl++; t.def++;
          // Соседние клетки получат статус ожидания (◷) и станут базами I в начале следующего хода.
          return { r: 'up', src: -1 };
        }
        t.def++; return { r: 'fort', src: -1 };
      }
      // Ожидающие клетки рядом с базой V можно укреплять; в базу I они превратятся в начале следующего хода.
      if (t.tree && this.hasRelic(who, 'flask')) {
        t.tree = false; t.base = true; t.lvl = 1; t.def = 0;
        return { r: 'alchemy', src: -1 };
      }
      t.def++;
      // Лесопилка с 10 защиты автоматически превращается в базу I уровня
      if (t.tree && t.def >= 10) {
        // При превращении лесопилки в базу накопленная защита СОХРАНЯЕТСЯ
        t.tree = false; t.base = true; t.lvl = 1;
        return { r: 'tree2base', src: -1 };
      }
      return { r: 'fort', src: -1 };
    }
    if (t.o === 0) { t.o = who; return { r: 'take', src: -1 }; }
    if (t.def > 0) {
      if (this.hasRelic(who, 'ram')) t.def = 0;
      else t.def--;
      return { r: 'def', src: -1 };
    }
    t.o = 0;
    if (t.base) t.lvl = Math.max(1, t.lvl - 1);
    return { r: 'strip', src: -1 };
  }

  describe(who, i, r, prevOwner, src) {
    const t = this.g[i], xy = this.coord(i), name = COLN[this.slots[who - 1].color];
    if (r === 'up') return `${name}: база ${xy} → ${ROM[t.lvl]}`;
    if (r === 'split') return `${name}: база ${this.coord(src)} разделена → ${xy}`;
    if (r === 'alchemy') return `${name}: колба превратила ♣ ${xy} в базу I`;
    if (r === 'tree2base') return `${name}: лесопилка ${xy} (10 защиты) стала базой I`;
    if (r === 'enclose') return `${name}: захвачена область ${xy}`;
    if (r === 'mine') return `${name}: кирка сломала стену ${xy}`;
    if (r === 'fort') return `${name}: укрепление ${xy} (${t.def})`;
    if (r === 'def') return `${name}: защита ${xy} → ${t.def}`;
    if (r === 'strip') return `${name}: снят цвет ${xy} у ${COLN[this.slots[prevOwner - 1].color].toLowerCase()}`;
    if (t.base) return `${name}: захвачена база ${xy}`;
    if (t.relic) return `${name}: захвачена реликвия «${RELICS[t.relic].name}»`;
    if (t.tree) return `${name}: захвачен ресурс ♣ ${xy}`;
    return `${name}: захват ${xy}`;
  }

  checkWinner() {
    const alive = this.aliveOwners();
    // Реликвии дают только усиления — победы за сбор всего набора нет.
    if (alive.length === 1) {
      const w = alive[0];
      this.over = true; this.winner = w;
      this.lastMsg = `${COLN[this.slots[w - 1].color]} победил!`;
      this.addLog(w, this.lastMsg); this.recordScores();
      return true;
    }
    if (this.turn > Shared.MAX_ROUNDS) {
      let maxCnt = -1, leaders = [];
      for (const o of alive) {
        const c = this.cnt(o);
        if (c > maxCnt) { maxCnt = c; leaders = [o]; }
        else if (c === maxCnt) leaders.push(o);
      }
      this.over = true;
      if (leaders.length === 1) {
        this.winner = leaders[0];
        this.lastMsg = `Лимит ${Shared.MAX_ROUNDS} раундов! Побеждает ${COLN[this.slots[this.winner - 1].color]} (${maxCnt} кл.).`;
        this.addLog(this.winner, this.lastMsg);
      } else {
        this.winner = 0;
        const names = leaders.map(o => COLN[this.slots[o - 1].color]).join(', ');
        this.lastMsg = `Лимит ${Shared.MAX_ROUNDS} раундов! Ничья: ${names} (${maxCnt} кл.).`;
        this.addLog(0, this.lastMsg);
      }
      this.recordScores();
      return true;
    }
    const fw = alive.find(o => this.cnt(o) === this.passableCount());
    if (fw) {
      this.over = true; this.winner = fw;
      this.lastMsg = `${COLN[this.slots[fw - 1].color]} занял всю сетку!`;
      this.addLog(fw, this.lastMsg); this.recordScores();
      return true;
    }
    return false;
  }

  promotePendingBases(who) {
    const promoted = Shared.promotePendingBases(this.g, this.N, who, (i, w) => this.isBaseSurrounded(i, w));
    if (promoted.length) {
      const detail = promoted.map(i => this.coord(i)).join(', ');
      this.addLog(who, `${COLN[this.slots[who - 1].color]}: новые базы I готовы (${detail})`, promoted);
    }
    return promoted;
  }

  advanceTurn() {
    if (this.over || !this.started) return;
    if (!this.turnOrder || this.turnOrder.length !== this.slots.length) {
      this.turnOrder = Array.from({ length: this.slots.length }, (_, i) => i + 1);
      this.turnPos = Math.max(0, this.turnOrder.indexOf(this.activeOwner));
    }
    const PL = this.turnOrder.length;
    let next = this.activeOwner;
    for (let step = 0; step < PL; step++) {
      this.turnPos++;
      if (this.turnPos >= PL) {
        this.turnPos = 0;
        this.turn++;
        this.recordScores();
        this.decayRelations();
        this.penalizeLeader();
        if (this.checkWinner()) { this.broadcastState(); return; }
      }
      next = this.turnOrder[this.turnPos];
      if (this.cnt(next) > 0) break;
    }
    this.activeOwner = next;
    this.promotePendingBases(next);
    this.ap = this.apFor(next) + this.firstTurnBonus(next);
    // Сбрасываем выделение последней клетки при передаче хода живому игроку
    if (this.slots[next - 1].role !== 'bot') this.lastIdx = -1;
    this.lastMsg = `Ход: ${COLN[this.slots[next - 1].color]}`;
    this.broadcastState();
    this.maybeRunBots();
  }

  /* Выбор одного шага ИИ бота who (с учётом тумана войны, реликвий и отношений) */
  makeAiPlan(who, apTotal, vis) {
    return Shared.makeAiPlan(
      this.g, this.N, this.rel, this.strats[who] || 'uni',
      (w, k) => this.hasRelic(w, k), who, apTotal, vis
    );
  }

  pickBotMove(who, left, plan = null, vis = null) {
    const curVis = vis !== null ? vis : this.getVisibleSet(who);
    return Shared.chooseBotMove({
      g: this.g,
      N: this.N,
      rel: this.rel,
      stratKey: this.strats[who] || 'uni',
      hasRelic: (w, k) => this.hasRelic(w, k),
      canAct: (i, w, ec) => this.canAct(i, w, ec),
      cost: (i, w, ec) => this.cost(i, w, ec),
      findMaxBaseNeighbor: (i, w) => this.findMaxBaseNeighbor(i, w)
    }, who, left, plan, curVis);
  }

  /* Асинхронный запуск ходов ботов с учётом скорости хоста (1× / 3× / Мгнов.) */
  maybeRunBots() {
    this.stopBotTimer();
    if (this.over || !this.started) return;
    if (this.slots[this.activeOwner - 1].role !== 'bot') return;
    const mid = this.matchId;
    const speeds = [220, 65, 0];
    const delay = speeds[this.spdIdx] ?? 220;

    if (delay === 0) {
      // Мгновенный режим: выполняем действия ботов пакетами через setImmediate(),
      // чтобы даже на 24×24 и 32×32 не блокировать цикл событий Node.js для других комнат.
      const chunkSize = Math.max(10, Shared.aiBatchSizeFor(this.N));
      let curWho = this.activeOwner;
      let left = this.apFor(curWho) + this.firstTurnBonus(curWho);
      let steps = 0, lastMove = -1, visChanged = false;
      let vis = this.getVisibleSet(curWho);
      let plan = this.makeAiPlan(curWho, left, vis);

      const stepInstant = () => {
        if (this.matchId !== mid || this.over || !this.started) return;
        if (this.slots[this.activeOwner - 1].role !== 'bot') {
          this.lastIdx = -1;
          this.broadcastState();
          return;
        }
        for (let bi = 0; bi < chunkSize && !this.over; bi++) {
          if (Shared.shouldRefreshPlan(plan, lastMove, this.g, curWho, steps, visChanged)) {
            vis = this.getVisibleSet(curWho);
            plan = this.makeAiPlan(curWho, left, vis);
            visChanged = false;
          }
          const mv = left >= 0 && steps++ < Shared.AI_MAX_STEPS ? this.pickBotMove(curWho, left, plan, vis) : null;
          if (mv === null) {
            this.stepNextOwner();
            if (this.over || this.slots[this.activeOwner - 1].role !== 'bot') {
              if (this.slots[this.activeOwner - 1].role !== 'bot') this.lastIdx = -1;
              this.broadcastState();
              return;
            }
            curWho = this.activeOwner;
            left = this.apFor(curWho) + this.firstTurnBonus(curWho);
            steps = 0; lastMove = -1; visChanged = false;
            vis = this.getVisibleSet(curWho);
            plan = this.makeAiPlan(curWho, left, vis);
            this.broadcastState();
            this.botTimer = setImmediate(stepInstant);
            return;
          }
          const best = mv.cell;
          lastMove = best;
          const prevOwner = this.g[best].o;
          const prevBaseLvl = this.g[best].base ? this.g[best].lvl : 0;
          left -= mv.cost;
          const { r, src } = this.applyAction(best, curWho);
          let relNote = '';
          if (r === 'strip' && prevOwner > 0 && prevOwner !== curWho) {
            const d = this.penalizeRelation(prevOwner, curWho, this.g[best], prevBaseLvl);
            relNote = ` (отн. -${d} → ${this.rel[prevOwner][curWho]})`;
          }
          this.addLog(curWho, this.describe(curWho, best, r, prevOwner, src) + relNote, src >= 0 ? [best, src] : [best]);
          if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
          if (r === 'take' || r === 'up' || r === 'split' || r === 'enclose' || r === 'alchemy' || r === 'tree2base') visChanged = true;
          this.lastIdx = best;
          if (this.checkWinner()) { this.broadcastState(); return; }
        }
        this.botTimer = setImmediate(stepInstant);
      };
      this.botTimer = setImmediate(stepInstant);
      return;
    }

    const who = this.activeOwner;
    let left = this.apFor(who) + this.firstTurnBonus(who), steps = 0, lastMove = -1, visChanged = false;
    let vis = this.getVisibleSet(who);
    let plan = this.makeAiPlan(who, left, vis);
    const batch = Shared.aiBatchSizeFor(this.N);
    const tick = () => {
      if (this.matchId !== mid || this.over || !this.started) return;
      for (let bi = 0; bi < batch && !this.over; bi++) {
        if (Shared.shouldRefreshPlan(plan, lastMove, this.g, who, steps, visChanged)) { vis = this.getVisibleSet(who); plan = this.makeAiPlan(who, left, vis); visChanged = false; }
        const mv = left >= 0 && steps++ < Shared.AI_MAX_STEPS ? this.pickBotMove(who, left, plan, vis) : null;
        if (mv === null) {
          this.stepNextOwner();
          if (this.slots[this.activeOwner - 1].role !== 'bot') this.lastIdx = -1;
          this.broadcastState();
          this.maybeRunBots();
          return;
        }
        const best = mv.cell;
        lastMove = best;
        const prevOwner = this.g[best].o;
        const prevBaseLvl = this.g[best].base ? this.g[best].lvl : 0;
        left -= mv.cost;
        const { r, src } = this.applyAction(best, who);
        let relNote = '';
        if (r === 'strip' && prevOwner > 0 && prevOwner !== who) {
          const d = this.penalizeRelation(prevOwner, who, this.g[best], prevBaseLvl);
          relNote = ` (отн. -${d} → ${this.rel[prevOwner][who]})`;
        }
        this.addLog(who, this.describe(who, best, r, prevOwner, src) + relNote, src >= 0 ? [best, src] : [best]);
        if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
        if (r === 'take' || r === 'up' || r === 'split' || r === 'enclose' || r === 'alchemy' || r === 'tree2base') visChanged = true;
        this.lastIdx = best;
        if (this.checkWinner()) { this.broadcastState(); return; }
      }
      this.broadcastState();
      if (!this.over) this.botTimer = setTimeout(tick, speeds[this.spdIdx] ?? 220);
    };
    this.botTimer = setTimeout(tick, delay);
  }

  stepNextOwner() {
    if (!this.turnOrder || this.turnOrder.length !== this.slots.length) {
      this.turnOrder = Array.from({ length: this.slots.length }, (_, i) => i + 1);
      this.turnPos = Math.max(0, this.turnOrder.indexOf(this.activeOwner));
    }
    const PL = this.turnOrder.length;
    let next = this.activeOwner;
    for (let step = 0; step < PL; step++) {
      this.turnPos++;
      if (this.turnPos >= PL) {
        this.turnPos = 0;
        this.turn++;
        this.recordScores();
        this.decayRelations();
        this.penalizeLeader();
        if (this.checkWinner()) return;
      }
      next = this.turnOrder[this.turnPos];
      if (this.cnt(next) > 0) break;
    }
    this.activeOwner = next;
    this.promotePendingBases(next);
    this.ap = this.apFor(next) + this.firstTurnBonus(next);
    this.lastMsg = `Ход: ${COLN[this.slots[next - 1].color]}`;
  }

  runBotTurnInstant(who) {
    let left = this.apFor(who) + this.firstTurnBonus(who), steps = 0, lastMove = -1, visChanged = false;
    let vis = this.getVisibleSet(who);
    let plan = this.makeAiPlan(who, left, vis);
    while (left >= 0 && !this.over && steps++ < Shared.AI_MAX_STEPS) {
      if (Shared.shouldRefreshPlan(plan, lastMove, this.g, who, steps - 1, visChanged)) { vis = this.getVisibleSet(who); plan = this.makeAiPlan(who, left, vis); visChanged = false; }
      const mv = this.pickBotMove(who, left, plan, vis);
      if (mv === null) break;
      const best = mv.cell;
      lastMove = best;
      const prevOwner = this.g[best].o;
      const prevBaseLvl = this.g[best].base ? this.g[best].lvl : 0;
      left -= mv.cost;
      const { r, src } = this.applyAction(best, who);
      let relNote = '';
      if (r === 'strip' && prevOwner > 0 && prevOwner !== who) {
        const d = this.penalizeRelation(prevOwner, who, this.g[best], prevBaseLvl);
        relNote = ` (отн. -${d} → ${this.rel[prevOwner][who]})`;
      }
      this.addLog(who, this.describe(who, best, r, prevOwner, src) + relNote, src >= 0 ? [best, src] : [best]);
      if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
      if (r === 'take' || r === 'up' || r === 'split' || r === 'enclose' || r === 'alchemy' || r === 'tree2base') visChanged = true;
      this.lastIdx = best;
      if (this.checkWinner()) return;
    }
  }

  /* --- Сериализация для каждого подключения с учётом личного тумана войны --- */
  slotOf(connId) {
    const idx = this.slots.findIndex(s => s.connId === connId);
    return idx === -1 ? 0 : idx + 1;
  }

  sendTo(conn, payload) { conn.send(JSON.stringify(payload)); }

  broadcastLobby() {
    const payload = {
      type: 'lobby',
      roomId: this.room.id,
      N: this.N,
      enableRelics: this.enableRelics,
      slots: this.slots.map((s, idx) => ({
        idx: idx + 1,
        role: s.role,
        color: s.color,
        strat: s.strat,
        occupied: !!s.connId,
        ready: s.role === 'host' || s.role === 'bot' ? true : !!s.ready,
        name: s.name
      })),
      hostConnId: this.hostConnId
    };
    for (const conn of this.room.getConnections()) {
      this.sendTo(conn, { ...payload, you: this.slotOf(conn.id), isHost: conn.id === this.hostConnId });
    }
  }

  broadcastState() {
    const scores = [0];
    for (let o = 1; o <= this.slots.length; o++) scores.push(this.cnt(o));
    for (const conn of this.room.getConnections()) {
      const you = this.slotOf(conn.id);
      const vis = you > 0 ? this.getVisibleSet(you) : null;
      const cells = this.g.map((t, i) => {
        if (vis !== null && !vis.has(i)) return { fog: true };
        return { o: t.o, base: !!t.base, lvl: t.lvl || 0, def: t.def || 0, wall: !!t.wall, tree: !!t.tree, relic: t.relic || null };
      });
      const needFullCells = (conn._sentMatchId !== this.matchId) || !Array.isArray(conn._prevCells) || conn._prevCells.length !== cells.length;
      const cellDeltas = [];
      if (!needFullCells) {
        const prev = conn._prevCells;
        for (let i = 0; i < cells.length; i++) {
          const a = prev[i], b = cells[i];
          if (!!a.fog !== !!b.fog || a.o !== b.o || a.base !== b.base || a.lvl !== b.lvl || a.def !== b.def || a.wall !== b.wall || a.tree !== b.tree || a.relic !== b.relic) {
            cellDeltas.push([i, b]);
          }
        }
      }
      this.sendTo(conn, {
        type: 'state',
        you,
        N: this.N,
        slots: this.slots.map(s => ({ role: s.role, color: s.color, name: s.name })),
        strats: this.strats,
        ...(needFullCells ? { cells } : { cellDeltas }),
        scores,
        turn: this.turn,
        activeOwner: this.activeOwner,
        turnOrder: this.turnOrder,
        isHost: conn.id === this.hostConnId,
        spdIdx: this.spdIdx,
        ap: this.activeOwner === you ? this.ap : 0,
        income: you > 0 ? this.apFor(you) : 0,
        rel: this.rel,
        activeRelicKeys: this.activeRelicKeys,
        totalRelics: this.totalRelics,
        lastIdx: vis === null || vis.has(this.lastIdx) ? this.lastIdx : -1,
        msg: this.lastMsg,
        // Фильтруем журнал по туману войны: скрываем чужие ходы вне области видимости
        logs: (vis === null
          ? this.logs
          : this.logs.filter(entry => !entry.cells || !entry.cells.length || entry.who === you || entry.cells.some(idx => vis.has(idx)))
        ).map(({ t, who, text }) => ({ t, who, text })),
        over: this.over,
        winner: this.winner,
        ackSeq: conn._lastAckSeq || 0,
        spdAckSeq: conn._lastSpdAckSeq || 0,
        scoreHistoryReset: (conn._sentMatchId !== this.matchId) || (conn._sentScores > this.scoreHistory.length),
        scoreHistoryDelta: ((conn._sentMatchId !== this.matchId) || (conn._sentScores > this.scoreHistory.length))
          ? this.scoreHistory
          : this.scoreHistory.slice(conn._sentScores || 0)
      });
      conn._sentMatchId = this.matchId;
      conn._sentScores = this.scoreHistory.length;
      conn._prevCells = cells;
    }
  }

  /* --- Обработчики WebSocket-событий комнаты --- */
  onConnect(conn, clientId = null) {
    // 1) Приоритетное переподключение по постоянному clientId (работает и в лобби, и в активной игре!)
    if (clientId) {
      const reconIdx = this.slots.findIndex(s => s.clientId === clientId && s.role !== 'bot');
      if (reconIdx !== -1) {
        this.slots[reconIdx].connId = conn.id;
        if (reconIdx === 0 || !this.hostConnId) this.hostConnId = conn.id;
        conn._sentMatchId = -1; conn._prevCells = null;
        if (this.started) this.broadcastState();
        else this.broadcastLobby();
        return;
      }
    }

    // 2) Первый игрок становится хостом
    if (!this.hostConnId && !this.started) {
      this.hostConnId = conn.id;
      this.slots[0].connId = conn.id;
      this.slots[0].clientId = clientId;
      this.slots[0].role = 'host';
      this.slots[0].ready = true;
    } else if (!this.started) {
      // 3) Свободный слот в лобби
      const openIdx = this.slots.findIndex((s, i) => i > 0 && (s.role === 'wait' || s.role === 'human') && !s.connId);
      if (openIdx !== -1) {
        this.slots[openIdx].connId = conn.id;
        this.slots[openIdx].clientId = clientId;
        this.slots[openIdx].role = 'human';
        this.slots[openIdx].ready = false;
      }
    }
    // Если партия уже идёт и clientId не совпал ни с одним игроком —
    // клиент остаётся наблюдателем (you: 0) и не перехватывает чужой отключённый слот.
    if (this.started) this.broadcastState();
    else this.broadcastLobby();
  }

  onClose(conn) {
    const idx = this.slots.findIndex(s => s.connId === conn.id);
    if (idx !== -1) {
      this.slots[idx].connId = null;
      // Во время партии НЕ сбрасываем role и clientId, чтобы игрок вернулся в свой слот
      if (!this.started) {
        this.slots[idx].ready = false;
        this.slots[idx].clientId = null;
        this.slots[idx].role = 'wait';
      }
    }
    if (conn.id === this.hostConnId && !this.started) {
      const nextHuman = this.slots.find(s => s.connId);
      this.hostConnId = nextHuman ? nextHuman.connId : null;
      if (nextHuman) { nextHuman.role = 'host'; nextHuman.ready = true; }
    }
    if (!this.started) this.broadcastLobby();
  }

  onMessage(raw, sender) {
    try {
      this._handleMessage(raw, sender);
    } catch {
      // Игнорируем любые некорректные пакеты, чтобы один клиент не мог уронить сервер
    }
  }

  _handleMessage(raw, sender) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (typeof msg.type !== 'string') return;
    const isHost = sender.id === this.hostConnId;
    const you = this.slotOf(sender.id);

    const pickFreeColor = (used) => {
      for (let c = 1; c <= 8; c++) if (!used.has(c)) return c;
      return 1;
    };

    if (msg.type === 'configure' && isHost && !this.started) {
      if (Number.isInteger(msg.N) && msg.N >= 5 && msg.N <= 32) this.N = msg.N;
      if (typeof msg.enableRelics === 'boolean') this.enableRelics = msg.enableRelics;
      if (Array.isArray(msg.slots) && msg.slots.length >= 2 && msg.slots.length <= 8 && msg.slots.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
        // Не даём хосту тихо перевести подключённых игроков в наблюдатели при уменьшении числа слотов
        const highestConnIdx = this.slots.reduce((mx, sl, i) => sl.connId ? i : mx, -1);
        if (msg.slots.length <= highestConnIdx) {
          this.sendTo(sender, { type: 'error', message: 'Нельзя уменьшить число игроков: сначала освободите слоты.' });
          this.broadcastLobby();
          return;
        }
        const nextSlots = msg.slots.map((s, idx) => {
          const prev = this.slots[idx];
          const keepConn = prev?.connId || null;
          const isSlotHost = !!keepConn && keepConn === this.hostConnId;
          const role = isSlotHost ? 'host' : (keepConn ? 'human' : (s.role === 'bot' ? 'bot' : 'wait'));
          const color = Number.isInteger(s.color) ? Math.max(1, Math.min(8, s.color)) : (idx % 8) + 1;
          return {
            role,
            color,
            strat: ['random', 'aggro', 'safe', 'uni'].includes(s.strat) ? s.strat : 'random',
            connId: keepConn,
            clientId: role === 'bot' ? null : (prev?.clientId || null),
            ready: isSlotHost || role === 'bot' ? true : !!prev?.ready,
            name: COLN[color]
          };
        });
        // Гарантируем уникальность цветов между ВСЕМИ участниками (сначала люди, потом боты/ожидающие)
        const usedColors = new Set();
        for (const sl of nextSlots) {
          if (sl.role === 'host' || sl.role === 'human') {
            if (usedColors.has(sl.color)) { sl.color = pickFreeColor(usedColors); sl.name = COLN[sl.color]; }
            usedColors.add(sl.color);
          }
        }
        for (const sl of nextSlots) {
          if (sl.role !== 'host' && sl.role !== 'human') {
            if (usedColors.has(sl.color)) { sl.color = pickFreeColor(usedColors); sl.name = COLN[sl.color]; }
            usedColors.add(sl.color);
          }
        }
        this.slots = nextSlots;
      }
      this.broadcastLobby();
      return;
    }

    // Любой подключённый не-хост может менять ТОЛЬКО свой цвет.
    // Если этот цвет занят ботом — бот автоматически получает свободный цвет.
    if (msg.type === 'set_color' && !this.started && you > 0) {
      if (!Number.isInteger(msg.color) || msg.color < 1 || msg.color > 8) return;
      const c = msg.color;
      if (this.slots.some((x, i) => i !== you - 1 && (x.role === 'host' || x.role === 'human') && x.connId && x.color === c)) {
        this.broadcastLobby();
        return;
      }
      this.slots[you - 1].color = c;
      this.slots[you - 1].name = COLN[c];
      const used = new Set(this.slots.filter((x, i) => i === you - 1 || x.role !== 'bot').map(x => x.color));
      for (const sl of this.slots) {
        if (sl.role === 'bot' && sl.color === c) {
          sl.color = pickFreeColor(used);
          sl.name = COLN[sl.color];
          used.add(sl.color);
        }
      }
      this.broadcastLobby();
      return;
    }

    // Переключение кнопки «Готов» для подключённых игроков (не хоста)
    if (msg.type === 'toggle_ready' && !this.started && you > 0 && !isHost) {
      this.slots[you - 1].ready = !this.slots[you - 1].ready;
      this.broadcastLobby();
      return;
    }

    if (msg.type === 'start' && isHost && !this.started) {
      const waiting = this.slots.some(s => s.role === 'wait' && !s.connId);
      const unready = this.slots.some(s => s.role === 'human' && s.connId && !s.ready);
      if (waiting || unready) return;
      this.startMatch();
      return;
    }

    if (msg.type === 'act' && this.started && !this.over && you === this.activeOwner) {
      if (!Number.isInteger(msg.cell)) return;
      if (Number.isInteger(msg.seq) && msg.seq > (sender._lastAckSeq || 0)) {
        sender._lastAckSeq = msg.seq;
      }
      const center = msg.cell;
      if (center < 0 || center >= this.g.length) return;
      const mult = [1, 5, 10, 30].includes(msg.mult) ? msg.mult : 1;
      const targets = [];
      if (Array.isArray(msg.rect) && msg.rect.length === 2 && Number.isInteger(msg.rect[0]) && Number.isInteger(msg.rect[1])) {
        const a = Math.max(0, Math.min(this.g.length - 1, msg.rect[0]));
        const b = Math.max(0, Math.min(this.g.length - 1, msg.rect[1]));
        const r1 = Math.min(a / this.N | 0, b / this.N | 0), r2 = Math.max(a / this.N | 0, b / this.N | 0);
        const c1 = Math.min(a % this.N, b % this.N), c2 = Math.max(a % this.N, b % this.N);
        for (let rr = r1; rr <= r2; rr++) {
          for (let ccc = c1; ccc <= c2; ccc++) targets.push(rr * this.N + ccc);
        }
      } else {
        targets.push(center);
      }
      // Волновой проход для области rect: даже если примыкает только один угол/край,
      // все достижимые клетки области заполняются за один клик (до mult действий на клетку).
      const used = new Int32Array(targets.length);
      let didAny = false, lastChanged = center, progressed = true;
      while (progressed && !this.over) {
        progressed = false;
        let encCache = Shared.buildEnclosedCache(this.g, this.N, you);
        for (let ti = 0; ti < targets.length; ti++) {
          if (this.over) break;
          if (used[ti] >= mult) continue;
          const i = targets[ti];
          if (!this.canAct(i, you, encCache)) continue;
          const c = this.cost(i, you, encCache);
          if (c > this.ap) continue;
          const prevOwner = this.g[i].o;
          const prevBaseLvl = this.g[i].base ? this.g[i].lvl : 0;
          this.ap -= c;
          const { r, src } = this.applyAction(i, you);
          let relNote = '';
          if (r === 'strip' && prevOwner > 0 && prevOwner !== you) {
            const d = this.penalizeRelation(prevOwner, you, this.g[i], prevBaseLvl);
            relNote = ` (отн. -${d} → ${this.rel[prevOwner][you]})`;
          }
          this.addLog(you, this.describe(you, i, r, prevOwner, src) + relNote, src >= 0 ? [i, src] : [i]);
          if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
          lastChanged = i;
          used[ti]++;
          didAny = true;
          progressed = true;
          if (this.checkWinner()) break;
          if (r === 'strip' || r === 'enclose' || r === 'take') encCache = Shared.buildEnclosedCache(this.g, this.N, you);
        }
      }
      if (!didAny) {
        if (Number.isInteger(msg.seq)) this.broadcastState();
        return;
      }
      this.lastIdx = lastChanged;
      this.broadcastState();
      const visNow = this.getVisibleSet(you);
      if (!this.over && ![...this.g.keys()].some(j => (visNow === null || visNow.has(j)) && this.canAct(j, you) && this.cost(j, you) <= this.ap)) {
        this.advanceTurn();
      }
      return;
    }

    if (msg.type === 'end_turn' && this.started && !this.over && you === this.activeOwner) {
      this.advanceTurn();
      return;
    }

    // Только хост может менять скорость ботов во время сетевой игры
    if (msg.type === 'set_speed' && isHost) {
      if (Number.isInteger(msg.seq) && msg.seq > (sender._lastSpdAckSeq || 0)) {
        sender._lastSpdAckSeq = msg.seq;
      }
      this.spdIdx = (this.spdIdx + 1) % 3;
      this.broadcastState();
      return;
    }

    // Сдача игрока в сетевом режиме
    if (msg.type === 'surrender' && this.started && !this.over && you > 0) {
      const col = this.slots[you - 1]?.color || 1;
      for (let i = 0; i < this.g.length; i++) {
        if (this.g[i].o === you) { this.g[i].o = 0; this.g[i].def = 0; }
      }
      this.addLog(you, `${COLN[col]} сдался.`);
      this.lastMsg = `${COLN[col]} сдался.`;
      if (this.checkWinner()) { this.broadcastState(); return; }
      if (this.activeOwner === you) { this.advanceTurn(); return; }
      this.broadcastState();
      return;
    }

    // Возврат всей комнаты обратно в лобби (только хост)
    if (msg.type === 'return_lobby' && isHost) {
      this.stopBotTimer();
      this.matchId++;
      this.started = false;
      this.over = false;
      this.lastIdx = -1;
      this.slots.forEach(s => {
        const isSlotHost = !!s.connId && s.connId === this.hostConnId;
        s.role = isSlotHost ? 'host' : (s.connId ? 'human' : (s.role === 'bot' ? 'bot' : 'wait'));
        s.ready = isSlotHost || s.role === 'bot';
      });
      this.broadcastLobby();
      return;
    }

    if (msg.type === 'rematch' && isHost && this.over) {
      this.startMatch();
    }
  }
}


/* ============================================================================
   HTTP + WEBSOCKET СЕРВЕР ДЛЯ RENDER (Node.js + ws)
   ----------------------------------------------------------------------------
   Раздаёт public/index.html по HTTP, отвечает 200 OK на /health и управляет
   изолированными комнатами UpkeepRoom на маршруте /parties/main/<ROOM_CODE>
   (и /ws/<ROOM_CODE>). Пустые комнаты очищаются через 30 минут.
   ============================================================================ */
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
const FAVICON_32 = fs.readFileSync(path.join(PUBLIC_DIR, 'favicon-32x32.png'));
const FAVICON_64 = fs.readFileSync(path.join(PUBLIC_DIR, 'favicon.png'));
const APPLE_ICON = fs.readFileSync(path.join(PUBLIC_DIR, 'apple-touch-icon.png'));
const BG_TILE = fs.readFileSync(path.join(PUBLIC_DIR, 'bg-tile.png'));
const INDEX_HTML_GZ = zlib.gzipSync(INDEX_HTML);
const PORT = Number(process.env.PORT) || 3000;

/* Хранилище активных комнат: roomId -> { game: UpkeepRoom, conns: Set, emptyAt: number|null } */
const rooms = new Map();

function getOrCreateRoom(roomId) {
  let entry = rooms.get(roomId);
  if (!entry) {
    const conns = new Set();
    const roomAdapter = {
      id: roomId,
      getConnections() { return conns; }
    };
    entry = { game: new UpkeepRoom(roomAdapter), conns, emptyAt: null };
    rooms.set(roomId, entry);
  }
  entry.emptyAt = null;
  return entry;
}

/* Автоматическая уборка пустых комнат раз в минуту (через 30 мин простоя) */
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of rooms.entries()) {
    if (entry.emptyAt && now - entry.emptyAt > 30 * 60 * 1000) {
      rooms.delete(id);
    }
  }
}, 60 * 1000).unref();

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  const acceptGz = String(req.headers['accept-encoding'] || '').includes('gzip');
  if (url === '/bg-tile.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(BG_TILE);
    return;
  }
  if (url === '/favicon.png' || url === '/favicon-32x32.png' || url === '/apple-touch-icon.png') {
    const buf = url === '/favicon-32x32.png' ? FAVICON_32 : (url === '/apple-touch-icon.png' ? APPLE_ICON : FAVICON_64);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(buf);
    return;
  }
  if (url === '/shared.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Vary': 'Accept-Encoding',
      ...(acceptGz ? { 'Content-Encoding': 'gzip' } : {})
    });
    res.end(acceptGz ? SHARED_JS_GZ : SHARED_JS);
    return;
  }
  // Для всех обычных запросов отдаём клиент игры (с gzip-сжатием ~48 КБ вместо ~170 КБ)
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Vary': 'Accept-Encoding',
    ...(acceptGz ? { 'Content-Encoding': 'gzip' } : {})
  });
  res.end(acceptGz ? INDEX_HTML_GZ : INDEX_HTML);
});

const wss = new WebSocketServer({ server });

function normalizeRoomId(raw) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(raw || ''));
  } catch {
    return '';
  }
  const cleaned = decoded.trim().toUpperCase().replace(/^UPK-?/, '').replace(/[^A-Z0-9]/g, '');
  return cleaned ? 'UPK-' + cleaned.slice(0, 8) : '';
}

wss.on('connection', (ws, req) => {
  let fullUrl;
  try {
    fullUrl = new URL(req.url || '/', 'http://localhost');
  } catch {
    ws.close(1008, 'Invalid URL');
    return;
  }
  const m = fullUrl.pathname.match(/^\/(?:parties\/main|ws)\/([^/]+)/);
  if (!m) {
    ws.close(1008, 'Invalid room path');
    return;
  }
  const roomId = normalizeRoomId(m[1]);
  if (!roomId) { ws.close(1008, 'Invalid room code'); return; }
  const isJoin = fullUrl.searchParams.get('mode') === 'join';
  // Если друг подключается по коду несуществующей комнаты — не создаём фейковую комнату
  if (isJoin && !rooms.has(roomId)) {
    ws.send(JSON.stringify({ type: 'error', message: `Комната ${roomId} не найдена.` }));
    ws.close(1000, 'Room not found');
    return;
  }
  const entry = getOrCreateRoom(roomId);
  ws.id = randomUUID();
  entry.conns.add(ws);

  const clientId = (fullUrl.searchParams.get('cid') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || null;
  entry.game.onConnect(ws, clientId);

  ws.on('message', data => {
    entry.game.onMessage(data.toString(), ws);
  });

  ws.on('close', () => {
    entry.conns.delete(ws);
    entry.game.onClose(ws);
    if (entry.conns.size === 0) entry.emptyAt = Date.now();
  });

  ws.on('error', () => {
    try { ws.close(); } catch {}
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`upkeep server listening on http://localhost:${PORT}`);
});
