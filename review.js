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

  function plan(bank, model, skill, records = {}) {
    const now = model.at, project = projections(now), scores = new Map();
    function word(w) {
      if (scores.has(w)) return scores.get(w);
      const x = bank.entries.get(w), record = records[w], g = model.groups;
      const trace = g[skill].memories.get(w);
      const personal = record?.want > 0 || bank.lessons.get(w) <= now;
      const studied = !!(g.m.memories.has(w) || g.r.memories.has(w) || g.l.memories.has(w)
        || record?.started || record?.intro || record?.parts?.m?.wrong || record?.mark === 'unknown');
      const p = model.performance(w,skill);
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
      const priority = record?.mark === 'easy' ? 0
        : lift * relevance * focus * ready / (1 + Math.max(0,failures-1));
      const reason = lapse ? trace.lastMark : trace?.assisted ? 'assisted' : due ? 'due'
        : personal ? 'personal' : studied ? 'studied' : 'usage';
      const result = { priority, reason, p };
      scores.set(w,result);
      return result;
    }
    function sentence(ws) {
      const targets = ws.map(word).sort((a,b) => b.priority-a.priority);
      // A useful sentence has a few valuable targets with enough familiar context.
      // Count distinct words once, with diminishing returns beyond the first target.
      const load = targets.reduce((n,x) => n + 1-x.p,0);
      const value = targets.reduce((s,x,i) => s + x.priority/(i+1),0);
      return { priority: value / (1 + (load/3)**2), reason: targets[0].reason };
    }
    return { word, sentence };
  }
  const api = { plan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HanyuReview = api;
})(globalThis);
