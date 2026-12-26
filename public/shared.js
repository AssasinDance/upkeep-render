/* ============================================================================
   ОБЩИЙ МОДУЛЬ ПРАВИЛ И ИИ «upkeep» (public/shared.js)
   ----------------------------------------------------------------------------
   Единый источник правды для клиента (public/index.html) и сервера (server.js):
     - константы (ROM, MAXL, COLN, RELIC_KEYS, RELICS, стратегии ботов S);
     - генерация числа стен (wallCountFor) и компенсация 1-го хода (firstTurnBonus);
     - замкнутые контуры (findEnclosedCells, getEnclosedComponentAt,
       isCellInEnclosed, simulateEnclosure, encEdgeClasses);
     - полный двухфазный ИИ: планировщик Дейкстры (makeAiPlan) И выбор клика
       (chooseBotMove), чтобы одиночные и сетевые боты играли абсолютно одинаково.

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

  /* Единые веса стратегий ИИ для одиночной и сетевой игры.
     Осторожный (safe) сбалансирован: укрепляет ключевые точки и бережёт базы,
     но больше не «запирается» в углу без экспансии и контратак. */
  const S = {
    aggro: {
      cp: 0.5, up: 0.8, split: 4.0, splitMin: 1.2, atk: 2.2, base: 22, tree: 5,
      fw: 0.8, fd: 1.1, ft: 2.2, fb: 2.0, fth: 0.8, calmDefCap: 1, maxDef: 4,
      defBaseUrg: 5.5, defTreeUrg: 2.0, closeRing: 6.0,
      d: 'агрессор (рвётся к базам и ♣)'
    },
    safe: {
      cp: 0.92, up: 3.6, split: 7.2, splitMin: 1.4, atk: 0.35, base: 15.0, tree: 5.0,
      fw: 1.45, fd: 0.85, ft: 3.6, fb: 3.5, fth: 0.4, calmDefCap: 2, maxDef: 5,
      defBaseUrg: 10.0, defTreeUrg: 4.2, closeRing: 10.5,
      d: 'осторожный (укрепляет ♣, окружение баз и бережёт ресурсы)'
    },
    uni: {
      cp: 0.8, up: 5.2, split: 9.2, splitMin: 1.5, atk: 0, base: 13, tree: 2,
      fw: 1.4, fd: 0.75, ft: 4.0, fb: 3.4, fth: 0.15, calmDefCap: 2, maxDef: 5,
      defBaseUrg: 7.8, defTreeUrg: 3.0, closeRing: 8.8,
      d: 'универсал (упор на экономику и развитие баз)'
    }
  };

  /* Компенсация преимущества первого хода:
     - в дуэли (playerCount === 2): второму игроку +2 ресурса (по замерам 52/48 вместо 58/42);
     - в партиях на 3+ игроков: +1/+2/+3 ресурса игрокам 2/3/4 на 1-м раунде. */
  function firstTurnBonus(turn, who, playerCount = 4) {
    if (turn !== 1 || who < 2) return 0;
    if (playerCount === 2) return 2;
    return Math.min(3, who - 1);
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

  /* Считает, сколько других клеток владельца owner потеряют связь с базой или ♣,
     если skipIdx перестанет ему принадлежать (оценка критичных «мостов»). */
  function countDisconnectedIfRemoved(g, N, skipIdx, owner) {
    let total = 0;
    const seen = new Set();
    const q = [];
    for (let i = 0; i < g.length; i++) {
      if (i === skipIdx) continue;
      const t = g[i];
      if (t.o === owner) {
        total++;
        if (t.base || t.tree) { seen.add(i); q.push(i); }
      }
    }
    while (q.length) {
      const x = q.pop();
      for (const y of neighbors(x, N)) {
        if (y !== skipIdx && g[y].o === owner && !seen.has(y)) { seen.add(y); q.push(y); }
      }
    }
    return total - seen.size;
  }

  /* Определяет важность узкого прохода (коридора между стенами или краем поля),
     ведущего к своей базе или ♣ в пределах 4 шагов (0 — не проход). */
  function chokepointValue(g, N, idx, who) {
    const r = idx / N | 0, c = idx % N;
    const blocked = (rr, cc) => rr < 0 || rr >= N || cc < 0 || cc >= N || !!g[rr * N + cc].wall;
    const verticalPinch = blocked(r - 1, c) && blocked(r + 1, c);
    const horizontalPinch = blocked(r, c - 1) && blocked(r, c + 1);
    if (!verticalPinch && !horizontalPinch) return 0;
    const seen = new Set([idx]);
    const q = [{ i: idx, d: 0 }];
    let hasBase = false, hasTree = false;
    while (q.length) {
      const { i, d } = q.shift();
      if (d >= 4) continue;
      for (const y of neighbors(i, N)) {
        if (seen.has(y) || g[y].wall) continue;
        seen.add(y);
        if (g[y].o === who && g[y].base) hasBase = true;
        if (g[y].o === who && g[y].tree) hasTree = true;
        if (g[y].o === who) q.push({ i: y, d: d + 1 });
      }
    }
    if (hasBase) return 3.8;
    if (hasTree) return 2.8;
    return 0;
  }

  /* Обзор на 2–3 клетки вперёд (BFS) от startIdx: помогает ботам видеть цели
     (базы, ♣ и враждебных соперников) за пределами непосредственных соседей. */
  function lookaheadBonus(g, N, rel, startIdx, who, Q, vis) {
    const seen = new Set([startIdx]);
    const queue = [{ idx: startIdx, dist: 0 }];
    let score = 0;
    const decay = [0, 1.0, 0.52, 0.26];
    while (queue.length) {
      const { idx, dist } = queue.shift();
      if (dist >= 3) continue;
      for (const y of neighbors(idx, N)) {
        if (seen.has(y) || g[y].wall || (vis && !vis.has(y))) continue;
        seen.add(y);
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

  /* ФАЗА 2 (Единый выбор одного клика ИИ для клиента и сервера):
     Принимает адаптер state: { g, N, rel, stratKey, hasRelic, canAct, cost, findMaxBaseNeighbor }.
     Благодаря одному коду одиночные и сетевые боты принимают абсолютно одинаковые решения. */
  function chooseBotMove(state, who, left, plan = null, vis = null) {
    const { g, N, rel, stratKey, hasRelic, canAct, cost, findMaxBaseNeighbor } = state;
    const Q = S[stratKey] || S.uni;
    let best = null, bs = -1e9;
    let anyBaseThreatened = false;
    for (let i = 0; i < g.length; i++) {
      if (g[i].o === who && g[i].base && neighbors(i, N).some(k => g[k].o !== 0 && g[k].o !== who && (!vis || vis.has(k)))) {
        anyBaseThreatened = true;
        break;
      }
    }
    for (let j = 0; j < g.length; j++) {
      if (vis && !vis.has(j)) continue;
      if (!canAct(j, who) || cost(j, who) > left) continue;
      const t = g[j], nbs = neighbors(j, N);
      let s;
      if (t.o === who) {
        const adjSyn = nbs.filter(k => g[k].base || g[k].tree).length;
        if (t.base) {
          if (t.lvl < MAXL) {
            s = Q.up - t.lvl * 0.4 + adjSyn * 0.85 - (anyBaseThreatened ? 3.0 : 0) + Math.random() * 0.35;
            if (s < 0.6) continue;
          } else {
            const adjEB = nbs.filter(k => g[k].o !== 0 && g[k].o !== who).length;
            if (t.def >= Q.maxDef + 2 || (adjEB === 0 && t.def >= Q.calmDefCap + 2)) continue;
            s = 1.6 + adjEB * Q.fw + adjSyn * 0.7 - t.def * 0.55 + Math.random() * 0.35;
            if (s < Q.fth) continue;
          }
        } else if (findMaxBaseNeighbor(j, who) !== -1) {
          // Постройка новой базы I ур. рядом с базой V ур. (V и защита целевой клетки сохраняются!)
          s = Q.split + adjSyn * 3.8 + Math.min(2, t.def * 0.35) - (anyBaseThreatened ? 4.5 : 0) + Math.random() * 0.35;
          if (s < Q.splitMin) continue;
        } else if (t.tree && hasRelic(who, 'flask')) {
          s = 9.5 + adjSyn * 2.8 + Math.random() * 0.35;
        } else {
          // Лесопилку разрешено доводить до 10 защиты ради превращения в базу I
          const cap = t.tree ? 10 : Q.maxDef;
          if (t.def >= cap) continue;
          if (t.tree && t.def >= 4) {
            s = 3.2 + (t.def - 3) * 1.4 + adjSyn * 1.2 + Math.random() * 0.35;
            if (s > bs) { bs = s; best = j; }
            continue;
          }
          const adjE = nbs.filter(k => g[k].o !== 0 && g[k].o !== who).length;
          const nearBase = nbs.some(k => g[k].base && g[k].o === who);
          const ownBridgeRisk = adjE > 0 ? countDisconnectedIfRemoved(g, N, j, who) : 0;
          const chokeVal = (!t.tree && !nearBase) ? chokepointValue(g, N, j, who) : 0;
          const isKey = t.tree || nearBase || ownBridgeRisk > 0 || chokeVal > 0;
          if (adjE === 0 && !(isKey && Q.calmDefCap > 0 && t.def < Q.calmDefCap)) continue;
          const adjOpenBase = nearBase && nbs.some(k => g[k].o === who && g[k].base && neighbors(k, N).some(n => g[n].o === 0 && !g[n].wall));
          const defPenalty = t.def * Q.fd + (t.def >= 3 ? (t.def - 2) * 1.45 : 0);
          const urgentDef = (adjE > 0 && (t.tree || nearBase)) ? (t.def < 2 ? 3.8 : t.def < 3 ? 2.0 : 0.6) : 0;
          const chokeBonus = chokeVal > 0 ? chokeVal * (adjE > 0 ? 1.35 : 0.9) * (0.5 + Q.fw * 0.4) : 0;
          const bridgeBonus = ownBridgeRisk > 0 ? Math.min(6, ownBridgeRisk * 1.1) * (0.4 + Q.fw * 0.6) : 0;
          s = adjE * Q.fw - defPenalty + (t.tree ? Q.ft : 0) + (nearBase ? Q.fb : 0)
            + urgentDef + chokeBonus + bridgeBonus - (adjE === 0 && adjOpenBase ? 5 : 0) + Math.random() * 0.35;
          if (s < Q.fth) continue;
        }
      } else {
        // Готовый замкнутый контур всегда забирается бесплатно (0 Р)
        const readyComp = !t.wall ? getEnclosedComponentAt(g, N, j, who) : [];
        if (readyComp.length) {
          let eb = 0;
          for (const ci of readyComp) {
            const ct = g[ci];
            if (ct.base) eb += 18; if (ct.relic) eb += 16; if (ct.tree) eb += 8; if (ct.o !== 0) eb += 3;
          }
          s = 12 + readyComp.length * 6.5 + eb + Math.random() * 0.35;
          if (s > bs) { bs = s; best = j; }
          continue;
        }
        const isEnemy = t.o !== 0;
        const anger = isEnemy ? Math.max(0, -rel[who][t.o]) : 0;
        const canBreakNow = isEnemy && left >= 2 + t.def;
        const nearOwnBase = nbs.some(k => g[k].o === who && g[k].base);
        const freeN = nbs.filter(k => g[k].o === 0 && !g[k].wall).length;
        const mineN = nbs.filter(k => g[k].o === who).length;
        const fogAdj = vis ? nbs.some(k => !vis.has(k) && !g[k].wall) : false;
        s = (isEnemy ? 2.2 + Q.atk : 2.1 + freeN * 0.45 + (fogAdj ? 1.1 : 0))
          - (isEnemy ? 1 + (canBreakNow && (t.tree || t.base) ? t.def * 0.25 : t.def) : 1) * Math.max(0.22, Q.cp - anger * 0.08)
          + Math.random() * 0.4;
        if (!isEnemy && !t.wall && mineN >= 1) s += simulateEnclosure(g, N, j, who);
        if (t.tree && nearOwnBase) s += 4.2;
        if (t.base) s += nbs.filter(k => g[k].base || g[k].tree).length * 2.2;
        if (anger > 0) s += Math.min(24, anger * 0.9);
        else if (isEnemy && rel[who][t.o] > 0) s -= rel[who][t.o] * 0.14;
        if (!isEnemy && nearOwnBase) s += Q.closeRing;
        if (isEnemy && nearOwnBase) {
          const threatBases = nbs.filter(k => g[k].o === who && g[k].base);
          const maxThreat = Math.max(...threatBases.map(k => 16 + g[k].lvl * 3 + neighbors(k, N).filter(x => g[x].base || g[x].tree).length * 2));
          const stratW = Q.atk > 1 ? 0.95 : Q.atk < 0 ? 1.3 : 1.1;
          s += Q.defBaseUrg + maxThreat * stratW * (canBreakNow ? 1.0 : 0.45);
        }
        s += lookaheadBonus(g, N, rel, j, who, Q, vis);
        if (isEnemy && canBreakNow) {
          const cutEnemy = countDisconnectedIfRemoved(g, N, j, t.o);
          if (cutEnemy > 0) s += Math.min(12, cutEnemy * 2.2);
        }
        if (plan) s += j === plan.target ? 4.8 : (plan.pathSet.has(j) ? 3.2 : 0);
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

  return {
    ROM, MAXL, COLN, RELIC_KEYS, RELICS, S,
    firstTurnBonus, wallCountFor, encEdgeClasses,
    findEnclosedCells, getEnclosedComponentAt, isCellInEnclosed, simulateEnclosure,
    countDisconnectedIfRemoved, chokepointValue, lookaheadBonus,
    makeAiPlan, chooseBotMove
  };
});
