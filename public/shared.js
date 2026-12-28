/* ============================================================================
   ОБЩИЙ МОДУЛЬ ПРАВИЛ И ИИ «upkeep» (public/shared.js)
   ----------------------------------------------------------------------------
   Единый источник правды для клиента (public/index.html) и сервера (server.js):
     - константы (ROM, MAXL, MAX_ROUNDS, AI_MAX_STEPS, COLN, RELIC_KEYS, RELICS, S);
     - предвычисление таблицы соседей (getNeighborsTable / neighbors);
     - кэширование замкнутых контуров за один обход поля;
     - BFS с указателем головы (без Array.shift) и Дейкстра на двоичной куче;
     - единое правило обновления плана ИИ (shouldRefreshPlan) и единый chooseBotMove
       с предварительным отсевом кандидатов перед дорогими эвристиками.
   ============================================================================ */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.UpkeepShared = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ROM = ['', 'I', 'II', 'III', 'IV', 'V'];
  const MAXL = 5;
  const MAX_ROUNDS = 100;   // Предел раундов: после 100-го итог подводится по территории (или ничья)
  const AI_MAX_STEPS = 200; // Единый лимит действий бота за ход в одиночной и сетевой игре
  const COLN = ['', 'Синий', 'Красный', 'Зелёный', 'Жёлтый', 'Фиолетовый', 'Бирюзовый', 'Коричневый', 'Розовый'];
  const RELIC_KEYS = ['knife', 'ram', 'wall', 'flask', 'pick'];
  const RELICS = {
    knife: { sym: '†', name: 'Нож',   desc: 'снятие цвета без защиты бесплатно (0 Р)' },
    ram:   { sym: '⛨', name: 'Таран', desc: 'уничтожает всю защиту врага за 1 Р' },
    wall:  { sym: '⊞', name: 'Стена', desc: 'снятие цвета с ваших баз и ♣ стоит 5 Р' },
    flask: { sym: '⚗', name: 'Колба', desc: 'укрепление дерева ♣ превращает его в базу I' },
    pick:  { sym: '⛏', name: 'Кирка', desc: 'бесплатно ломает стену (0 Р)' }
  };

  /* Единые веса стратегий ИИ:
     - Aggro: учитывает экономический риск на больших картах (чуть выше up/split/tree),
       но сохраняет приоритет быстрого давления и устранения соперника.
     - Safe: чуть строже охраняет базы и узкие проходы.
     - Uni: сбалансированная экономика, расширение и атака. */
  const S = {
    aggro: {
      cp: 0.55, up: 1.5, split: 5.4, splitMin: 1.25, atk: 2.25, base: 24, tree: 6.5,
      fw: 0.85, fd: 1.05, ft: 2.4, fb: 2.2, fth: 0.75, calmDefCap: 1, maxDef: 4,
      defBaseUrg: 6.0, defTreeUrg: 2.4, closeRing: 6.6,
      d: 'агрессор (рвётся к базам и ♣)'
    },
    safe: {
      cp: 0.92, up: 3.6, split: 7.2, splitMin: 1.4, atk: 0.35, base: 15.0, tree: 5.0,
      fw: 1.5, fd: 0.82, ft: 3.8, fb: 3.7, fth: 0.38, calmDefCap: 2, maxDef: 5,
      defBaseUrg: 10.6, defTreeUrg: 4.5, closeRing: 10.8,
      d: 'осторожный (укрепляет ♣, окружение баз и бережёт ресурсы)'
    },
    uni: {
      cp: 0.82, up: 4.8, split: 8.6, splitMin: 1.5, atk: 0.15, base: 13.5, tree: 2.8,
      fw: 1.4, fd: 0.75, ft: 4.0, fb: 3.4, fth: 0.18, calmDefCap: 2, maxDef: 5,
      defBaseUrg: 7.8, defTreeUrg: 3.0, closeRing: 8.8,
      d: 'универсал (упор на экономику и развитие баз)'
    }
  };

  /* Перемешивание Фишера—Йейтса (для честного спавна баз и случайного порядка ходов) */
  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
  }

  /* Таблица предвычисленных соседей по размеру поля N (без аллокаций на каждый вызов) */
  const _nbCache = new Map();
  function getNeighborsTable(N) {
    let tbl = _nbCache.get(N);
    if (tbl) return tbl;
    tbl = new Array(N * N);
    for (let i = 0; i < N * N; i++) {
      const r = i / N | 0, c = i % N, out = [];
      if (r > 0) out.push(i - N);
      if (r < N - 1) out.push(i + N);
      if (c > 0) out.push(i - 1);
      if (c < N - 1) out.push(i + 1);
      tbl[i] = out;
    }
    _nbCache.set(N, tbl);
    return tbl;
  }
  function neighbors(i, N) {
    return getNeighborsTable(N)[i];
  }

  /* Двоичная мин-куча для быстрого алгоритма Дейкстры O(E log V) */
  class MinHeap {
    constructor() { this.a = []; }
    get size() { return this.a.length; }
    push(node) {
      const a = this.a;
      a.push(node);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (a[p].c <= a[i].c) break;
        const t = a[p]; a[p] = a[i]; a[i] = t;
        i = p;
      }
    }
    pop() {
      const a = this.a;
      const top = a[0];
      const last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        const n = a.length;
        while (true) {
          let m = i, l = (i << 1) + 1, r = l + 1;
          if (l < n && a[l].c < a[m].c) m = l;
          if (r < n && a[r].c < a[m].c) m = r;
          if (m === i) break;
          const t = a[m]; a[m] = a[i]; a[i] = t;
          i = m;
        }
      }
      return top;
    }
  }

  /* Компенсация преимущества первого хода:
     - дуэль (playerCount === 2): +2 второму игроку;
     - 3+ игроков: 0 / 0 / +1 / +2 (по месту в turnOrder) на первом раунде. */
  /* Компенсация позднего старта на 1-м раунде:
     - дуэль (playerCount === 2): +2 второму игроку;
     - 3+ игроков: 1-му = 0, 2-му = 0, 3-му = +1, 4-му и далее = +2. */
  function firstTurnBonus(turn, who, playerCount = 4) {
    if (turn !== 1 || who < 2) return 0;
    if (playerCount === 2) return 2;
    return Math.min(2, Math.max(0, who - 2));
  }

  /* Excel-нотация столбцов для больших сеток: 0->A, 25->Z, 26->AA, 31->AF */
  function colLabel(c) {
    let n = c + 1, out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  /* Количество стен: меньше на малых и средних сетках для простора манёвра и контуров */
  /* Адаптивный размер пакета действий ИИ за один тик таймера:
     на больших картах (24×24 и 32×32) выполняем 10–12 действий перед обновлением интерфейса. */
  function aiBatchSizeFor(N) {
    if (N >= 32) return 12;
    if (N >= 24) return 10;
    return 1;
  }

  function wallCountFor(N) {
    if (N <= 6) return Math.round(N * N * 0.16);
    if (N <= 8) return Math.round(N * N * 0.18);
    if (N <= 10) return Math.round(N * N * 0.21);
    return Math.round(N * N * 0.26);
  }

  /* Классы внешних сторон замкнутого контура (enc-t/b/l/r) для цельной подсветки области */
  function encEdgeClasses(i, N, encSet) {
    if (!encSet.has(i)) return '';
    const r = i / N | 0, c = i % N;
    let cls = ' can-enclose';
    if (r === 0 || !encSet.has(i - N)) cls += ' enc-t';
    if (r === N - 1 || !encSet.has(i + N)) cls += ' enc-b';
    if (c === 0 || !encSet.has(i - 1)) cls += ' enc-l';
    if (c === N - 1 || !encSet.has(i + 1)) cls += ' enc-r';
    return cls;
  }

  /* Поиск замкнутых клеток: ЛЮБОЙ контур (0, 1 или 2 соседних края) захватывается,
     ТОЛЬКО если внутри НЕТ врагов. Использует предвычисленную таблицу соседей и BFS с head. */
  function findEnclosedCells(g, N, who, extraIdx = -1) {
    const nbTbl = getNeighborsTable(N);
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
        const nbs = nbTbl[x];
        for (let ni = 0; ni < nbs.length; ni++) {
          const y = nbs[ni];
          if (g[y].o === who || y === extraIdx) { touchesWho = true; continue; }
          if (!g[y].wall && !visited[y]) { visited[y] = 1; q.push(y); }
        }
      }
      if (!touchesWho || hasEnemy) continue;
      const edgeCount = (top ? 1 : 0) + (bottom ? 1 : 0) + (left ? 1 : 0) + (right ? 1 : 0);
      if (edgeCount <= 1 || (edgeCount === 2 && !((top && bottom) || (left && right)))) {
        for (let k = 0; k < comp.length; k++) result.push(comp[k]);
      }
    }
    return result;
  }

  /* Строит кэш компонент для одного шага принятия решения (один обход поля вместо N) */
  function buildEnclosedCache(g, N, who) {
    const nbTbl = getNeighborsTable(N);
    const all = findEnclosedCells(g, N, who, -1);
    const allSet = new Set(all);
    const compByCell = new Map();
    if (!all.length) return { all, allSet, compByCell };
    const seen = new Set();
    for (let k = 0; k < all.length; k++) {
      const start = all[k];
      if (seen.has(start)) continue;
      const comp = [], q = [start];
      seen.add(start);
      let head = 0;
      while (head < q.length) {
        const x = q[head++];
        comp.push(x);
        compByCell.set(x, comp);
        const nbs = nbTbl[x];
        for (let ni = 0; ni < nbs.length; ni++) {
          const y = nbs[ni];
          if (allSet.has(y) && !seen.has(y)) { seen.add(y); q.push(y); }
        }
      }
    }
    return { all, allSet, compByCell };
  }

  function getEnclosedComponentAt(g, N, idx, who, encCache = null) {
    const t = g[idx];
    if (!t || t.wall || t.o === who) return [];
    const cache = encCache || buildEnclosedCache(g, N, who);
    return cache.compByCell.get(idx) || [];
  }

  function isCellInEnclosed(g, N, idx, who, encCache = null) {
    const t = g[idx];
    if (!t || t.wall || t.o === who || t.fog) return false;
    if (encCache) return encCache.allSet.has(idx);
    return findEnclosedCells(g, N, who, -1).includes(idx);
  }

  function simulateEnclosure(g, N, idx, who) {
    const flipped = findEnclosedCells(g, N, who, idx);
    if (!flipped.length) return 0;
    let bonus = 0;
    for (let k = 0; k < flipped.length; k++) {
      const t = g[flipped[k]];
      if (t.base) bonus += 16;
      if (t.relic) bonus += 14;
      if (t.tree) bonus += 6;
      if (t.o !== 0) bonus += 2;
    }
    return flipped.length * 5 + bonus;
  }

  /* Оценка критичных «мостов» (оптимизированный BFS с head-индексом и таблицей соседей) */
  function countDisconnectedIfRemoved(g, N, skipIdx, owner) {
    const nbTbl = getNeighborsTable(N);
    let total = 0;
    const seen = new Uint8Array(g.length);
    const q = [];
    for (let i = 0; i < g.length; i++) {
      if (i === skipIdx) continue;
      const t = g[i];
      if (t.o === owner) {
        total++;
        if (t.base || t.tree) { seen[i] = 1; q.push(i); }
      }
    }
    let head = 0;
    while (head < q.length) {
      const x = q[head++];
      const nbs = nbTbl[x];
      for (let ni = 0; ni < nbs.length; ni++) {
        const y = nbs[ni];
        if (y !== skipIdx && g[y].o === owner && !seen[y]) { seen[y] = 1; q.push(y); }
      }
    }
    return total - q.length;
  }

  /* Узкие проходы к базе или ♣ (BFS с head-индексом) */
  function chokepointValue(g, N, idx, who) {
    const nbTbl = getNeighborsTable(N);
    const r = idx / N | 0, c = idx % N;
    const blocked = (rr, cc) => rr < 0 || rr >= N || cc < 0 || cc >= N || !!g[rr * N + cc].wall;
    const verticalPinch = blocked(r - 1, c) && blocked(r + 1, c);
    const horizontalPinch = blocked(r, c - 1) && blocked(r, c + 1);
    if (!verticalPinch && !horizontalPinch) return 0;
    const seen = new Uint8Array(g.length);
    seen[idx] = 1;
    const q = [{ i: idx, d: 0 }];
    let hasBase = false, hasTree = false, head = 0;
    while (head < q.length) {
      const { i, d } = q[head++];
      if (d >= 4) continue;
      const nbs = nbTbl[i];
      for (let ni = 0; ni < nbs.length; ni++) {
        const y = nbs[ni];
        if (seen[y] || g[y].wall) continue;
        seen[y] = 1;
        if (g[y].o === who && g[y].base) hasBase = true;
        if (g[y].o === who && g[y].tree) hasTree = true;
        if (g[y].o === who) q.push({ i: y, d: d + 1 });
      }
    }
    if (hasBase) return 3.8;
    if (hasTree) return 2.8;
    return 0;
  }

  /* Обзор на 2–3 клетки вперёд (BFS с head-индексом) */
  function lookaheadBonus(g, N, rel, startIdx, who, Q, vis) {
    const nbTbl = getNeighborsTable(N);
    const seen = new Uint8Array(g.length);
    seen[startIdx] = 1;
    const queue = [{ idx: startIdx, dist: 0 }];
    let score = 0, head = 0;
    const decay = [0, 1.0, 0.52, 0.26];
    while (head < queue.length) {
      const { idx, dist } = queue[head++];
      if (dist >= 3) continue;
      const nbs = nbTbl[idx];
      for (let ni = 0; ni < nbs.length; ni++) {
        const y = nbs[ni];
        if (seen[y] || g[y].wall || (vis && !vis.has(y))) continue;
        seen[y] = 1;
        const t = g[y];
        const nd = dist + 1;
        if (t.o !== who) {
          const w = decay[nd];
          if (t.base) score += (Q.base * 0.16 + 1.4) * w;
          else if (t.tree) score += (Q.tree * 0.25 + 0.9) * w;
          else if (t.o === 0) score += 0.25 * w;
          if (t.o !== 0) {
            const anger = Math.max(0, -rel[who][t.o]);
            if (anger > 0) score += Math.min(4.5, anger * 0.28) * w;
          }
          queue.push({ idx: y, dist: nd });
        }
      }
    }
    return Math.min(7.5, score);
  }

  /* Превращает ожидающие клетки (рядом с окружённой базой V уровня) в базы I
     в начале хода их владельца who. Накопленная защита сохраняется. */
  function promotePendingBases(g, N, who, isBaseSurroundedFn) {
    const nbTbl = getNeighborsTable(N);
    const toPromote = [];
    for (let i = 0; i < g.length; i++) {
      const t = g[i];
      if (t.o !== who || t.wall || t.base || t.tree) continue;
      const nbs = nbTbl[i];
      const hasMaxNeighbor = nbs.some(j => {
        const nt = g[j];
        return nt.o === who && nt.base && nt.lvl === MAXL && isBaseSurroundedFn(j, who);
      });
      if (hasMaxNeighbor) toPromote.push(i);
    }
    for (let k = 0; k < toPromote.length; k++) {
      const t = g[toPromote[k]];
      t.base = true;
      t.lvl = 1; // Защита t.def сохраняется!
    }
    return toPromote;
  }

  /* Единое правило обновления плана ИИ (одинаковое для клиента и сервера) */
  function shouldRefreshPlan(plan, lastMove, g, who, steps, visChanged = false) {
    if (!plan) return true;
    // Если цели нет, не гоняем Дейкстру на каждом шаге — ждём изменения видимости или 4 шагов
    if (plan.target === -1) return !!visChanged || (steps > 0 && steps % 4 === 0);
    if (visChanged || lastMove === plan.target || g[plan.target].o === who) return true;
    return steps > 0 && steps % 4 === 0;
  }

  /* ФАЗА 1 (Двухфазное планирование хода — Дейкстра на двоичной куче) */
  function makeAiPlan(g, N, rel, stratKey, hasRelicFn, who, apTotal, vis) {
    const nbTbl = getNeighborsTable(N);
    const Q = S[stratKey] || S.uni;
    const hasRam = hasRelicFn(who, 'ram');
    const hasKnife = hasRelicFn(who, 'knife');
    const len = g.length;
    const dist = new Int32Array(len).fill(1e9);
    const hops = new Uint8Array(len);
    const prev = new Int32Array(len).fill(-1);
    const heap = new MinHeap();

    const stepApCost = y => {
      const yt = g[y];
      if (yt.o === who) return 0;
      if (yt.o === 0) return 1;
      const defCost = yt.def > 0 ? (hasRam ? 1 : yt.def) : 0;
      const stripCost = (yt.base || yt.tree) && hasRelicFn(yt.o, 'wall') ? 5 : (hasKnife ? 0 : 1);
      return defCost + stripCost + 1;
    };

    for (let i = 0; i < len; i++) {
      if (g[i].o === who) {
        dist[i] = 0;
        heap.push({ i, c: 0 });
      }
    }
    while (heap.size) {
      const { i: x, c: curC } = heap.pop();
      if (curC > dist[x]) continue;
      const h = hops[x];
      if (h >= 6) continue;
      const nbs = nbTbl[x];
      for (let ni = 0; ni < nbs.length; ni++) {
        const y = nbs[ni];
        if (g[y].wall || (vis && !vis.has(y))) continue;
        const nc = curC + stepApCost(y);
        if (nc < dist[y]) {
          dist[y] = nc;
          hops[y] = h + 1;
          prev[y] = x;
          heap.push({ i: y, c: nc });
        }
      }
    }

    let target = -1, bestScore = -1e9;
    for (let idx = 0; idx < len; idx++) {
      const estCost = dist[idx];
      if (estCost === 0 || estCost >= 1e9) continue;
      const t = g[idx];
      if (!t.base && !t.tree && !t.relic) continue;
      let val = t.base ? Q.base + 8 : t.relic ? 14 : Q.tree + 4;
      if (t.o !== 0) {
        const anger = Math.max(0, -rel[who][t.o]);
        val += Math.min(16, anger * 0.7);
        if (rel[who][t.o] > 0) val -= rel[who][t.o] * 0.12;
      }
      if (estCost <= apTotal) val += 7;
      const sc = val - estCost * (0.9 + Q.cp * 0.25);
      if (sc > bestScore) { bestScore = sc; target = idx; }
    }

    const pathSet = new Set();
    if (target !== -1) {
      let cur = target;
      while (cur !== -1 && dist[cur] > 0) {
        pathSet.add(cur);
        cur = prev[cur];
      }
    }
    return { target, pathSet };
  }

  /* ФАЗА 2 (Единый выбор одного клика ИИ для клиента и сервера):
     - Кэширует замкнутые области (один обход поля на шаг);
     - Сначала оценивает дешёвые признаки и считает lookaheadBonus / simulateEnclosure /
       countDisconnectedIfRemoved только для перспективных кандидатов. */
  function chooseBotMove(state, who, left, plan = null, vis = null) {
    const { g, N, rel, stratKey, hasRelic, canAct, cost, findMaxBaseNeighbor } = state;
    const nbTbl = getNeighborsTable(N);
    const Q = S[stratKey] || S.uni;
    const encCache = buildEnclosedCache(g, N, who);

    // Если есть готовый бесплатный замкнутый контур — сразу выбираем лучший (0 Р)
    if (encCache.all.length) {
      let bestEnc = null, bestEncScore = -1e9;
      for (const comp of new Set(encCache.compByCell.values())) {
        const entry = comp[0];
        if (vis && !vis.has(entry)) continue;
        let eb = 0;
        for (let k = 0; k < comp.length; k++) {
          const ct = g[comp[k]];
          if (ct.base) eb += 18;
          if (ct.relic) eb += 16;
          if (ct.tree) eb += 8;
        }
        const sc = 12 + comp.length * 6.5 + eb + Math.random() * 0.35;
        if (sc > bestEncScore) { bestEncScore = sc; bestEnc = entry; }
      }
      if (bestEnc !== null) return { cell: bestEnc, cost: 0 };
    }

    let best = null, bestCost = 0, bs = -1e9;
    let anyBaseThreatened = false;
    for (let i = 0; i < g.length; i++) {
      if (g[i].o === who && g[i].base && nbTbl[i].some(k => g[k].o !== 0 && g[k].o !== who && (!vis || vis.has(k)))) {
        anyBaseThreatened = true;
        break;
      }
    }

    const attackCandidates = [];
    const ownCandidates = [];
    for (let j = 0; j < g.length; j++) {
      if (vis && !vis.has(j)) continue;
      if (!canAct(j, who, encCache)) continue;
      const mvCost = cost(j, who, encCache);
      if (mvCost > left) continue;
      const t = g[j], nbs = nbTbl[j];
      if (t.o === who) {
        let s;
        const adjSyn = nbs.filter(k => g[k].base || g[k].tree).length;
        if (t.base) {
          if (t.lvl < MAXL) {
            // На больших картах (и после снижения базового дохода до ур. базы) выше приоритет апгрейда до V
            const mapBaseBoost = N >= 16 ? 3.2 : N >= 12 ? 1.8 : 0.8;
            s = Q.up + mapBaseBoost - t.lvl * 0.32 + adjSyn * 1.15 - (anyBaseThreatened ? 2.4 : 0) + Math.random() * 0.35;
            if (s < 0.6) continue;
          } else {
            const adjEB = nbs.filter(k => g[k].o !== 0 && g[k].o !== who).length;
            if (t.def >= Q.maxDef + 2 || (adjEB === 0 && t.def >= Q.calmDefCap + 2)) continue;
            s = 1.6 + adjEB * Q.fw + adjSyn * 0.7 - t.def * 0.55 + Math.random() * 0.35;
            if (s < Q.fth) continue;
          }
        } else if (t.tree && hasRelic(who, 'flask')) {
          // Колба всегда приоритетнее укрепления ожидающей клетки
          s = 9.5 + adjSyn * 2.8 + Math.random() * 0.35;
        } else if (!t.tree && findMaxBaseNeighbor(j, who) !== -1) {
          // Обычная клетка в ожидании превращения в базу I (значок ◷): можно укрепить до следующего хода
          const adjE = nbs.filter(k => g[k].o !== 0 && g[k].o !== who).length;
          if (t.def >= Q.maxDef || (adjE === 0 && t.def >= 1)) continue;
          s = (adjE > 0 ? 3.0 + adjE * Q.fw : 0.9) + adjSyn * 0.6 - t.def * Q.fd + Math.random() * 0.35;
          if (s < Q.fth) continue;
        } else {
          const cap = t.tree ? 10 : Q.maxDef;
          if (t.def >= cap) continue;
          if (t.tree && t.def >= 4) {
            s = 3.2 + (t.def - 3) * 1.4 + adjSyn * 1.2 + Math.random() * 0.35;
            if (s > bs) { bs = s; best = j; bestCost = mvCost; }
            continue;
          }
          const adjE = nbs.filter(k => g[k].o !== 0 && g[k].o !== who).length;
          const nearBase = nbs.some(k => g[k].base && g[k].o === who);
          if (adjE === 0 && !(Q.calmDefCap > 0 && t.def < Q.calmDefCap)) continue;
          const adjOpenBase = nearBase && nbs.some(k => g[k].o === who && g[k].base && nbTbl[k].some(n => g[n].o === 0 && !g[n].wall));
          const defPenalty = t.def * Q.fd + (t.def >= 3 ? (t.def - 2) * 1.45 : 0);
          const urgentDef = (adjE > 0 && (t.tree || nearBase)) ? (t.def < 2 ? 3.8 : t.def < 3 ? 2.0 : 0.6) : 0;
          s = adjE * Q.fw - defPenalty + (t.tree ? Q.ft : 0) + (nearBase ? Q.fb : 0)
            + urgentDef - (adjE === 0 && adjOpenBase ? 5 : 0) + Math.random() * 0.35;
          if (s < Q.fth - 4.0) continue;
          // Дорогие оценки мостов и узких проходов откладываем на этап top-12
          ownCandidates.push({ j, s, mvCost, adjE, nearBase, isTree: !!t.tree });
          continue;
        }
        if (s > bs) { bs = s; best = j; bestCost = mvCost; }
      } else {
        const isEnemy = t.o !== 0;
        const anger = isEnemy ? Math.max(0, -rel[who][t.o]) : 0;
        const canBreakNow = isEnemy && left >= 2 + t.def;
        const nearOwnBase = nbs.some(k => g[k].o === who && g[k].base);
        const freeN = nbs.filter(k => g[k].o === 0 && !g[k].wall).length;
        const mineN = nbs.filter(k => g[k].o === who).length;
        const fogAdj = vis ? nbs.some(k => !vis.has(k) && !g[k].wall) : false;
        let s = (isEnemy ? 2.2 + Q.atk : 2.1 + freeN * 0.45 + (fogAdj ? 1.1 : 0))
          - (isEnemy ? 1 + (canBreakNow && (t.tree || t.base) ? t.def * 0.25 : t.def) : 1) * Math.max(0.22, Q.cp - anger * 0.08)
          + Math.random() * 0.4;
        if (t.tree && nearOwnBase) s += 4.2;
        if (t.base) s += nbs.filter(k => g[k].base || g[k].tree).length * 2.2;
        if (anger > 0) s += Math.min(24, anger * 0.9);
        else if (isEnemy && rel[who][t.o] > 0) s -= rel[who][t.o] * 0.14;
        if (!isEnemy && nearOwnBase) s += Q.closeRing;
        if (isEnemy && nearOwnBase) {
          const threatBases = nbs.filter(k => g[k].o === who && g[k].base);
          const maxThreat = Math.max(...threatBases.map(k => 16 + g[k].lvl * 3 + nbTbl[k].filter(x => g[x].base || g[x].tree).length * 2));
          const stratW = Q.atk > 1 ? 0.95 : Q.atk < 0 ? 1.3 : 1.1;
          s += Q.defBaseUrg + maxThreat * stratW * (canBreakNow ? 1.0 : 0.45);
        }
        if (plan) s += j === plan.target ? 4.8 : (plan.pathSet.has(j) ? 3.2 : 0);
        if (t.base) s += Q.base + (!isEnemy ? 12 : canBreakNow ? 10 : 0);
        if (t.relic) s += 12 + (!isEnemy ? 5 : 2);
        if (t.tree) s += Q.tree + (canBreakNow ? 5.5 : 0);
        if (t.wall) s += 4.2;
        if (isEnemy && !canBreakNow) s -= 6;
        attackCandidates.push({ j, s, mvCost, isEnemy, canBreakNow, mineN, freeN });
      }
    }


    // Дорогие проверки «мостов» и узких проходов считаем только для top-12 своих клеток
    ownCandidates.sort((a, b) => b.s - a.s);
    const ownLim = Math.min(ownCandidates.length, 12);
    for (let k = 0; k < ownLim; k++) {
      const oc = ownCandidates[k];
      let s = oc.s;
      const ownBridgeRisk = oc.adjE > 0 ? countDisconnectedIfRemoved(g, N, oc.j, who) : 0;
      const chokeVal = (!oc.isTree && !oc.nearBase) ? chokepointValue(g, N, oc.j, who) : 0;
      if (oc.adjE === 0 && !(oc.isTree || oc.nearBase || ownBridgeRisk > 0 || chokeVal > 0)) continue;
      if (chokeVal > 0) s += chokeVal * (oc.adjE > 0 ? 1.35 : 0.9) * (0.5 + Q.fw * 0.4);
      if (ownBridgeRisk > 0) s += Math.min(6, ownBridgeRisk * 1.1) * (0.4 + Q.fw * 0.6);
      if (s >= Q.fth && s > bs) { bs = s; best = oc.j; bestCost = oc.mvCost; }
    }
    // Дорогие эвристики считаем только для перспективных кандидатов (топ-12)
    attackCandidates.sort((a, b) => b.s - a.s);
    const limit = Math.min(attackCandidates.length, 12);
    for (let k = 0; k < limit; k++) {
      const cand = attackCandidates[k];
      let s = cand.s;
      const t = g[cand.j];
      // Отсев: если даже максимальные бонусы не перекроют лучший счёт — пропускаем
      if (!cand.isEnemy && !t.wall && cand.mineN >= 1 && cand.freeN <= 3) {
        s += simulateEnclosure(g, N, cand.j, who);
      }
      if (s + 7.5 + (cand.isEnemy && cand.canBreakNow ? 12 : 0) > bs) {
        s += lookaheadBonus(g, N, rel, cand.j, who, Q, vis);
        if (cand.isEnemy && cand.canBreakNow) {
          const cutEnemy = countDisconnectedIfRemoved(g, N, cand.j, t.o);
          if (cutEnemy > 0) s += Math.min(12, cutEnemy * 2.2);
        }
      }
      if (s > bs) { bs = s; best = cand.j; bestCost = cand.mvCost; }
    }
    return best === null ? null : { cell: best, cost: bestCost };
  }

  return {
    ROM, MAXL, MAX_ROUNDS, AI_MAX_STEPS, COLN, RELIC_KEYS, RELICS, S,
    shuffle, getNeighborsTable, neighbors,
    firstTurnBonus, colLabel, aiBatchSizeFor, wallCountFor, encEdgeClasses,
    findEnclosedCells, buildEnclosedCache, getEnclosedComponentAt, isCellInEnclosed, simulateEnclosure,
    countDisconnectedIfRemoved, chokepointValue, lookaheadBonus,
    promotePendingBases, shouldRefreshPlan, makeAiPlan, chooseBotMove
  };
});
