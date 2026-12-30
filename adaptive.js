// Bayesian vocabulary estimates and one-step experimental design. No learner data is stored here.
// The model is a deterministic projection of the study log, independent of the practice scheduler.
(function (root) {
  'use strict';
  const N = 32, DAY = 86400000, REST = 20 * 3600000;
  const entropy = p => p <= 0 || p >= 1 ? 0 : -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const grid = Array.from({ length: N + 1 }, (_, j) => j / N);
  // P(correct | proficiency) includes both guessing and occasional slips.
  function channel(guess, slip) {
    const p = grid.map(x => guess + (1 - guess - slip) * x);
    return { guess, slip, p, entropy: p.map(entropy), yes: p.map(Math.log), no: p.map(x => Math.log1p(-x)) };
  }
  const channels = {
    m: channel(.10, .04), r: channel(.01, .06), l: channel(.05, .08),
    context: channel(.15, .12), four: channel(.25, .06), typed: channel(.02, .06),
    declaration: channel(.08, .08)
  };

  // A level is a starting point for an individual learner. All five predictors
  // share this offset, but their estimates and uncertainties update differently.
  function initialLogOdds(x, level, skill) {
    const cost = skill === 'r' ? .85 : skill === 'l' ? .45 : 0;
    return 1.15 * (level - x.level) - cost + (x.counting ? 1.6 : 0);
  }

  function catalog(list, sentences, level, data = {}) {
    const entries = new Map(), items = [];
    list.forEach((word, i) => {
      const band = [150, 500, 1500, 3000, Infinity].findIndex(n => i < n);
      const chars = [...new Set(word.w)], prefix = word.lv + '/';
      // Only single elementary numerals belong to the counting sequence.
      // A compound containing one can have an entirely different meaning.
      const counting = /^[零〇一二两三四五六七八九十百千]$/u.test(word.w);
      const peers = {
        level: prefix, frequency: prefix + 'band' + band,
        syllabus: ['new', 'newest'].filter(k => word.lex?.[k]).map(k => prefix + k + word.lex[k]),
        characters: chars.map(c => prefix + c)
      };
      const keys = [peers.level, peers.frequency, ...peers.syllabus, ...peers.characters];
      if (counting) keys.push('counting');
      entries.set(word.w, { w: word.w, i, level: word.lv, band, chars, word, counting, peers, keys });
    });
    for (const s of Object.values(sentences)) {
      const length = (s.zh.match(/\p{Script=Han}/gu) || []).length;
      if (length < 10 || length > 20 || !s.en || !/[。！？!?][”’」"）]*$/.test(s.zh)
          || /[。！？!?].*\p{Script=Han}/u.test(s.zh)) continue;
      const ws = [...new Set(s.t.filter(t => t.k === 'w' && entries.has(t.w)).map(t => t.w))];
      if (ws.length >= 2) items.push({ s, ws, length });
    }
    const passages = new Map(), lessons = new Map();
    for (const x of [...(data.reading || []), ...(data.film || [])]) {
      const shown = x.ctx ? x.ctx.flat().concat(x.o[x.a]) : (x.t || []).flat();
      passages.set(x.id, [...new Set(shown.filter(w => entries.has(w)))]);
    }
    for (const entry of data.lessonVocab || []) lessons.set(entry.w, Date.parse(entry.date));
    return { entries, items, level, sentences, passages, lessons };
  }

  // At fixed empirical priors, I(answer; proficiency) = H(E[p]) - E[H(p)] in bits.
  function information(mass, kernel) {
    let mean = 0, conditional = 0;
    for (let j = 0; j <= N; j++) {
      mean += mass[j] * kernel.p[j];
      conditional += mass[j] * kernel.entropy[j];
    }
    return Math.max(0, entropy(mean) - conditional);
  }

  // A word can be an exception even in a very easy or difficult class.
  // Reserve some probability for knowing it outright or not knowing it at
  // all. Repeated contrary evidence can then overturn a strong class prior.
  function wordPrior(mean) {
    const a = 2 * mean, b = 2 - a;
    const mass = new Float64Array(N + 1);
    let prior = 1, total = 0;
    for (let j = 0; j <= N; j++) {
      if (j) prior *= (N - j + 1) * (a + j - 1) / (j * (b + N - j));
      mass[j] = prior;
      total += prior;
    }
    const extra = .004 * (2 * mean - 1) ** 2;
    for (let j = 0; j <= N; j++) mass[j] *= (1 - 2 * extra) / total;
    mass[0] += extra;
    mass[N] += extra;
    return mass;
  }
  function condition(priorMass, ll) {
    if (!ll) return priorMass;
    const max = Math.max(...ll), mass = new Float64Array(N + 1);
    let total = 0;
    for (let j = 0; j <= N; j++) {
      mass[j] = priorMass[j] * Math.exp(ll[j] - max);
      total += mass[j];
    }
    for (let j = 0; j <= N; j++) mass[j] /= total;
    return mass;
  }
  function posterior(mean, evidence, skill) {
    const priorMass = wordPrior(mean);
    const prior = priorMass.reduce((s,p,j) => s + p * grid[j], 0);
    const result = summarize(condition(priorMass, evidence?.ll), skill, evidence?.n || 0, prior);
    result.priorMass = priorMass;
    return result;
  }
  function summarize(mass, skill, n, prior) {
    let p = 0, cdf = 0, low = 0, high = 1;
    for (let j = 0; j <= N; j++) {
      p += grid[j] * mass[j];
      if (cdf < .05) low = grid[j];
      if (cdf < .95) high = grid[j];
      cdf += mass[j];
    }
    return { p, low, high, n, prior, mass, gain: information(mass, channels[skill]),
      contextGain: information(mass, channels.context) };
  }

  function fit(bank, events, now = Date.now(), adjust) {
    const data = { m: new Map(), r: new Map(), l: new Map() };
    const recent = { m: [], r: [], l: [] }, used = new Map(), marks = new Map();
    const resting = { m: new Set(), r: new Set(), l: new Set() };
    const log = events.slice(events.findLastIndex(e => e.k === 'reset') + 1);
    const undone = new Set(log.filter(e => e.k === 'undo').map(e => e.ref));
    const overrides = new Map(), hard = new Set(), practised = new Set();
    for (const e of log) {
      if (undone.has(e.id)) continue;
      if (e.k === 'okay') overrides.set(e.ref, e.res);
      if (e.k === 'hard') hard.add(e.ref);
    }
    function observe(w, d, outcome, kernel, weight, direct = false) {
      if (!data[d] || !bank.entries.has(w) || typeof outcome !== 'boolean' || weight <= 0) return;
      const map = data[d];
      if (!map.has(w)) map.set(w, { ll: new Float64Array(N + 1), hits: 0, weight: 0, directHits: 0, directWeight: 0, n: 0 });
      const entry = map.get(w), logs = outcome ? kernel.yes : kernel.no;
      for (let j = 0; j <= N; j++) entry.ll[j] += weight * logs[j];
      // Only single-word tests calibrate other words. Self-selected lookups, declarations
      // and the correlated marks from one sentence affect only their own targets.
      const hit = weight * (Number(outcome) - kernel.guess) / (1 - kernel.guess - kernel.slip);
      if (kernel !== channels.declaration && kernel !== channels.context) {
        entry.hits += hit;
        entry.weight += weight;
        if (direct) {
          // Record whether the word had ordinary practice before its first
          // vocabulary test. Later exercises must not relabel an earlier test.
          entry.practised ??= practised.has(w);
          entry.directHits += hit;
          entry.directWeight += weight;
        }
      }
      entry.n++;
    }
    const ageWeight = e => 2 ** (-Math.max(0, now - Date.parse(e.t)) / (90 * DAY));
    for (const e of log) {
      if (undone.has(e.id)) continue;
      if (e.k === 'mark') {
        if (e.v === 'easy' || e.v === 'unknown') marks.set(e.w, e);
        if (e.v === 'clear') marks.delete(e.w);
      }
      if (e.k === 'look' && e.noted) observe(e.w, 'm', false, channels.declaration, .35 * ageWeight(e));
      if (e.k !== 'ans') continue;
      if (e.sid != null) used.set(String(e.sid), Date.parse(e.t));
      const weight = ageWeight(e) * (e.hint ? .35 : 1) * (e.hard || hard.has(e.id) ? .65 : 1);
      const recentTest = now - Date.parse(e.t) < REST;
      if (e.type === 'hskSentence') {
        const missed = new Set(e.missed);
        for (const w of new Set(e.ws)) {
          observe(w, e.skill, !missed.has(w), channels.context, weight);
          recent[e.skill].push(w);
          if (recentTest) resting[e.skill].add(w);
        }
        continue;
      }
      const result = overrides.get(e.id) || e.res || {};
      const direct = ['vocabChoice', 'vocabWord', 'hskListen'].includes(e.type);
      if (!direct && e.w && Object.values(result).some(o => typeof o.ok === 'boolean')) practised.add(e.w);
      for (const d of ['m', 'r', 'l']) {
        const o = result[d];
        // Implied meaning, reading aloud and copying do not constitute a separate test.
        if (!o || o.how === 'implied' || !bank.entries.has(e.w)) continue;
        const kernel = d === 'l' ? channels.l : o.how === 'choice'
          ? (e.type === 'vocabChoice' ? channels.m : channels.four)
          : d === 'r' ? channels.r : channels.typed;
        observe(e.w, d, o.ok, kernel, weight, direct);
        recent[d].push(e.w);
        if (direct && recentTest) resting[d].add(e.w);
      }
    }
    for (const [w, e] of marks) {
      for (const d of ['m', 'r']) observe(w, d, e.v === 'easy', channels.declaration, 1.5 * ageWeight(e));
    }

    // Learn the prior for unseen words from other words. A frequently repeated word contributes
    // at most one observation to any pool, and never contributes to its own prior.
    const scores = {}, pools = {};
    for (const d of ['m', 'r', 'l']) {
      const pool = pools[d] = { levels: new Map(), practised: new Map(), fresh: new Map() };
      function add(map, key, item) {
        if (!map.has(key)) map.set(key, { n: 0, wins: 0 });
        const group = map.get(key);
        group.n += item.size;
        group.wins += item.wins;
      }
      scores[d] = new Map();
      for (const [w, item] of data[d]) {
        const x = bank.entries.get(w);
        // Prefer a same-format test over an exercise selected by the practice
        // scheduler. A word with only indirect practice has less influence.
        const direct = item.directWeight > 0;
        const weight = direct ? item.directWeight : item.weight;
        if (!weight) continue;
        item.size = Math.min(1, weight) * (direct ? 1 : .4);
        item.wins = item.size * (direct ? item.directHits : item.hits) / weight;
        add(pool.levels, x.level, item);
        if (direct) for (const key of x.keys) add(item.practised ? pool.practised : pool.fresh, key, item);
      }
    }
    function score(w, d) {
      const cache = scores[d];
      if (cache.has(w)) return cache.get(w);
      const x = bank.entries.get(w), ev = data[d].get(w);
      const base = 1 / (1 + Math.exp(-initialLogOdds(x, bank.level, d)));
      // Leave this word out at every level. The channel-adjusted wins can lie
      // outside [0,n] due to guesses and slips, so bound the resulting mean.
      const cohort = (ev?.practised ?? practised.has(w)) ? pools[d].practised : pools[d].fresh;
      function shrink(key, center, strength, map = cohort) {
        const group = map.get(key);
        if (!group) return center;
        const own = (map === pools[d].levels || ev?.directWeight) ? ev : null;
        const n = group.n - (own?.size || 0);
        if (n <= 1e-8) return center;
        const wins = group.wins - (own?.wins || 0);
        return clamp((strength * center + wins) / (strength + n), .01, .995);
      }
      // A usage band can contain elementary words alongside advanced vocabulary.
      // Estimate difficulty *within* the learner's HSK level. Average overlapping
      // subgroups rather than counting them as independent observations.
      const { level, frequency, syllabus, characters } = x.peers;
      const broad = shrink(x.level, base, 12, pools[d].levels);
      const anchor = shrink(level, broad, 12);
      const average = (keys, strength) => keys.length
        ? keys.reduce((s,k) => s + shrink(k, anchor, strength), 0) / keys.length : anchor;
      let prior = .45 * shrink(frequency, anchor, 18) + .35 * average(syllabus, 12)
        + .2 * average(characters, 3);
      if (x.counting) prior = shrink('counting', (prior + base) / 2, 4);
      const pooled = posterior(clamp(prior, .01, .995), ev, d);
      const result = adjust ? adjust(w, d, pooled) : pooled;
      cache.set(w, result);
      return result;
    }

    // Test maximizes information. Review supplies a retention objective over the
    // same eligible questions. Keep gain in bits independent of that choice.
    function bestWord(d, allowed, skipped = [], review) {
      const rest = new Set([...recent[d].slice(-16), ...skipped.slice(-8)]);
      let best, high = -1, bestTier = -1;
      for (const { w, i } of bank.entries.values()) {
        if (!allowed(w)) continue;
        // A fresh test is more independent than a repeat shortly after seeing
        // the answer. When the pool is small, relax the time limit first.
        const tier = rest.has(w) ? 0 : !review && resting[d].has(w) ? 1 : 2;
        if (tier < bestTier) continue;
        const gain = score(w, d).gain, value = review ? review.word(w).priority : gain;
        if (review && !value) continue;
        if (tier > bestTier || value > high + 1e-12) {
          best = { w, i, gain }; high = value; bestTier = tier;
        }
      }
      return best;
    }
    function bestSentence(d, allowed, retired, skipped = [], required, review) {
      const rest = new Set(skipped.slice(-16));
      let best, high = -1;
      for (const item of bank.items) {
        const { s, ws } = item;
        if (retired[s.id] || rest.has(s.id) || now - (used.get(String(s.id)) || 0) < REST) continue;
        if ((required && !ws.includes(required)) || !ws.every(allowed)) continue;
        // One independent self-assessment per distinct word. Repetition adds no extra bits.
        let gain = 0;
        for (const w of ws) if (review || !resting[d].has(w)) gain += score(w, d).contextGain;
        const value = review ? review.sentence(ws).priority : gain;
        if (review && !value) continue;
        if (value > high + 1e-12) { best = { ...item, gain }; high = value; }
      }
      return best;
    }
    return { score, bestWord, bestSentence };
  }
  const api = { catalog, fit, posterior, summarize, entropy, channels, grid, initialLogOdds, condition };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuModel = api;
})(globalThis);
