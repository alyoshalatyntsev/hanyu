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

  // Among unsuccessful ten-option answers let a = P(abstain | failed).
  // For a completely unknown word, attempting with probability t gives
  // a = (1-t)/(1-t/10). Only an attempted guess has a 1/10 chance.
  function choiceChannel(unknown, wrong) {
    const abstain = (unknown+1)/(unknown+wrong+2);
    const guess = (1-abstain)/(10-abstain);
    return { ...channel(guess,channels.m.slip), abstain };
  }

  // A common scale for all words. The fitted coefficients, including the
  // level effects, are specific to this learner and skill.
  function initialLogOdds(x, level, skill) {
    return 1.65 * (level - x.level) - (skill === 'r' ? .85 : skill === 'l' ? .45 : 0);
  }
  function catalog(list, sentences, level, data = {}) {
    const entries = new Map(), items = [];
    const levels = [...new Set(list.map(w => w.lv))].sort((a,b) => a-b);
    const sizes = new Map(levels.map(l => [l,list.filter(w => w.lv === l).length]));
    list.forEach((word, i) => {
      entries.set(word.w, { w:word.w, i, level:word.lv, chars:[...new Set(word.w)], word });
    });
    // These are predictors with zero-centred Gaussian coefficients. Their
    // scales set prior standard deviations, not votes in a weighted average.
    for (const x of entries.values()) {
      const w = x.word, attrs = w.lex || {};
      const parts = x.chars.map(c => entries.get(c)).filter(c => c && c !== x);
      const componentLevel = parts.reduce((s,c) => s+c.level-x.level,0) / Math.max(1,parts.length);
      const relative = Math.log((x.i+1)/list.length);
      const rank = attrs.rank ? Math.log((x.i+1)/attrs.rank) : 0;
      const pos = attrs.pos || [w.pos];
      x.features = Float64Array.from([
        .7, (level-x.level)/3, ...levels.map(l => l===x.level ? .7 : 0),
        (relative+1)/3, clamp(rank,-3,3)/4,
        attrs.order ? attrs.order/sizes.get(x.level)-.5 : 0,
        ((attrs.new || x.level)-x.level)/3, ((attrs.newest || x.level)-x.level)/3,
        componentLevel/4, (x.chars.length-2)/3, Math.log1p(w.items?.length||0)/4,
        ...['n','v','a','d','r','u','p','m','c'].map(tag => pos.includes(tag) ? .4 : 0),
        0  // prior practice, supplied at fit time
      ]);
    }
    // Centre lexical predictors within each level using the dictionary
    // alone. The level intercept describes an average word in that level.
    const start = 2+levels.length;
    for (const level of levels) {
      const group = [...entries.values()].filter(x=>x.level===level);
      const avg = new Float64Array(group[0].features.length);
      for (const {features} of group) {
        for (let j=start;j<avg.length;j++) avg[j] += features[j]/group.length;
      }
      for (const {features} of group) {
        for (let j=start;j<avg.length;j++) features[j] -= avg[j];
      }
    }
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

  // The latent log odds for word i are offset_i + x_i' beta + u_i.
  // beta has a joint normal posterior. u_i is independent variation between
  // words with identical features, on the scale of standard logistic noise.
  const ITEM_VARIANCE = Math.PI ** 2 / 3;
  const vec = n => new Float64Array(n);
  const matrix = n => Array.from({length:n}, () => vec(n));
  function dot(x,y) {
    let v = 0;
    for (let i=0; i<x.length; i++) v += x[i]*y[i];
    return v;
  }
  function cholesky(a) {
    const l = matrix(a.length);
    for (let i=0; i<a.length; i++) {
      for (let j=0; j<=i; j++) {
        let v = a[i][j];
        for (let k=0; k<j; k++) v -= l[i][k]*l[j][k];
        l[i][j] = i===j ? Math.sqrt(Math.max(1e-12,v)) : v/l[j][j];
      }
    }
    return l;
  }

  // Integrate a one-dimensional normal through the logistic link. Split the
  // probability between adjacent grid points to preserve its first moment.
  const nodes = Array.from({length:31},(_,j) => (j-15)/3);
  const density = nodes.map(t => Math.exp(-.5*t*t));
  const normalizer = density.reduce((a,b) => a+b,0);
  const unitVariance = density.reduce((s,q,i) => s + q*nodes[i]**2,0)/normalizer;
  function likelihood(ll) {
    if (!ll) return null;
    const max = Math.max(...ll);
    return ll.map(v => Math.exp(v-max));
  }
  function integrate(mean, variance, like, full) {
    const sd = Math.sqrt(variance/unitVariance);
    const priorMass = full ? vec(N+1) : null, mass = full ? vec(N+1) : null;
    let z = 0, first = 0, second = 0, theta = 0, cross = 0;
    for (let k=0; k<nodes.length; k++) {
      const t = sd*nodes[k], r = N/(1+Math.exp(-mean-t));
      const j = Math.min(N-1, Math.floor(r)), frac = r-j;
      let a = density[k]*(1-frac), b = density[k]*frac;
      if (full) { priorMass[j] += a/normalizer; priorMass[j+1] += b/normalizer; }
      if (like) { a *= like[j]; b *= like[j+1]; }
      const q = a+b;
      z += q; first += q*t; second += q*t*t;
      if (full) {
        mass[j] += a; mass[j+1] += b;
        const y = (q*j+b)/N;
        theta += y; cross += y*t;
      }
    }
    const shift = first/z, spread = Math.max(0,second/z-shift*shift);
    if (full) for (let j=0;j<=N;j++) mass[j] /= z;
    return { shift, spread, priorMass, mass, slope:(cross-theta*shift)/(z*variance) };
  }

  function condition(priorMass, ll) {
    if (!ll) return priorMass;
    const like = likelihood(ll), z = dot(priorMass,like);
    return priorMass.map((v,j) => v*like[j]/z);
  }

  // The generic task fallback is used only for exercises outside the word bank.
  function posterior(mean, evidence, skill) {
    // Preserve the empirical mean of this task type on the discrete grid.
    const priorMass = vec(N+1), index = Math.min(N-1,Math.floor(mean*N));
    priorMass[index+1] = mean*N-index;
    priorMass[index] = 1-priorMass[index+1];
    return { ...summarize(condition(priorMass,evidence?.ll),skill,evidence?.n||0,mean), priorMass };
  }

  // Expectation propagation. One site represents all evidence about one word.
  // Remove its old contribution before projecting it again, so a second
  // pass or a repeated answer never counts as a second independent word.
  function profile(bank, data, practised, d, kernel) {
    const size = bank.entries.values().next().value?.features.length || 0;
    const beta = vec(size), sigma = matrix(size), u = vec(size);
    for (let j=0; j<size; j++) sigma[j][j] = 1;
    const features = (x,ev) => {
      if (!(ev?.practised ?? practised.has(x.w))) return x.features;
      const f = x.features.slice();
      // Practised items are a selected sample. Let their mean differ
      // from the unpractised population on the same scale as item effects.
      f[size-1] = Math.sqrt(ITEM_VARIANCE);
      return f;
    };
    const sites = [];
    for (const [w,ev] of data) {
      // A lookup or a self-declaration informs only the word concerned.
      if (!ev.grades) continue;
      const x = bank.entries.get(w);
      ev.site = { precision:0, linear:0, x:features(x,ev), offset:initialLogOdds(x,bank.level,d),
        like:likelihood(ev.grades) };
      sites.push(ev.site);
    }
    for (let pass=0; pass<5; pass++) {
      let change = 0;
      for (const site of sites) {
        const {x,offset,precision,linear} = site;
        for (let j=0; j<size; j++) u[j] = dot(sigma[j],x);
        const m = offset+dot(x,beta), v = dot(x,u);
        const cavityV = v / Math.max(1e-9,1-v*precision);
        const cavityM = m + cavityV*(precision*m-linear);
        const variance = cavityV + ITEM_VARIANCE;
        const {shift,spread} = integrate(cavityM,variance,site.like,false);
        // Slips and guesses can make the likelihood locally non-concave.
        // Keep site curvature nonnegative for a positive definite covariance.
        const h = Math.max(0,1-spread/variance)/variance;
        const scale = 1/(1-cavityV*h);
        const dp = h*scale-precision, dl = (shift/variance+h*cavityM)*scale-linear;
        const factor = 1/(1+v*dp), step = (dl-dp*m)*factor;
        for (let i=0; i<size; i++) {
          beta[i] += u[i]*step;
          const row = sigma[i], coeff = dp*factor*u[i];
          for (let j=0; j<size; j++) row[j] -= coeff*u[j];
        }
        site.precision += dp; site.linear += dl;
        change = Math.max(change,Math.abs(step*v),Math.abs(dp*v));
      }
      if (change<1e-5) break;
    }
    const l = cholesky(sigma);
    return x => {
      const ev = data.get(x.w), site = ev?.site;
      const f = site?.x || features(x,ev), b = vec(size);
      for (let i=0;i<size;i++) {
        if (!f[i]) continue;
        for (let j=0;j<=i;j++) b[j] += l[i][j]*f[i];
      }
      const v = dot(b,b), m = initialLogOdds(x,bank.level,d)+dot(f,beta);
      const ratio = site ? 1/Math.max(1e-9,1-v*site.precision) : 1;
      const priorM = site ? m + v*ratio*(site.precision*m-site.linear) : m;
      const q = integrate(priorM,ITEM_VARIANCE+v*ratio,likelihood(ev?.ll),true);
      const result = summarize(q.mass,d,ev?.n||0,dot(q.priorMass,grid),kernel);
      result.priorMass = q.priorMass;
      // Linear projection of each mastery onto the shared coefficients.
      // Cov(theta_i, theta_j) ≈ b_i' b_j for different words. Keep the
      // full marginal variance on the diagonal, including word-specific risk.
      const scale = Math.min(Math.max(0,q.slope*ratio),Math.sqrt(result.variance/Math.max(1e-12,v)));
      for (let j=0;j<size;j++) b[j] *= scale;
      result.loading = b;
      return result;
    };
  }
  function summarize(mass, skill, n, prior, kernel = channels[skill]) {
    let p = 0, cdf = 0, low = 0, high = 1;
    for (let j = 0; j <= N; j++) {
      p += grid[j] * mass[j];
      if (cdf < .05) low = grid[j];
      if (cdf < .95) high = grid[j];
      cdf += mass[j];
    }
    const variance = mass.reduce((s,v,j) => s+v*(grid[j]-p)**2,0);
    return { p, low, high, n, prior, mass, variance, gain: information(mass, kernel),
      contextGain: information(mass, channels.context) };
  }

  // Integrated posterior variance reduction across the target vocabulary.
  // C = B B' + diag(r) is the approximate joint mastery covariance. Compute
  // entries of C² through B' B without constructing a vocabulary-sized square.
  function design(bank, score, d, allowed, kernel) {
    const rows = new Map(), size = bank.entries.values().next().value?.features.length || 0;
    const gram = matrix(size);
    for (const {w} of bank.entries.values()) {
      if (!allowed(w)) continue;
      const item = score(w,d), b = item.loading;
      const residual = Math.max(0,item.variance-dot(b,b));
      rows.set(w,{item,b,residual});
      for (let i=0;i<size;i++) {
        const row = gram[i], bi = b[i];
        for (let j=0;j<=i;j++) row[j] += bi*b[j];
      }
    }
    for (let i=0;i<size;i++) for (let j=0;j<i;j++) gram[j][i] = gram[i][j];
    function square(x,y) {
      if (!x.gb) {
        x.gb = vec(size);
        for (let i=0;i<size;i++) x.gb[i] = dot(gram[i],x.b);
      }
      return dot(x.gb,y.b) + (x.residual+y.residual)*dot(x.b,y.b)
        + (x===y ? x.residual**2 : 0);
    }
    function noise(x,kernel) {
      const slope = 1-kernel.guess-kernel.slip;
      const p = kernel.guess + slope*x.item.p;
      return p*(1-p)/(slope*slope);
    }
    function word(w) {
      const x = rows.get(w);
      // Exact expected reduction for a binary observation at the supplied
      // moments, by the law of total variance.
      return square(x,x)/noise(x,kernel);
    }
    function sentence(ws) {
      // Joint linear update. Similar marks in one sentence share information,
      // so the value of the set need not equal the sum of separate values.
      const xs = [...new Set(ws)].map(w => rows.get(w)), n = xs.length;
      const v = matrix(n);
      for (let i=0;i<n;i++) {
        v[i][i] = noise(xs[i],channels.context);
        for (let j=0;j<i;j++) v[i][j] = dot(xs[i].b,xs[j].b);
      }
      const l = cholesky(v), z = vec(n);
      let value = 0;
      // trace(V^-1 K), where K is the corresponding block of C².
      for (let i=0;i<n;i++) {
        for (let j=0;j<n;j++) {
          let a = square(xs[i],xs[j]);
          for (let k=0;k<j;k++) a -= l[j][k]*z[k];
          z[j] = a/l[j][j];
        }
        for (let j=n-1;j>=i;j--) {
          let a = z[j];
          for (let k=j+1;k<n;k++) a -= l[k][j]*z[k];
          z[j] = a/l[j][j];
        }
        value += z[i];
      }
      return Math.max(0,value);
    }
    const direct = w => {
      const x = rows.get(w);
      return x.item.variance**2/noise(x,kernel);
    };
    return { word, sentence, direct };
  }

  function fit(bank, events, now = Date.now()) {
    const data = { m: new Map(), r: new Map(), l: new Map() };
    const recent = { m: [], r: [], l: [] }, used = new Map(), marks = new Map();
    const resting = { m: new Set(), r: new Set(), l: new Set() };
    const log = events.slice(events.findLastIndex(e => e.k === 'reset') + 1);
    const undone = new Set(log.filter(e => e.k === 'undo').map(e => e.ref));
    const overrides = new Map(), hard = new Set(), practised = new Set();
    let unknown = 0, wrong = 0;
    const kernels = {...channels, m:choiceChannel(unknown, wrong)};
    for (const e of log) {
      if (undone.has(e.id)) continue;
      if (e.k === 'okay') overrides.set(e.ref, e.res);
      if (e.k === 'hard') hard.add(e.ref);
    }
    function observe(w, d, outcome, kernel, weight, direct = false) {
      if (!data[d] || !bank.entries.has(w) || typeof outcome !== 'boolean' || !(weight>0)) return;
      const map = data[d];
      if (!map.has(w)) map.set(w, { ll:vec(N+1), n:0 });
      const entry = map.get(w), logs = outcome ? kernel.yes : kernel.no;
      if (direct) entry.practised ??= practised.has(w);
      const share = kernel !== channels.declaration;
      if (share) entry.grades ??= vec(N+1);
      for (let j = 0; j <= N; j++) {
        entry.ll[j] += weight*logs[j];
        if (share) entry.grades[j] += weight*logs[j];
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
          ? (e.type === 'vocabChoice' ? kernels.m : channels.four)
          : d === 'r' ? channels.r : channels.typed;
        observe(e.w, d, o.ok, kernel, weight, direct);
        if (d==='m' && e.type==='vocabChoice' && o.ok===false) {
          if (e.idk) unknown++; else wrong++;
          kernels.m = choiceChannel(unknown, wrong);
        }
        recent[d].push(e.w);
        if (direct && recentTest) resting[d].add(e.w);
      }
    }
    for (const [w, e] of marks) {
      for (const d of ['m', 'r']) observe(w, d, e.v === 'easy', channels.declaration, 1.5 * ageWeight(e));
    }

    const scores = { m:new Map(), r:new Map(), l:new Map() }, profiles = {};
    function score(w,d) {
      const cache = scores[d];
      if (!cache.has(w)) {
        profiles[d] ??= profile(bank,data[d],practised,d,kernels[d]);
        const estimate = profiles[d](bank.entries.get(w));
        cache.set(w,estimate);
      }
      return cache.get(w);
    }

    // Test estimates how much an answer teaches us about the whole skill.
    // Review has a separate objective and does not need the covariance matrix.
    const all = () => true;
    const experiment = (d,allowed=all) => design(bank,score,d,allowed,kernels[d]);
    function bestWord(d, allowed, skipped = [], review) {
      const plan = review ? null : experiment(d,allowed);
      const rest = new Set([...recent[d].slice(-16), ...skipped.slice(-8)]);
      let best, high = -1, bestTier = -1;
      for (const { w, i } of bank.entries.values()) {
        if (!allowed(w)) continue;
        // A fresh test is more independent than a repeat shortly after seeing
        // the answer. When the pool is small, relax the time limit first.
        const tier = rest.has(w) ? 0 : !review && resting[d].has(w) ? 1 : 2;
        if (tier < bestTier) continue;
        const value = review ? review.word(w).priority : plan.word(w);
        if (review && !value) continue;
        if (tier > bestTier || value > high + 1e-12) {
          best = { w, i, gain:score(w,d).gain, reduction:review ? null : value }; high = value; bestTier = tier;
        }
      }
      if (best && plan) best.direct = plan.direct(best.w);
      return best;
    }
    function bestSentence(d, allowed, retired, skipped = [], required, review) {
      const plan = review ? null : experiment(d,allowed);
      const rest = new Set(skipped.slice(-16));
      let best, high = -1;
      for (const item of bank.items) {
        const { s, ws } = item;
        if (retired[s.id] || rest.has(s.id) || now - (used.get(String(s.id)) || 0) < REST) continue;
        if ((required && !ws.includes(required)) || !ws.every(allowed)) continue;
        // Keep the marginal information sum for compatibility with earlier logs.
        let gain = 0;
        for (const w of ws) if (review || !resting[d].has(w)) gain += score(w, d).contextGain;
        const value = review ? review.sentence(ws).priority : plan.sentence(ws.filter(w=>!resting[d].has(w)));
        if (review && !value) continue;
        if (value > high + 1e-12) { best = { ...item, gain, reduction:review ? null : value }; high = value; }
      }
      return best;
    }
    return { score, bestWord, bestSentence, experiment, kernels };
  }
  const api = { catalog, fit, posterior, summarize, entropy, channels, choiceChannel, grid, initialLogOdds, condition };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuModel = api;
})(globalThis);
