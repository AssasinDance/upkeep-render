/* ============================================================================
   СЕРВЕР КОМНАТЫ «upkeep» НА PARTYKIT (WebSocket)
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

const ROM = ['', 'I', 'II', 'III', 'IV', 'V'];
const MAXL = 5;
const COLN = ['', 'Синий', 'Красный', 'Зелёный', 'Жёлтый', 'Фиолетовый', 'Бирюзовый', 'Коричневый', 'Розовый'];
const RELIC_KEYS = ['knife', 'ram', 'wall', 'flask', 'pick'];
const RELICS = {
  knife: { name: 'Нож',   desc: 'снятие цвета без защиты бесплатно (0 Р)' },
  ram:   { name: 'Таран', desc: 'уничтожает всю защиту врага за 1 Р' },
  wall:  { name: 'Стена', desc: 'снятие цвета с ваших баз и ♣ стоит 5 Р' },
  flask: { name: 'Колба', desc: 'укрепление дерева ♣ превращает его в базу I' },
  pick:  { name: 'Кирка', desc: 'бесплатно ломает стену (0 Р)' }
};

/* Архетипы ИИ (те же веса, что и в одиночном клиенте) */
const S = {
  aggro: {
    cp: 0.5, up: 0.8, split: 4.0, splitMin: 1.2, atk: 2.2, base: 22, tree: 5,
    fw: 0.8, fd: 1.1, ft: 2.2, fb: 2.0, fth: 0.8, calmDefCap: 1, maxDef: 4,
    defBaseUrg: 5.5, defTreeUrg: 2.0, closeRing: 6.0,
    d: 'агрессор (рвётся к базам и ♣)'
  },
  safe: {
    cp: 1.6, up: 3.0, split: 6.2, splitMin: 1.5, atk: -1.5, base: 6.5, tree: 2.5,
    fw: 2.2, fd: 0.55, ft: 6.5, fb: 6.0, fth: 0.05, calmDefCap: 3, maxDef: 7,
    defBaseUrg: 9.5, defTreeUrg: 4.2, closeRing: 10.5,
    d: 'осторожный (укрепляет ♣, окружение баз и бережёт ресурсы)'
  },
  uni: {
    cp: 0.8, up: 5.2, split: 9.2, splitMin: 1.5, atk: 0, base: 13, tree: 2,
    fw: 1.4, fd: 0.75, ft: 4.0, fb: 3.4, fth: 0.15, calmDefCap: 2, maxDef: 5,
    defBaseUrg: 7.8, defTreeUrg: 3.0, closeRing: 8.8,
    d: 'универсал (упор на экономику и развитие баз)'
  }
};

class UpkeepRoom {
  constructor(room) {
    this.room = room;
    this.hostConnId = null;

    // Параметры лобби (до старта партии)
    this.N = 8;
    this.enableRelics = false;
    this.spdIdx = 0; // 0: 1× (200ms), 1: 3× (60ms), 2: Мгнов. (0ms)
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
    this.ap = 0;
    this.lastIdx = -1;
    this.lastMsg = '';
    this.logs = [];
    this.scoreHistory = [];
    this.winner = 0;
  }

  stopBotTimer() {
    if (this.botTimer) { clearTimeout(this.botTimer); this.botTimer = null; }
  }

