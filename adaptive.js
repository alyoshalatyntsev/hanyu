// Bayesian vocabulary estimates and one-step experimental design. No learner data is stored here.
// The model is a deterministic projection of the study log, independent of the practice scheduler.
(function (root) {
  'use strict';
  const N = 32, DAY = 86400000;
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

  function catalog(list, sentences, level, data = {}) {
    const entries = new Map(), items = [];
    list.forEach((word, i) => {
      const band = [150, 500, 1500, 3000, Infinity].findIndex(n => i < n);
      entries.set(word.w, { w: word.w, i, level: word.lv, band, chars: [...new Set(word.w)], word });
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

  // A beta-binomial prior on the 33 possible success rates, with concentration 2.
  // Compute the masses by recurrence, then apply the observation likelihoods.
  function posterior(mean, evidence, skill) {
    const a = 2 * mean, b = 2 - a, ll = evidence?.ll;
    const max = ll ? Math.max(...ll) : 0;
    const mass = new Float64Array(N + 1);
    let prior = 1, total = 0;
    for (let j = 0; j <= N; j++) {
      if (j) prior *= (N - j + 1) * (a + j - 1) / (j * (b + N - j));
      mass[j] = prior * (ll ? Math.exp(ll[j] - max) : 1);
      total += mass[j];
    }
    for (let j = 0; j <= N; j++) mass[j] /= total;
    return summarize(mass, skill, evidence?.n || 0, mean);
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
    const log = events.slice(events.findLastIndex(e => e.k === 'reset') + 1);
    const undone = new Set(log.filter(e => e.k === 'undo').map(e => e.ref));
    const overrides = new Map(), hard = new Set();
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
        if (direct) { entry.directHits += hit; entry.directWeight += weight; }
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
      if (e.type === 'hskSentence') {
        const missed = new Set(e.missed);
        for (const w of new Set(e.ws)) {
          observe(w, e.skill, !missed.has(w), channels.context, weight);
          recent[e.skill].push(w);
        }
        continue;
      }
      const result = overrides.get(e.id) || e.res || {};
      for (const d of ['m', 'r', 'l']) {
        const o = result[d];
        // Implied meaning, reading aloud and copying do not constitute a separate test.
        if (!o || o.how === 'implied' || !bank.entries.has(e.w)) continue;
        const kernel = d === 'l' ? channels.l : o.how === 'choice'
          ? (e.type === 'vocabChoice' ? channels.m : channels.four)
          : d === 'r' ? channels.r : channels.typed;
        observe(e.w, d, o.ok, kernel, weight, ['vocabChoice', 'vocabWord', 'hskListen'].includes(e.type));
        recent[d].push(e.w);
      }
    }
    for (const [w, e] of marks) {
      for (const d of ['m', 'r']) observe(w, d, e.v === 'easy', channels.declaration, 1.5 * ageWeight(e));
    }

    // Learn the prior for unseen words from other words. A frequently repeated word contributes
    // at most one observation to any pool, and never contributes to its own prior.
    const scores = {}, pools = {};
    for (const d of ['m', 'r', 'l']) {
      const pool = pools[d] = new Map();
      scores[d] = new Map();
      for (const [w, item] of data[d]) {
        const x = bank.entries.get(w);
        item.size = Math.min(1, item.weight);
        item.wins = item.hits / Math.max(1, item.weight);
        item.directSize = Math.min(1, item.directWeight);
        item.directWins = item.directHits / Math.max(1, item.directWeight);
        for (const key of ['level' + x.level, 'band' + x.band, ...x.chars, 'format' + x.band]) {
          if (!pool.has(key)) pool.set(key, { n: 0, wins: 0 });
          const group = pool.get(key);
          group.n += key.startsWith('format') ? item.directSize : item.size;
          group.wins += key.startsWith('format') ? item.directWins : item.wins;
        }
      }
    }
    function score(w, d) {
      const cache = scores[d];
      if (cache.has(w)) return cache.get(w);
      const x = bank.entries.get(w), ev = data[d].get(w);
      const base = 1 / (1 + Math.exp(.6 * (x.level - bank.level) + (d === 'r' ? .7 : d === 'l' ? .35 : 0)));
      let count = 6, hits = base * count;
      function borrow(key, cap) {
        const group = pools[d].get(key);
        if (!group) return;
        const n = group.n - (ev?.size || 0);
        if (n <= 1e-8) return;
        const take = Math.min(cap, n);
        count += take;
        hits += take * (group.wins - (ev?.wins || 0)) / n;
      }
      borrow('level' + x.level, 8);
      borrow('band' + x.band, 4);
      for (const c of x.chars) borrow(c, 2 / x.chars.length);
      // Shrink the same-format rate in this frequency band toward the broader estimate.
      // Six pseudo-observations prevent early answers from dominating. The cap leaves
      // at least 20% weight on the broader estimate even in a heavily tested band.
      const peers = pools[d].get('format' + x.band);
      const n = Math.max(0, (peers?.n || 0) - (ev?.directSize || 0));
      const rate = n > 1e-8 ? clamp((peers.wins - (ev?.directWins || 0)) / n, 0, 1) : 0;
      const take = Math.min(24, n);
      const prior = (6 * hits / count + take * rate) / (6 + take);
      const pooled = posterior(clamp(prior, .03, .97), ev, d);
      const result = adjust ? adjust(w, d, pooled) : pooled;
      cache.set(w, result);
      return result;
    }

    // Test maximizes information. Review supplies a retention objective over the
    // same eligible questions. Keep gain in bits independent of that choice.
    function bestWord(d, allowed, skipped = [], review) {
      const rest = new Set([...recent[d].slice(-16), ...skipped.slice(-8)]);
      let best, fallback, high = -1, backup = -1;
      for (const { w, i } of bank.entries.values()) {
        if (!allowed(w)) continue;
        const gain = score(w, d).gain, value = review ? review.word(w).priority : gain;
        if (review && !value) continue;
        if (value > backup + 1e-12) { fallback = { w, i, gain }; backup = value; }
        if (!rest.has(w) && value > high + 1e-12) { best = { w, i, gain }; high = value; }
      }
      return best || fallback;
    }
    function bestSentence(d, allowed, retired, skipped = [], required, review) {
      const rest = new Set(skipped.slice(-16));
      let best, high = -1;
      for (const item of bank.items) {
        const { s, ws } = item;
        if (retired[s.id] || rest.has(s.id) || now - (used.get(String(s.id)) || 0) < 20 * 3600000) continue;
        if ((required && !ws.includes(required)) || !ws.every(allowed)) continue;
        // One independent self-assessment per distinct word. Repetition adds no extra bits.
        let gain = 0;
        for (const w of ws) gain += score(w, d).contextGain;
        const value = review ? review.sentence(ws).priority : gain;
        if (review && !value) continue;
        if (value > high + 1e-12) { best = { ...item, gain }; high = value; }
      }
      return best;
    }
    return { score, bestWord, bestSentence };
  }
  const api = { catalog, fit, posterior, summarize, entropy, channels, grid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuModel = api;
})(globalThis);
