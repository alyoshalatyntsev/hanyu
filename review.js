// Scheduling for retention. The projections below use disposable cards, never the practice cards.
(function (root) {
  'use strict';
  const F = typeof module !== 'undefined' && module.exports ? require('./vendor/ts-fsrs.umd.js') : root.FSRS;
  const DAY = 86400000, WEEK = 7, MINUTE = 60000;
  const scheduler = F.fsrs(F.generatorParameters({ request_retention:.85, enable_fuzz:false, enable_short_term:false }));
  const { Good, Again } = F.Rating;

  // Use Hanyu's 4 am day boundary. The weakest grade for a day takes precedence
  // so rapid retries cannot build artificial long-term stability.
  const day = (t,tz) => Math.floor((t - (240 + tz) * MINUTE) / DAY);
  function projections(now) {
    const today = day(now, new Date(now).getTimezoneOffset());
    const date = new Date(today * DAY), horizon = new Date((today + WEEK) * DAY);
    const later = c => scheduler.get_retrievability(c, horizon, false);
    const cache = new Map();
    return attempts => {
      const days = new Map();
      for (const [t,tz,grade] of attempts) {
        const d = Math.min(today, day(t,tz));
        days.set(d, Math.min(grade,days.get(d) ?? Good));
      }
      // Many words have exactly the same history, especially after a long quiz.
      const key = [...days].join('/');
      if (cache.has(key)) return cache.get(key);
      let card = F.createEmptyCard(date);
      for (const [d,grade] of days) card = scheduler.next(card,new Date(d * DAY),grade).card;
      const after = grade => later(scheduler.next(card,date,grade).card);
      const result = {
        // With no same-skill history only the feedback term is estimated.
        retrieval: days.size ? Math.max(0,after(Good)-later(card)) : 0,
        feedback: after(Again),
        due: days.size > 0 && card.due <= date
      };
      cache.set(key,result);
      return result;
    };
  }

  const wordType = { m:'vocabChoice', r:'vocabWord', l:'hskListen' };
  // A 15-character translation is the reference task. Reserve a quarter of
  // its duration for fixed costs such as revealing and checking the answer.
  const lengthFactor = length => (length+5)/20;
  function pace(events, skill) {
    const word = [], sentence = [], undone = new Set();
    // Estimate typical times from completed single prompts only. Earlier
    // vocabulary batches recorded one shared time for a whole page.
    for (let i=events.length-1;i>=0;i--) {
      const e = events[i];
      if (e.k==='reset') break;
      if (e.k==='undo') undone.add(e.ref);
      if (e.k!=='ans' || e.verdict==='unchecked' || undone.has(e.id) || e.hsk?.interrupted) continue;
      const translation = e.type==='hskSentence';
      if (translation ? e.skill!==skill : e.type!==wordType[skill]) continue;
      if (!e.hsk && e.type!=='vocabChoice') continue;
      const samples = translation ? sentence : word;
      if (samples.length>=50) continue;
      // The old ms field for self-graded tasks ends at reveal.
      const ms = e.hsk?.elapsedMs ?? (translation || e.type==='hskListen'
        ? Date.parse(e.t)-e.forecast?.at : e.ms);
      if (!(ms>=400 && ms<180000)) continue;
      const factor = translation ? lengthFactor(e.hsk.length || 15) : 1;
      samples.push(Math.log(ms/1000/factor));
      if (word.length===50 && sentence.length===50) break;
    }
    // Normal model of log durations. A factor of two is one standard
    // deviation for both the starting estimate and an observation.
    function estimate(logTimes, initial) {
      const n = logTimes.length, sum = logTimes.reduce((a,b)=>a+b,Math.log(initial));
      return { seconds:Math.exp(sum/(n+1)), sd:Math.LN2/Math.sqrt(n+1), n };
    }
    const start = skill==='m' ? 4 : 6;
    return { word:estimate(word,start), sentence:estimate(sentence,2.5*start) };
  }

  function plan(bank, model, skill, records = {}, events = []) {
    const now = model.at, project = projections(now), times = pace(events,skill);
    const single = new Map(), embedded = new Map();
    function target(w, context) {
      const scores = context ? embedded : single;
      if (scores.has(w)) return scores.get(w);
      const x = bank.entries.get(w), record = records[w], g = model.groups;
      const trace = g[skill].memories.get(w);
      const personal = record?.want > 0 || bank.lessons.get(w) <= now;
      const studied = !!(g.m.memories.has(w) || g.r.memories.has(w) || g.l.memories.has(w)
        || record?.started || record?.intro || record?.parts?.m?.wrong || record?.mark === 'unknown');
      const p = model.performance(w,skill,context ? 'hskSentence' : wordType[skill]);
      const { retrieval, feedback, due } = project(trace?.attempts || []);
      const lapse = trace && trace.lastMark !== 'right';
      const gap = trace ? now - trace.last : Infinity;
      // A missed item can return after a few minutes. Give successful retrievals
      // more space and let a run of failures cool off before asking yet again.
      const interval = lapse ? 10 * MINUTE : trace?.assisted ? 3 * 60 * MINUTE : DAY;
      const ready = Math.max(0,Math.min(1,gap/interval));
      const failures = trace?.attempts.filter(([t,,grade]) => grade === Again && now-t < 30*MINUTE).length || 0;
      // Expected extra recall in one week. On a miss, assume that checking the
      // answer teaches it half the time. This is a planning assumption, not a grade.
      const lift = p*retrieval + (1-p)*.5*feedback;
      const usage = .7 + .6/(1+x.i/750);
      const relevance = (personal ? 1.6 : 1) * usage;
      const focus = trace ? 1 : studied ? .65 : personal ? .35 : .04;
      const benefit = record?.mark === 'easy' ? 0
        : lift * relevance * focus * ready / (1 + Math.max(0,failures-1));
      const reason = lapse ? trace.lastMark : trace?.assisted ? 'assisted' : due ? 'due'
        : personal ? 'personal' : studied ? 'studied' : 'usage';
      const seconds = times.word.seconds;
      const result = { priority:60*benefit/seconds, benefit, seconds, reason, p };
      scores.set(w,result);
      return result;
    }
    const word = w => target(w,false);
    function sentence(ws, length=15, resting) {
      const terms = [...new Set(ws)], targets = terms.map(w=>target(w,true));
      const known = targets.reduce((n,x) => n+x.p,0);
      let benefit = 0, high = -1, reason;
      for (let i=0;i<terms.length;i++) {
        if (resting?.has(terms[i])) continue;
        const x = targets[i];
        // A target can be practised when the rest of the sentence is
        // understandable. Estimate that by the familiar fraction of context.
        const context = terms.length>1 ? (known-x.p)/(terms.length-1) : 1;
        const contribution = x.benefit*context;
        benefit += contribution;
        if (contribution>high) { high = contribution; reason = x.reason; }
      }
      const seconds = times.sentence.seconds*lengthFactor(length);
      return { priority:60*benefit/seconds, benefit, seconds, reason };
    }

    function auto(allowed,retired,recent=[],skipped=[],z) {
      const resting = new Set(recent.slice(-8));
      const rank = (ws,len) => sentence(ws,len,resting);
      const one = model.bestWord(skill,allowed,recent,{word});
      const many = model.bestSentence(skill,w=>w!==recent.at(-1) && allowed(w),
        retired,skipped,null,{sentence:rank});
      if (!one && !many) return null;
      const a = one && word(one.w), b = many && rank(many.ws,many.length);
      // Thompson sampling over the two typical durations. Only their
      // log ratio matters. One draw compares all candidates fairly and
      // becomes less variable as both formats collect observations.
      let ratio;
      if (a && b) {
        z ??= Math.sqrt(-2*Math.log(1-Math.random()))*Math.cos(2*Math.PI*Math.random());
        ratio = b.seconds/a.seconds * Math.exp(z*Math.hypot(times.word.sd,times.sentence.sd));
      }
      const useSentence = !a || (b && b.benefit>a.benefit*ratio);
      const item = useSentence ? many : one, score = useSentence ? b : a;
      const summary = (s,n) => s && ({ benefit:+s.benefit.toFixed(6), seconds:+s.seconds.toFixed(3), n });
      const comparison = { word:summary(a,times.word.n), sentence:summary(b,times.sentence.n),
        ratio:ratio==null ? null : +ratio.toFixed(6) };
      return { item, review:{ ...score, auto:comparison } };
    }
    return { word, sentence, auto };
  }
  const api = { plan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuReview = api;
})(globalThis);