  /* --- Утилиты сетки --- */
  nb(i) {
    const N = this.N, r = i / N | 0, c = i % N, o = [];
    if (r > 0) o.push(i - N);
    if (r < N - 1) o.push(i + N);
    if (c > 0) o.push(i - 1);
    if (c < N - 1) o.push(i + 1);
    return o;
  }
  cheb(a, b) {
    const N = this.N;
    return Math.max(Math.abs((a / N | 0) - (b / N | 0)), Math.abs(a % N - b % N));
  }
  manh(a, b) {
    const N = this.N;
    return Math.abs((a / N | 0) - (b / N | 0)) + Math.abs(a % N - b % N);
  }
  coord(i) { return String.fromCharCode(65 + (i % this.N)) + ((i / this.N | 0) + 1); }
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
  canSplitBase(i, who) {
    const t = this.g[i];
    return !t.wall && t.o === who && !t.base && this.findMaxBaseNeighbor(i, who) !== -1;
  }
  cost(i, who) {
    const t = this.g[i];
    if (t.wall) return this.hasRelic(who, 'pick') ? 0 : 99;
    if (t.o === who && t.base) return t.lvl < MAXL ? t.lvl : 1;
    if (t.o !== who && !t.wall && this.isCellInEnclosed(i, who)) return 0;
    if (t.o !== 0 && t.o !== who && t.def === 0) {
      if ((t.base || t.tree) && this.hasRelic(t.o, 'wall')) return 5;
      if (this.hasRelic(who, 'knife')) return 0;
    }
    return 1;
  }
  canAct(i, who) {
    const t = this.g[i];
    if (t.wall) return this.hasRelic(who, 'pick') && this.nb(i).some(j => this.g[j].o === who);
    // Свою базу до V ур. можно улучшать при окружении; на V ур. — свободно укреплять
    if (t.o === who) return t.base ? (t.lvl < MAXL ? this.isBaseSurrounded(i, who) : true) : true;
    // Клетка внутри готового замкнутого контура также кликабельна (бесплатный захват области за 0 Р)
    if (this.isCellInEnclosed(i, who)) return true;
    return this.nb(i).some(j => this.g[j].o === who);
  }
  apFor(who) {
    let income = 1;
    for (let i = 0; i < this.g.length; i++) {
      const t = this.g[i];
      if (t.o !== who) continue;
      if (t.base) income += 2 + t.lvl + this.nb(i).filter(j => this.g[j].base || this.g[j].tree).length;
      if (t.tree) income += 1;
    }
    return income;
  }
  /* Компенсация первого хода: +1/+2/+3 ресурса игрокам 2/3/4 на 1-м раунде */
  firstTurnBonus(who) {
    return this.turn === 1 && who >= 2 ? Math.min(3, who - 1) : 0;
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
    const N = this.N, g = this.g;
    const isBorder = i => g[i].wall || g[i].o === who || i === extraIdx;
    const visited = new Uint8Array(g.length);
    const result = [];
    for (let start = 0; start < g.length; start++) {
      if (visited[start] || isBorder(start)) continue;
      const comp = [], q = [start];
      visited[start] = 1;
      let top = false, bottom = false, left = false, right = false;
      let hasEnemy = false, touchesWho = false;
      let head = 0;
      while (head < q.length) {
        const x = q[head++];
        comp.push(x);
        const r = x / N | 0, c = x % N;
        if (r === 0) top = true;
        if (r === N - 1) bottom = true;
        if (c === 0) left = true;
        if (c === N - 1) right = true;
        if (g[x].o !== 0 && g[x].o !== who) hasEnemy = true;
        for (const y of this.nb(x)) {
          if (g[y].o === who || y === extraIdx) { touchesWho = true; continue; }
          if (!g[y].wall && !visited[y]) { visited[y] = 1; q.push(y); }
        }
      }
      if (!touchesWho) continue;
      const edgeCount = (top ? 1 : 0) + (bottom ? 1 : 0) + (left ? 1 : 0) + (right ? 1 : 0);
      let captured = false;
      if (!hasEnemy) {
        if (edgeCount <= 1) {
          captured = true;
        } else if (edgeCount === 2) {
          const opposite = (top && bottom) || (left && right);
          if (!opposite) captured = true;
        }
      }
      if (captured) {
        for (const idx of comp) result.push(idx);
      }
    }
    return result;
  }

