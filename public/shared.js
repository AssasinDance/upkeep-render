/* ============================================================================
   ОБЩИЙ МОДУЛЬ ПРАВИЛ И ИИ «upkeep» (public/shared.js)
   ----------------------------------------------------------------------------
   Единый источник правды для клиента (public/index.html) и сервера (server.js):
     - константы (ROM, MAXL, COLN, RELIC_KEYS, RELICS, стратегии ботов S);
     - генерация числа стен (wallCountFor) и компенсация 1-го хода (firstTurnBonus);
     - замкнутые контуры (findEnclosedCells, getEnclosedComponentAt,
       isCellInEnclosed, simulateEnclosure, encEdgeClasses);
     - двухфазное планирование хода ИИ по Дейкстре (makeAiPlan).

   Работает без сборщика и в браузере (<script src="shared.js">), и в Node.js.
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
  const COLN = ['', 'Синий', 'Красный', 'Зелёный', 'Жёлтый', 'Фиолетовый', 'Бирюзовый', 'Коричневый', 'Розовый'];
  const RELIC_KEYS = ['knife', 'ram', 'wall', 'flask', 'pick'];
  const RELICS = {
    knife: { sym: '†', name: 'Нож',   desc: 'снятие цвета без защиты бесплатно (0 Р)' },
    ram:   { sym: '⛨', name: 'Таран', desc: 'уничтожает всю защиту врага за 1 Р' },
    wall:  { sym: '⊞', name: 'Стена', desc: 'снятие цвета с ваших баз и ♣ стоит 5 Р' },
    flask: { sym: '⚗', name: 'Колба', desc: 'укрепление дерева ♣ превращает его в базу I' },
    pick:  { sym: '⛏', name: 'Кирка', desc: 'бесплатно ломает стену (0 Р)' }
  };

  /* Единые веса стратегий ИИ для одиночной и сетевой игры */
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

  /* Компенсация преимущества первого хода: +1/+2/+3 ресурса игрокам 2/3/4 на 1-м раунде */
  function firstTurnBonus(turn, who) {
    return turn === 1 && who >= 2 ? Math.min(3, who - 1) : 0;
  }

  /* Количество стен: меньше на малых и средних сетках для простора манёвра и контуров */
  function wallCountFor(N) {
    if (N <= 6) return Math.round(N * N * 0.16);
    if (N <= 8) return Math.round(N * N * 0.18);
    if (N <= 10) return Math.round(N * N * 0.21);
    return Math.round(N * N * 0.26);
  }

  function neighbors(i, N) {
    const r = i / N | 0, c = i % N, out = [];
    if (r > 0) out.push(i - N);
    if (r < N - 1) out.push(i + N);
    if (c > 0) out.push(i - 1);
    if (c < N - 1) out.push(i + 1);
    return out;
  }

  /* Классы внешних сторон замкнутого контура (enc-t/b/l/r),
     чтобы бирюзовая рамка шла только по периметру всей области целиком. */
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

  /* Ищет клетки, замкнутые контуром who с учётом стен и краёв сетки:
     - стены и клетки who образуют границы контура;
     - ЛЮБОЙ контур (0, 1 или 2 соседних края) захватывается, ТОЛЬКО если внутри НЕТ врагов;
     - компоненты у 2 противоположных или 3–4 краёв считаются открытыми. */
  function findEnclosedCells(g, N, who, extraIdx = -1) {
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
        for (const y of neighbors(x, N)) {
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

  function getEnclosedComponentAt(g, N, idx, who) {
    const t = g[idx];
    if (!t || t.wall || t.o === who) return [];
    const all = findEnclosedCells(g, N, who, -1);
    if (!all.includes(idx)) return [];
    const set = new Set(all);
    const comp = [], seen = new Set([idx]), q = [idx];
    while (q.length) {
      const x = q.pop();
      comp.push(x);
      for (const y of neighbors(x, N)) {
        if (set.has(y) && !seen.has(y)) { seen.add(y); q.push(y); }
      }
    }
    return comp;
  }

  function isCellInEnclosed(g, N, idx, who) {
    const t = g[idx];
    if (!t || t.wall || t.o === who || t.fog) return false;
    return findEnclosedCells(g, N, who, -1).includes(idx);
  }

  function simulateEnclosure(g, N, idx, who) {
    const flipped = findEnclosedCells(g, N, who, idx);
    if (!flipped.length) return 0;
    let bonus = 0;
    for (const i of flipped) {
      const t = g[i];
      if (t.base) bonus += 16;
      if (t.relic) bonus += 14;
      if (t.tree) bonus += 6;
      if (t.o !== 0) bonus += 2;
    }
    return flipped.length * 5 + bonus;
  }

  /* ФАЗА 1 (Двухфазное планирование хода ИИ — взвешенный алгоритм Дейкстры по цене в Р):
     Строит самый дешёвый путь до лучшей видимой цели (база, ♣, реликвия) с обходом защиты. */
  function makeAiPlan(g, N, rel, stratKey, hasRelicFn, who, apTotal, vis) {
    const Q = S[stratKey] || S.uni;
    const hasRam = hasRelicFn(who, 'ram');
    const hasKnife = hasRelicFn(who, 'knife');
    const dist = new Map();
    const hops = new Map();
    const prev = new Map();
    const pq = [];

    const stepApCost = y => {
      const yt = g[y];
      if (yt.o === who) return 0;
      if (yt.o === 0) return 1;
      const defCost = yt.def > 0 ? (hasRam ? 1 : yt.def) : 0;
      const stripCost = (yt.base || yt.tree) && hasRelicFn(yt.o, 'wall') ? 5 : (hasKnife ? 0 : 1);
      return defCost + stripCost + 1;
    };

    for (let i = 0; i < g.length; i++) {
      if (g[i].o === who) {
        dist.set(i, 0);
        hops.set(i, 0);
        pq.push({ i, c: 0 });
      }
    }
    while (pq.length) {
      let mi = 0;
      for (let k = 1; k < pq.length; k++) if (pq[k].c < pq[mi].c) mi = k;
      const { i: x, c: curC } = pq.splice(mi, 1)[0];
      if (curC > dist.get(x)) continue;
      const h = hops.get(x);
      if (h >= 6) continue;
      for (const y of neighbors(x, N)) {
        if (g[y].wall || (vis && !vis.has(y))) continue;
        const nc = curC + stepApCost(y);
        if (!dist.has(y) || nc < dist.get(y)) {
          dist.set(y, nc);
          hops.set(y, h + 1);
          prev.set(y, x);
          pq.push({ i: y, c: nc });
        }
      }
    }

    let target = -1, bestScore = -1e9;
    for (const [idx, estCost] of dist.entries()) {
      if (estCost === 0) continue;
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
      while (cur !== undefined && dist.get(cur) > 0) {
        pathSet.add(cur);
        cur = prev.get(cur);
      }
    }
    return { target, pathSet };
  }

  return {
    ROM, MAXL, COLN, RELIC_KEYS, RELICS, S,
    firstTurnBonus, wallCountFor, encEdgeClasses,
    findEnclosedCells, getEnclosedComponentAt, isCellInEnclosed, simulateEnclosure,
    makeAiPlan
  };
});
