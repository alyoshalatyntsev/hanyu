// Competing, pre-answer forecasts. No activity is sent to a prediction service.
(function (root) {
  'use strict';
  const base = typeof module !== 'undefined' && module.exports ? require('./adaptive') : root.HanyuModel;
  const { grid, channels, posterior } = base;
  const names = ['Profile', 'Memory · IDK', 'Memory · wrong', 'Lexical', 'Session'];
  // The three memory estimates are identical for an untested word. Give the
  // shared prior, lexical regression and session regression one third each.
  const startingWeights = [1/9, 1/9, 1/9, 1/3, 1/3];
  const WIDTH = 96, DAY = 86400000, BREAK = 30 * 60000, VERSION = 4;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const sigmoid = z => 1 / (1 + Math.exp(-z));
  const round = x => Math.round(x * 1e6) / 1e6;
  const mean = dist => dist.reduce((p, m, i) => p + m * grid[i], 0);
  const sum = xs => xs.reduce((a,b) => a+b, 0);
  const vector = (n, v = 0) => new Float64Array(n).fill(v);
  const elapsed = (now, before) => before == null ? null : Math.max(0, now - before);
  const fresh = (now, before, scale) => before == null ? 0 : 2 ** (-elapsed(now, before) / scale);
  const lexical = new WeakMap();
  function spelling(x) {
    if (!x) return [1, ...vector(36)];
    if (lexical.has(x)) return lexical.get(x);
    const word = x.word, attrs = word.lex || {}, pos = attrs.pos || [word.pos], topics = attrs.topics || [];
    const f = [1, (x.level-4)/3, (Math.log1p(x.i)-6)/3, (word.w.length-2)/2,
      Math.log1p(attrs.order || 0)/8, Math.log1p(attrs.contexts || 0)/9,
      Math.log1p(attrs.rank || 0)/11, ((attrs.new || x.level)-4)/3, ((attrs.newest || x.level)-4)/3,
      (attrs.register || 0), Math.log1p(word.usage || 0)/14,
      Math.min(1, (word.items?.length || 1)/6), Number(word.p?.length > 1),
      ...['n','v','a','d','r','u','p','m','c','vn'].map(k => Number(pos.includes(k))),
      ...['food','travel','work','money','health','study','people','public','place','nature','time','feel','speech','technology']
        .map(k => Number(topics.includes(k)))];
    lexical.set(x, f);
    return f;
  }

  // Bayesian logistic readout, with diagonal Gaussian assumed-density filtering.
  // The session network uses a small, fixed, reproducible nonlinear feature layer.
  const hidden = Array.from({length:10}, (_, j) =>
    Array.from({length:WIDTH}, (_, k) => Math.sin((j+3)*(k+11)*13.191 + j*.7)*.53));
  function regression() {
    const prior = .17, beta = vector(WIDTH), variance = vector(WIDTH,prior);
    const characters = new Map();
    // Rely more on the separate level intercepts than on a shared bias.
    variance[0] = .1;
    function project(f, offset, chars) {
      let z = offset, v = 0;
      for (let i=0; i<f.length; i++) {
        z += f[i]*beta[i];
        v += f[i]*f[i]*variance[i];
      }
      // Sparse character coefficients share evidence across compounds.
      // Unit-length encoding gives short and long words equal prior variance.
      for (const c of chars) {
        const b = characters.get(c);
        z += (b?.mean ?? 0)/Math.sqrt(chars.length);
        v += (b?.variance ?? prior)/chars.length;
      }
      return { z, v };
    }
    function learn(f, offset, chars, kernel, y, weight) {
      const {z, v} = project(f, offset, chars);
      const theta = sigmoid(z), slope = 1 - kernel.guess - kernel.slip;
      const p = kernel.guess + slope * theta, derivative = slope*theta*(1-theta);
      const scale = derivative / (p*(1-p)/weight + v*derivative*derivative);
      for (let i=0; i<f.length; i++) {
        const h = variance[i]*f[i];
        beta[i] += h*scale*(y-p);
        variance[i] = Math.max(.0005, variance[i] - h*h*scale*derivative);
      }
      for (const c of chars) {
        const b = characters.get(c) || { mean:0, variance:prior };
        const h = b.variance/Math.sqrt(chars.length);
        b.mean += h*scale*(y-p);
        b.variance = Math.max(.0005,b.variance - h*h*scale*derivative);
        characters.set(c,b);
      }
    }
    function distribution(f, offset, chars) {
      const {z, v} = project(f, offset, chars), sd = Math.sqrt(v);
      const mass = vector(grid.length);
      let total = 0;
      for (let k=-6; k<=6; k++) {
        const wt = Math.exp(-k*k/8), val = sigmoid(z+sd*k/2)*(grid.length-1);
        const lo = Math.min(grid.length-2, Math.floor(val)), frac = val-lo;
        mass[lo] += (1-frac)*wt; mass[lo+1] += frac*wt; total += wt;
      }
      for (let j=0;j<mass.length;j++) mass[j] /= total;
      return mass;
    }
    return { learn, distribution };
  }

  function component() {
    return { memories: new Map(), lex: regression(), context: regression(), unknown:1, wrong:1,
      weights: startingWeights.slice(), forecasts:0, history: [], tasks: new Map() };
  }
  const taskSkill = e => {
    if (e.skill) return e.skill;
    if (e.type === 'hskListen') return 'l';
    if (e.type === 'read' && (e.check || e.res && !e.res.m)) return 'other';
    if (e.k === 'read') return 'other';
    if (['vocabMean','vocabChoice','gap','read'].includes(e.type)) return 'm';
    if (['vocabWord','meaningToWord','typedGap','typeBack','tilesType'].includes(e.type)) return 'r';
    return 'other';
  };
  const kind = e => e.k === 'read' ? 'passage' : e.type;
  const targets = e => e.type === 'hskSentence' ? e.ws : [e.w || e.rid || kind(e)];
  function kernelFor(e,d,choice) {
    if (e.type === 'hskSentence') return channels.context;
    if (e.k === 'read' || ['gap','read'].includes(e.type)) return channels.four;
    if (e.type === 'vocabChoice') return choice;
    return d === 'l' ? channels.l : d === 'r' ? channels.r : channels.typed;
  }
  function outcomes(e, corrected = false) {
    if (e.type === 'hskSentence') {
      return e.ws.map(w => e.unknown?.includes(w) ? 'idk' : e.missed.includes(w) ? 'wrong' : 'right');
    }
    if (corrected) return ['right'];
    if (e.idk) return ['idk'];
    if (e.verdict === 'unchecked') return ['unchecked'];
    if (e.k === 'read') return [e.ok ? 'right' : 'wrong'];
    const skill = e.forecast?.skill || taskSkill(e), part = e.res?.[skill];
    if (part && part.how !== 'implied') return [part.ok ? 'right' : 'wrong'];
    return [e.verdict === 'right' || e.verdict === 'wrong' ? e.verdict : 'unchecked'];
  }
  // Score the joint mark pattern, using the original, frozen probabilities even on correction.
  // v4 ten-choice forecasts give each model its own probability of abstaining.
  // Older forecasts and other exercises share a split conditional on failure.
  function surprise(f, marks) {
    if (!f || marks.includes('unchecked')) return null;
    const losses = f.p.map((ps,i) => -sum(ps.map((p,j) => {
      const idk = marks[j]==='idk';
      const miss = f.pUnknown ? (idk ? f.pUnknown[i] : 1-p-f.pUnknown[i])
        : (1-p)*(idk ? f.abstain : 1-f.abstain);
      const probability = marks[j]==='right' ? p : miss;
      return Math.log2(Math.max(1e-12, probability));
    })));
    const likelihoods = losses.map((loss,i) => f.weights[i] * 2 ** -loss);
    const total = sum(likelihoods);
    return { bits: [...losses, -Math.log2(total)].map(round), posterior: likelihoods.map(l => l/total) };
  }

  function stamp(f, e) {
    const marks = outcomes(e);
    return { ...f, marks, bits: surprise(f, marks)?.bits || null };
  }

  function memory() {
    return { success: vector(grid.length), wrong: vector(grid.length), unknown: vector(grid.length),
      count:0, hits:0, idk:0, hints:0, slow:0, stability:3, last:null, attempts:[] };
  }
  const retention = (m,t) => m.last === null ? 1 : fresh(t,m.last,m.stability*DAY);
  function practice(m,t,mark,kernel,weight,slow,hint,tz) {
    const r = retention(m,t), ok = mark === 'right';
    const logs = ok ? kernel.yes : kernel.no;
    const update = ok ? m.success : mark === 'idk' ? m.unknown : m.wrong;
    for (let j=0;j<grid.length;j++) {
      m.success[j] *= r; m.unknown[j] *= r; m.wrong[j] *= r;
      update[j] += weight*logs[j];
    }
    const spaced = m.last !== null && t-m.last >= DAY;
    m.stability = clamp(ok ? m.stability*(spaced ? 2 : 1.18)*(slow||hint ? .85 : 1) : m.stability*.6, .5, 120);
    m.count++; m.hits+=Number(ok); m.idk+=Number(mark==='idk'); m.slow+=Number(slow);
    m.hints+=Number(hint); m.last=t;
    m.lastMark=mark; m.assisted=!!(slow || hint);
    // Compact FSRS grades for counterfactual reviews of any skill, including listening.
    m.attempts.push([t, tz, !ok ? 1 : m.assisted ? 2 : 3]);
  }
  function faded(m, t, pooled, emphasis) {
    if (!m?.count) return pooled.mass;
    const r = retention(m,t), ll = vector(grid.length);
    for (let j=0;j<ll.length;j++) {
      ll[j] = r * (m.success[j] + (1+emphasis)*m.unknown[j] + (1-emphasis)*m.wrong[j]);
    }
    return base.condition(pooled.priorMass, ll);
  }

  // Training features are built from earlier activity. Session clocks and recent pace are
  // device-specific, but evidence about a word follows the learner across devices.
  function train(bank, events, now = Date.now(), device = '', opened = now) {
    const groups = { m: component(), r: component(), l: component(), other: component() };
    const choices = base.choiceHistory(bank);
    const seen = new Map(), auxiliary = new Map(), tested = new Map(), tags = new Map(), sessions = new Map();
    const log = events.slice(events.findLastIndex(e=>e.k==='reset')+1);
    const undone = new Set(log.filter(e=>e.k==='undo').map(e=>e.ref));
    const fixed = new Map(log.filter(e=>e.k==='okay' && !undone.has(e.id)).map(e=>[e.ref,e.res]));
    const hard = new Set(log.filter(e=>e.k==='hard' && !undone.has(e.id)).map(e=>e.ref));
    function session(dev, t, launch) {
      let state = sessions.get(dev);
      if (!state || t-state.last > BREAK || (launch && state.launch!==launch)) {
        state = { start:t, last:t, count:0, speed:0, accuracy:0, launch };
        sessions.set(dev,state);
      }
      return state;
    }
    function inputs(d, w, t, state, tz, elapsedMs, type) {
      const x = bank.entries.get(w), item = seen.get(w), memory = groups[d].memories.get(w);
      const age = Math.log1p(elapsedMs/60000)/4;
      const clock = 2*Math.PI*(t/60000-tz)/1440;
      const n = memory?.count || 0, tag = tags.get(w);
      const lex = spelling(x);
      const at = tested.get(w);
      // Transfer between skills is learned from subsequent results. Saying a tone correctly
      // does not itself count as a successful translation, or vice versa.
      const transfer = ['m','r','l'].map(k => {
        const trace = groups[k].memories.get(w);
        return trace && k!==d ? (2*trace.hits-trace.count)/(trace.count+1) : 0;
      });
      const parts = auxiliary.get(w) || {};
      const context = [...lex,
        age, age*age, Math.log1p(state.count)/5, state.accuracy, state.speed, Math.cos(clock), Math.sin(clock),
        Math.log1p(n)/3, n ? (2*memory.hits-n)/(n+1) : 0, n ? memory.idk/n : 0,
        n ? memory.hints/n : 0, n ? memory.slow/n : 0,
        fresh(t,memory?.last,DAY), fresh(t,memory?.last,30*DAY),
        fresh(t,at,3600000), fresh(t,item?.t,3*DAY), Math.log1p(item?.count||0)/5,
        tag==='easy' ? 1 : tag==='unknown' ? -1 : 0, Number(tag==='want'),
        Number(type==='hskSentence'), Number(type==='vocabChoice'), Number(type==='gap'),
        Number(type==='passage'), Number(type==='typedGap'), Number(type==='vocabWord'),
        ...transfer, parts.s || 0, parts.t || 0, parts.u || 0,
        Number(bank.lessons?.get(w) <= t), Math.log1p(Math.max(0,t-(state.launch || state.start))/60000)/4];
      const width = context.length;
      for (const layer of hidden) {
        let activation = 0;
        for (let j=0;j<width;j++) activation += layer[j]*context[j];
        context.push(.6*Math.tanh(activation));
      }
      // The regressions predict directly, with no latent item residual.
      const offset = x && d!=='other' ? 1.15*(bank.level-x.level) - (d==='r' ? .85 : d==='l' ? .45 : 0) : 0;
      // Permit a learner to know nearly all of one level and little of the
      // next. A single shared slope cannot express a sharp boundary.
      const levels = [1,2,3,4,5,6].map(level => x?.level===level ? 2.5 : 0);
      return { lex:lex.concat(levels), context:context.concat(levels), offset, chars:x?.chars || [] };
    }

    function encounter(w,t) {
      if (!bank.entries.has(w)) return;
      seen.set(w, {t, count:(seen.get(w)?.count || 0)+1});
    }
    for (const e of log) {
      if (undone.has(e.id) || !e.t || e.src==='import' && e.k!=='mark') continue;
      const t = Date.parse(e.t);
      if (e.k==='mark') {
        if (['easy','unknown','want'].includes(e.v)) tags.set(e.w,e.v);
        else if (['clear','unwant'].includes(e.v)) tags.delete(e.w);
        if (e.src==='import') continue;
      }
      const f = e.forecast, state = session(e.dev||'',t,f?.opened);
      if (f) state.start = f.at - f.sessionMs;
      if (e.k==='ans' || e.k==='read') {
        const d = f?.skill || taskSkill(e), group = groups[d], type = kind(e);
        const ws = targets(e);
        const marks = outcomes(e, fixed.has(e.id));
        const kernel = kernelFor(e,d,choices.kernel);
        if (e.type==='vocabChoice') choices.record(e.w,marks[0]);
        const time = f?.at || Math.max(state.start,t-Math.min(e.ms||0,5*60000));
        const elapsedMs = f?.sessionMs ?? Math.max(0,time-state.start);
        if (f?.version>=1 && f.version<=VERSION) {
          const result = surprise(f, marks);
          if (result) {
            group.history.push({ id:e.id, t:e.t, type, marks, f, bits:result.bits, corrected:fixed.has(e.id) });
            // Preserve earlier scores and train on all grades. Only predictions
            // made by this generation of models determine its relative weights.
            if (f.version===VERSION) {
              const likelihood = result.bits.slice(0,-1).map((b,i) => group.weights[i]*2 ** -b);
              const z = sum(likelihood);
              // Let a model recover from early misses, then retain more of
              // the accumulated evidence as the comparison grows.
              const share = Math.max(.001, 1/(19 + ++group.forecasts));
              group.weights = likelihood.map((v,i) => (1-share)*v/z + share*startingWeights[i]);
            }
          }
        }
        const slow = hard.has(e.id) || e.hard || (e.ms>18000 && type!=='hskSentence');
        for (let i=0;i<ws.length;i++) {
          const w = ws[i], mark = marks[i];
          if (mark==='unchecked') continue;
          const ok = mark==='right';
          if (mark==='idk') group.unknown++;
          if (mark==='wrong') group.wrong++;
          const x = inputs(d,w,time,state,e.tz??-480,elapsedMs,type);
          const weight = (e.hint ? .35 : 1)*(slow ? .7 : 1);
          // Each sentence supplies correlated observations of shared coefficients.
          const precision = weight / Math.sqrt(ws.length);
          group.lex.learn(x.lex, x.offset, x.chars, kernel, Number(ok), precision);
          group.context.learn(x.context, x.offset, x.chars, kernel, Number(ok), precision);
          if (!group.memories.has(w)) group.memories.set(w,memory());
          practice(group.memories.get(w), t, mark, kernel, weight, slow, !!e.hint, e.tz??-480);
          const rate = group.tasks.get(type) || [1,2];
          rate[0]+=Number(ok); rate[1]++; group.tasks.set(type,rate);
          tested.set(w,t);
        }
        if (e.w && !marks.includes('unchecked')) {
          const parts = auxiliary.get(e.w) || {}, res = fixed.get(e.id) || e.res || {};
          for (const k of ['s','t','u']) {
            if (res[k] && res[k].how!=='implied') parts[k] = .65*(parts[k] || 0) + .35*(res[k].ok ? 1 : -1);
          }
          auxiliary.set(e.w, parts);
        }
        if (!marks.includes('unchecked')) {
          const fraction = marks.filter(y=>y==='right').length/marks.length;
          state.accuracy = .8*state.accuracy+.2*(2*fraction-1);
          if (e.ms>0 && e.ms<180000) state.speed = .8*state.speed+.2*clamp(Math.log(e.ms/6000),-2,2);
          state.count++;
        }
      }
      if (e.w) encounter(e.w,t);
      if (e.sid && bank.sentences[e.sid]) {
        for (const tok of bank.sentences[e.sid].t) if (tok.k==='w' && tok.w!==e.w) encounter(tok.w,t);
      }
      if (e.rid && bank.passages?.has(e.rid)) for (const w of bank.passages.get(e.rid)) encounter(w,t);
      state.last = t;
    }

    function at(t = now, format) {
      const previous = sessions.get(device);
      const state = previous && t-previous.last <= BREAK && previous.launch===opened ? previous :
        {start:previous && previous.last>=opened && t-previous.last>BREAK ? t : opened, launch:opened, count:0,accuracy:0,speed:0};
      const sessionMs = Math.max(0,t-state.start);
      const tz = new Date(t).getTimezoneOffset();
      // The profile estimates knowledge. Competing models forecast performance
      // on a particular prompt, including temporary session and format effects.
      const cache = new WeakMap();
      function forecasts(w,d,pool,type = format || ({m:'vocabChoice',r:'vocabWord',l:'hskListen'})[d]) {
        const saved = cache.get(pool);
        if (saved && saved.type === type) return saved.means;
        const group = groups[d], trace = group.memories.get(w);
        const x = inputs(d,w,t,state,tz,sessionMs,type);
        const distributions = [pool.mass, faded(trace,t,pool,.35), faded(trace,t,pool,-.35),
          group.lex.distribution(x.lex,x.offset,x.chars),group.context.distribution(x.context,x.offset,x.chars)];
        const means = distributions.map(mean);
        cache.set(pool,{type,means});
        return means;
      }
      const fit = base.fit(bank,events,t);
      function performance(w,d,type) {
        const means = forecasts(w,d,fit.score(w,d),type);
        return means.reduce((p,m,i) => p+m*groups[d].weights[i],0);
      }
      function predict(e) {
        const skill = taskSkill(e), g = groups[skill], type = kind(e), kernel = kernelFor(e,skill,choices.kernel);
        const ws = targets(e);
        const p = names.map(()=>[]), lagMs = [], wordLagMs = [], pUnknown = [];
        for (const w of ws) {
          const counts = g.tasks.get(type) || [1,2];
          const pool = skill!=='other' && bank.entries.has(w)
            ? fit.score(w,skill) : posterior(counts[0]/counts[1],null,'m');
          const means = forecasts(w,skill,pool,type);
          for (let i=0;i<p.length;i++) p[i].push(round(kernel.guess+(1-kernel.guess-kernel.slip)*means[i]));
          if (kernel.idk) {
            for (const m of means) pUnknown.push(round((1-m)*(1-kernel.guess)*kernel.unfamiliar + m*kernel.slip*kernel.familiar));
          }
          lagMs.push(elapsed(t,g.memories.get(w)?.last));
          wordLagMs.push(elapsed(t,tested.get(w)));
        }
        const weights = g.weights.slice(0,-1).map(round);
        weights.push(round(1-sum(weights)));
        return { version:VERSION, skill, at:t, opened, sessionMs, sinceOpenMs:Math.max(0,t-opened),
          lagMs, wordLagMs, weights, p, ...(kernel.idk ? { pUnknown } : { abstain:round(g.unknown/(g.unknown+g.wrong)) }) };
      }
      return { ...fit, groups, predict, performance, sessionMs, at:t };
    }
    return { at, groups };
  }

  const api = { train, names, stamp, surprise, outcomes, taskSkill, version:VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuForecast = api;
})(globalThis);