  /* Возвращает массив индексов замкнутой компоненты, содержащей клетку idx (или []). */
  getEnclosedComponentAt(idx, who) {
    const t = this.g[idx];
    if (!t || t.wall || t.o === who) return [];
    const all = this.findEnclosedCells(who, -1);
    if (!all.includes(idx)) return [];
    const set = new Set(all);
    const comp = [], seen = new Set([idx]), q = [idx];
    while (q.length) {
      const x = q.pop();
      comp.push(x);
      for (const y of this.nb(x)) {
        if (set.has(y) && !seen.has(y)) { seen.add(y); q.push(y); }
      }
    }
    return comp;
  }

  isCellInEnclosed(idx, who) {
    const t = this.g[idx];
    if (!t || t.wall || t.o === who) return false;
    return this.findEnclosedCells(who, -1).includes(idx);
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
    const flipped = this.findEnclosedCells(who, idx);
    if (!flipped.length) return 0;
    let bonus = 0;
    for (const i of flipped) {
      const t = this.g[i];
      if (t.base) bonus += 16;
      if (t.relic) bonus += 14;
      if (t.tree) bonus += 6;
      if (t.o !== 0) bonus += 2;
    }
    return flipped.length * 5 + bonus;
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
    pos.forEach((p, k) => { this.g[p] = { o: k + 1, base: true, home: k + 1, def: 0, lvl: 1 }; });

    // Меньше стен на небольших и средних сетках для простора манёвра и контуров
    const wc = N <= 6 ? Math.round(N * N * 0.16)
             : N <= 8 ? Math.round(N * N * 0.18)
             : N <= 10 ? Math.round(N * N * 0.21)
             : Math.round(N * N * 0.26);
    const conn = () => {
      const free = [...this.g.keys()].filter(j => !this.g[j].wall);
      const seen = new Set([free[0]]), q = [free[0]];
      while (q.length) {
        const x = q.pop();
        for (const y of this.nb(x)) if (!this.g[y].wall && !seen.has(y)) { seen.add(y); q.push(y); }
      }
      return seen.size === free.length;
    };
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

    const tc = Math.round(Math.sqrt(N * N));
    let k = 0, cs = [...this.g.keys()].filter(j => !this.g[j].base && !this.g[j].wall && !pos.some(p => this.cheb(p, j) < 2));
    while (k < tc && cs.length) {
      const j = cs.splice(Math.random() * cs.length | 0, 1)[0];
      this.g[j].tree = true; k++;
      cs = cs.filter(x => this.cheb(x, j) >= 2);
    }

    this.activeRelicKeys = [];
    if (this.enableRelics) {
      // 5 реликвий только на больших сетках (12×12+); средним — 3, малым — 1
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
    this.activeOwner = 1;
    this.ap = this.apFor(1);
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
        if (t.lvl < MAXL) { t.lvl++; t.def++; return { r: 'up', src: -1 }; }
        t.def++; return { r: 'fort', src: -1 };
      }
      const srcBase = this.findMaxBaseNeighbor(i, who);
      if (srcBase !== -1) {
        // Уровень 5 исходной базы И защита целевой клетки сохраняются!
        t.base = true; t.lvl = 1;
        return { r: 'split', src: srcBase };
      }
      if (t.tree && this.hasRelic(who, 'flask')) {
        t.tree = false; t.base = true; t.lvl = 1; t.def = 0;
        return { r: 'alchemy', src: -1 };
      }
      t.def++;
      // Лесопилка с 10 защиты автоматически превращается в базу I уровня
      if (t.tree && t.def >= 10) {
        t.tree = false; t.base = true; t.lvl = 1; t.def = 0;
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
    if (this.totalRelics > 1) {
      const rw = alive.find(o => this.countRelics(o) === this.totalRelics);
      if (rw) {
        this.over = true; this.winner = rw;
        this.lastMsg = `${COLN[this.slots[rw - 1].color]} победил, собрав все ${this.totalRelics} реликвии!`;
        this.addLog(rw, this.lastMsg); this.recordScores();
        return true;
      }
    }
    if (alive.length === 1) {
      const w = alive[0];
      this.over = true; this.winner = w;
      this.lastMsg = `${COLN[this.slots[w - 1].color]} победил!`;
      this.addLog(w, this.lastMsg); this.recordScores();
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

  advanceTurn() {
    if (this.over || !this.started) return;
    const PL = this.slots.length;
    let next = this.activeOwner;
    for (let step = 0; step < PL; step++) {
      next++;
      if (next > PL) {
        next = 1;
        this.turn++;
        this.recordScores();
        this.decayRelations();
        this.penalizeLeader();
      }
      if (this.cnt(next) > 0) break;
    }
    this.activeOwner = next;
    this.ap = this.apFor(next);
    // Сбрасываем выделение последней клетки при передаче хода живому игроку
    if (this.slots[next - 1].role !== 'bot') this.lastIdx = -1;
    this.lastMsg = `Ход: ${COLN[this.slots[next - 1].color]}`;
    this.broadcastState();
    this.maybeRunBots();
  }

  /* Выбор одного шага ИИ бота who (с учётом тумана войны, реликвий и отношений) */
  pickBotMove(who, left) {
    const Q = S[this.strats[who] || 'uni'];
    const vis = this.getVisibleSet(who);
    let best = null, bs = -1e9;
    for (let j = 0; j < this.g.length; j++) {
      if (vis && !vis.has(j)) continue;
      if (!this.canAct(j, who) || this.cost(j, who) > left) continue;
      const t = this.g[j], nbs = this.nb(j);
      let s;
      if (t.o === who) {
        const adjSyn = nbs.filter(k => this.g[k].base || this.g[k].tree).length;
        const baseThreat = this.g.some((c, ci) => c.o === who && c.base && this.nb(ci).some(k => this.g[k].o !== 0 && this.g[k].o !== who && (!vis || vis.has(k))));
        if (t.base) {
          if (t.lvl < MAXL) { s = Q.up - t.lvl * 0.4 + adjSyn * 0.85 - (baseThreat ? 3.0 : 0) + Math.random() * 0.35; if (s < 0.6) continue; }
          else {
            // Укрепление базы V уровня (особенно при соседстве с врагом)
            const adjEB = nbs.filter(k => this.g[k].o !== 0 && this.g[k].o !== who).length;
            if (t.def >= Q.maxDef + 2 || (adjEB === 0 && t.def >= Q.calmDefCap + 2)) continue;
            s = 1.6 + adjEB * Q.fw + adjSyn * 0.7 - t.def * 0.55 + Math.random() * 0.35;
            if (s < Q.fth) continue;
          }
        } else if (this.findMaxBaseNeighbor(j, who) !== -1) {
          // Деление базы V уровня БЕЗ сброса уровня и С сохранением защиты целевой клетки!
          s = Q.split + adjSyn * 3.8 + Math.min(2, t.def * 0.35) - (baseThreat ? 4.5 : 0) + Math.random() * 0.35;
          if (s < Q.splitMin) continue;
        } else if (t.tree && this.hasRelic(who, 'flask')) {
          s = 9.5 + adjSyn * 2.8 + Math.random() * 0.35;
        } else {
          // Для лесопилки разрешаем доходить до 10 защиты ради превращения в базу I
          const cap = t.tree ? 10 : Q.maxDef;
          if (t.def >= cap) continue;
          if (t.tree && t.def >= 4) {
            s = 3.2 + (t.def - 3) * 1.4 + adjSyn * 1.2 + Math.random() * 0.35;
            if (s > bs) { bs = s; best = j; }
            continue;
          }
          const adjE = nbs.filter(k => this.g[k].o !== 0 && this.g[k].o !== who).length;
          const nearBase = nbs.some(k => this.g[k].base && this.g[k].o === who);
          if (adjE === 0 && !((t.tree || nearBase) && Q.calmDefCap > 0 && t.def < Q.calmDefCap)) continue;
          const adjOpenBase = nearBase && nbs.some(k => this.g[k].o === who && this.g[k].base && this.nb(k).some(n => this.g[n].o === 0 && !this.g[n].wall));
          s = adjE * Q.fw - (t.def * Q.fd + (t.def >= 3 ? (t.def - 2) * 1.45 : 0)) + (t.tree ? Q.ft : 0) + (nearBase ? Q.fb : 0) - (adjE === 0 && adjOpenBase ? 5 : 0) + Math.random() * 0.35;
          if (s < Q.fth) continue;
        }
      } else {
        const isEnemy = t.o !== 0;
        const anger = isEnemy ? Math.max(0, -this.rel[who][t.o]) : 0;
        const canBreakNow = isEnemy && left >= 2 + t.def;
        const nearOwnBase = nbs.some(k => this.g[k].o === who && this.g[k].base);
        const freeN = nbs.filter(k => this.g[k].o === 0 && !this.g[k].wall).length;
        const mineN = nbs.filter(k => this.g[k].o === who).length;
        const fogAdj = vis ? nbs.some(k => !vis.has(k) && !this.g[k].wall) : false;
        s = (isEnemy ? 2.2 + Q.atk : 2.1 + freeN * 0.45 + (fogAdj ? 1.1 : 0)) - (isEnemy ? 1 + (canBreakNow && (t.tree || t.base) ? t.def * 0.25 : t.def) : 1) * Math.max(0.22, Q.cp - anger * 0.08) + Math.random() * 0.45;
        // Если клетка уже внутри готового контура — бесплатно забираем всю область (0 Р)!
        const readyComp = !t.wall ? this.getEnclosedComponentAt(j, who) : [];
        if (readyComp.length) {
          let eb = 0;
          for (const ci of readyComp) {
            const ct = this.g[ci];
            if (ct.base) eb += 18; if (ct.relic) eb += 16; if (ct.tree) eb += 8; if (ct.o !== 0) eb += 3;
          }
          s = 12 + readyComp.length * 6.5 + eb + Math.random() * 0.35;
          if (s > bs) { bs = s; best = j; }
          continue;
        }
        // Бонус за шаг, который создаёт новый готовый контур
        if (!isEnemy && !t.wall && mineN >= 1) s += this.simulateEnclosure(j, who);
        // Бонус синергии: дерево ♣ рядом со своей базой даёт сразу +2 Р/ход
        if (t.tree && nearOwnBase) s += 4.2;
        if (t.base) {
          const adjSyn = nbs.filter(k => this.g[k].base || this.g[k].tree).length;
          s += adjSyn * 2.2;
        }
        if (anger > 0) s += Math.min(24, anger * 0.9);
        else if (isEnemy && this.rel[who][t.o] > 0) s -= this.rel[who][t.o] * 0.14;
        if (!isEnemy && nearOwnBase) s += Q.closeRing;
        // Прогноз следующего хода соперника: если вражеская клетка стоит вплотную к нашей базе,
        // враг сможет забрать её в свой ход — резко повышаем приоритет её нейтрализации!
        if (isEnemy && nearOwnBase) {
          const threatBases = nbs.filter(k => this.g[k].o === who && this.g[k].base);
          const maxThreat = Math.max(...threatBases.map(k => 16 + this.g[k].lvl * 3 + this.nb(k).filter(x => this.g[x].base || this.g[x].tree).length * 2));
          const stratW = Q.atk > 1 ? 0.95 : Q.atk < 0 ? 1.3 : 1.1;
          s += Q.defBaseUrg + maxThreat * stratW * (canBreakNow ? 1.0 : 0.45);
        }
        if (t.base) s += Q.base + (!isEnemy ? 12 : canBreakNow ? 10 : 0);
        if (t.relic) s += 12 + (!isEnemy ? 5 : 2);
        if (t.tree) s += Q.tree + (canBreakNow ? 5.5 : 0);
        if (t.wall) s += 4.2;
        if (isEnemy && !canBreakNow) s -= 6;
      }
      if (s > bs) { bs = s; best = j; }
    }
    return best;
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
      // Мгновенный режим
      let guard = 0;
      while (!this.over && this.slots[this.activeOwner - 1].role === 'bot' && guard++ < 40) {
        this.runBotTurnInstant(this.activeOwner);
        if (this.over) break;
        this.stepNextOwner();
      }
      if (this.slots[this.activeOwner - 1].role !== 'bot') this.lastIdx = -1;
      this.broadcastState();
      return;
    }

    const who = this.activeOwner;
    let left = this.apFor(who) + this.firstTurnBonus(who), steps = 0;
    const tick = () => {
      if (this.matchId !== mid || this.over || !this.started) return;
      const best = left >= 0 && steps++ < 180 ? this.pickBotMove(who, left) : null;
      if (best === null) {
        this.stepNextOwner();
        if (this.slots[this.activeOwner - 1].role !== 'bot') this.lastIdx = -1;
        this.broadcastState();
        this.maybeRunBots();
        return;
      }
      const prevOwner = this.g[best].o;
      const prevBaseLvl = this.g[best].base ? this.g[best].lvl : 0;
      left -= this.cost(best, who);
      const { r, src } = this.applyAction(best, who);
      let relNote = '';
      if (r === 'strip' && prevOwner > 0 && prevOwner !== who) {
        const d = this.penalizeRelation(prevOwner, who, this.g[best], prevBaseLvl);
        relNote = ` (отн. -${d} → ${this.rel[prevOwner][who]})`;
      }
      this.addLog(who, this.describe(who, best, r, prevOwner, src) + relNote, src >= 0 ? [best, src] : [best]);
      if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
      this.lastIdx = best;
      this.checkWinner();
      this.broadcastState();
      if (!this.over) this.botTimer = setTimeout(tick, speeds[this.spdIdx] ?? 220);
    };
    this.botTimer = setTimeout(tick, delay);
  }

  stepNextOwner() {
    const PL = this.slots.length;
    let next = this.activeOwner;
    for (let step = 0; step < PL; step++) {
      next++;
      if (next > PL) {
        next = 1;
        this.turn++;
        this.recordScores();
        this.decayRelations();
        this.penalizeLeader();
      }
      if (this.cnt(next) > 0) break;
    }
    this.activeOwner = next;
    this.ap = this.apFor(next) + this.firstTurnBonus(next);
    this.lastMsg = `Ход: ${COLN[this.slots[next - 1].color]}`;
  }

  runBotTurnInstant(who) {
    let left = this.apFor(who) + this.firstTurnBonus(who), steps = 0;
    while (left >= 0 && !this.over && steps++ < 180) {
      const best = this.pickBotMove(who, left);
      if (best === null) break;
      const prevOwner = this.g[best].o;
      const prevBaseLvl = this.g[best].base ? this.g[best].lvl : 0;
      left -= this.cost(best, who);
      const { r, src } = this.applyAction(best, who);
      let relNote = '';
      if (r === 'strip' && prevOwner > 0 && prevOwner !== who) {
        const d = this.penalizeRelation(prevOwner, who, this.g[best], prevBaseLvl);
        relNote = ` (отн. -${d} → ${this.rel[prevOwner][who]})`;
      }
      this.addLog(who, this.describe(who, best, r, prevOwner, src) + relNote, src >= 0 ? [best, src] : [best]);
      if (r === 'strip' || r === 'enclose') this.pruneDisconnected();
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
      this.sendTo(conn, {
        type: 'state',
        you,
        N: this.N,
        slots: this.slots.map(s => ({ role: s.role, color: s.color, name: s.name })),
        strats: this.strats,
        cells,
        scores,
        turn: this.turn,
        activeOwner: this.activeOwner,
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
        scoreHistory: this.scoreHistory
      });
    }
  }

  /* --- Обработчики WebSocket-событий PartyKit --- */
  onConnect(conn, clientId = null) {
    // 1) Приоритетное переподключение по постоянному clientId (работает и в лобби, и в активной игре!)
    if (clientId) {
      const reconIdx = this.slots.findIndex(s => s.clientId === clientId && s.role !== 'bot');
      if (reconIdx !== -1) {
        this.slots[reconIdx].connId = conn.id;
        if (reconIdx === 0 || !this.hostConnId) this.hostConnId = conn.id;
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
    } else {
      // 4) Фоллбэк во время активной игры: если у живого игрока оборвалась связь,
      //    занимаем отключённый слот, чтобы персонаж не «повисал» без игрока.
      const dcIdx = this.slots.findIndex(s => (s.role === 'human' || s.role === 'host') && !s.connId);
      if (dcIdx !== -1) {
        this.slots[dcIdx].connId = conn.id;
        if (clientId) this.slots[dcIdx].clientId = clientId;
        if (dcIdx === 0 || !this.hostConnId) this.hostConnId = conn.id;
      }
    }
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
        if (idx !== 0) this.slots[idx].role = 'wait';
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
      if (Number.isInteger(msg.N) && msg.N >= 5 && msg.N <= 16) this.N = msg.N;
      if (typeof msg.enableRelics === 'boolean') this.enableRelics = msg.enableRelics;
      if (Array.isArray(msg.slots) && msg.slots.length >= 2 && msg.slots.length <= 8 && msg.slots.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
        const nextSlots = msg.slots.map((s, idx) => {
          const prev = this.slots[idx];
          const keepConn = idx === 0 ? this.hostConnId : (prev?.connId || null);
          const role = idx === 0 ? 'host' : (keepConn ? 'human' : (s.role === 'bot' ? 'bot' : 'wait'));
          const color = Number.isInteger(s.color) ? Math.max(1, Math.min(8, s.color)) : (idx % 8) + 1;
          return {
            role,
            color,
            strat: ['random', 'aggro', 'safe', 'uni'].includes(s.strat) ? s.strat : 'random',
            connId: keepConn,
            clientId: role === 'bot' ? null : (prev?.clientId || null),
            ready: role === 'host' || role === 'bot' ? true : !!prev?.ready,
            name: COLN[color]
          };
        });
        // Гарантируем, что у ботов нет такого же цвета, как у игроков
        const usedByHumans = new Set(nextSlots.filter(x => x.role !== 'bot').map(x => x.color));
        const usedAll = new Set(usedByHumans);
        for (const sl of nextSlots) {
          if (sl.role === 'bot') {
            if (usedByHumans.has(sl.color)) {
              sl.color = pickFreeColor(usedAll);
              sl.name = COLN[sl.color];
            }
            usedAll.add(sl.color);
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
      const i = msg.cell;
      if (i < 0 || i >= this.g.length) return;
      if (!this.canAct(i, you)) return;
      const c = this.cost(i, you);
      if (c > this.ap) return;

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
      this.lastIdx = i;
      this.checkWinner();
      this.broadcastState();
      if (!this.over && ![...this.g.keys()].some(j => this.canAct(j, you) && this.cost(j, you) <= this.ap)) {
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
      this.spdIdx = (this.spdIdx + 1) % 3;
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
      this.slots.forEach((s, idx) => {
        s.ready = idx === 0 || s.role === 'bot';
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
   (и /ws/<ROOM_CODE>). Пустые комнаты очищаются через 10 минут.
   ============================================================================ */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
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

/* Автоматическая уборка пустых комнат раз в минуту (через 10 мин простоя) */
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
  // Для всех обычных запросов отдаём клиент игры
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(INDEX_HTML);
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
