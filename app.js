(function () {
  'use strict';
  const D = window.DATA, F = window.FSRS, forecasts = window.HanyuForecast;
  const openedAt = Date.now();
  const RELEASE = 58;         // shown in the menu; goes up with the cache name in sw.js
  const SENT_REST = 20 * 3600000;      // a sentence is not shown again within this time
  const TARGET_R = 0.85;      // aim to remember about 85% at the moment of review
  const DUE_THRESHOLD = 15;   // nothing new while this many parts are below target
  const YOUNG_CAP = 40;       // at most this many words being learned and not yet consolidated
  const SORT_BATCH = 40;
  const KEY = 'hanyu-v2';
  const fsrs = F.fsrs(F.generatorParameters({ request_retention: TARGET_R, enable_fuzz: false, enable_short_term: false }));
  const TASKNAME = { gap: 'gap with choices', read: 'pinyin and meaning', retype: 'read, hide, retype', tiles: 'tiles', tilesType: 'typed tiles', typedGap: 'typed gap',
    meaningToWord: 'type the word', typeBack: 'type back', vocabMean: 'vocab test: write the English', vocabWord: 'vocab test: write the word',
    vocabChoice: 'vocab test: choose the English', hskListen: 'Mandarin listening', hskSentence: 'sentence translation' };
  const PARTS = { m: 'meaning', s: 'syllables', t: 'tones', r: 'recall', u: 'use' };

  const words = D.words, S = D.sentences, byWord = {};
  words.forEach((w, i) => { byWord[w.w] = w; w.i = i; });
  const lessonWords = new Map((D.lessonVocab || []).filter(entry => byWord[entry.w]).map(entry => [entry.w, entry]));
  const latestLesson = Math.max(0, ...[...lessonWords.values()].map(entry => Date.parse(entry.date)));
  const targets = words.filter(w => w.lv === D.level);
  // order for finding out and teaching: level-4 words that have sentences first, each group in the list's frequency order
  const order = targets.filter(w => w.s.length).concat(targets.filter(w => !w.s.length));
  order.forEach((w, i) => { w.rank = i; });
  const rankOf = w => (byWord[w] && byWord[w].rank != null) ? byWord[w].rank : 100000 + (byWord[w] ? byWord[w].i : 0);

  // ---------- what is saved ----------
  // `st` is where this device is in the stream. `events` is the record of everything done, on any device.
  // Events live in the browser's database; a small tail in localStorage covers the moment between an answer
  // and its write, so closing the page loses nothing.
  let st = load();
  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(KEY)); } catch (e) { /* start fresh */ }
    s = Object.assign({ counter: 0, retry: [], recent: [], turn: 0, glosses: false, seq: 0 }, s || {});
    s.sync = Object.assign({ seen: {}, pushed: {} }, s.sync || {});
    if (!s.dev) s.dev = Math.random().toString(36).slice(2, 8);       // this device's name in the shared record
    return s;
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(st)); }
    catch (e) { toast('Could not save practice settings on this device.'); }
  }
  let events = [];
  const TAIL = 'hanyu-tail';
  let tail = [];
  try { tail = JSON.parse(localStorage.getItem(TAIL)) || []; } catch (e) { tail = []; }
  const saveTail = () => {
    try { localStorage.setItem(TAIL, JSON.stringify(tail)); return true; }
    catch (e) { return false; }
  };
  const byTime = (a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  let dbp = null;
  function db() {
    return dbp || (dbp = new Promise((res, rej) => {
      const o = indexedDB.open('hanyu-log', 1);
      o.onupgradeneeded = () => o.result.createObjectStore('ev', { keyPath: 'id' });
      o.onerror = () => rej(o.error);
      o.onsuccess = () => res(o.result);
    }));
  }
  function dbPut(list) {
    return db().then(d => new Promise((res, rej) => {
      const tx = d.transaction('ev', 'readwrite'), os = tx.objectStore('ev');
      list.forEach(e => os.put(e));
      tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error);
    }));
  }
  function dbAll() {
    return db().then(d => new Promise((res, rej) => {
      const q = d.transaction('ev', 'readonly').objectStore('ev').getAll();
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    }));
  }
  function persist(list) {     // whatever the database has not confirmed stays in the tail
    const ids = new Set(list.map(e => e.id));
    list.forEach(e => { if (!tail.some(x => x.id === e.id)) tail.push(e); });
    const backedUp = saveTail();
    return dbPut(list).then(() => {
      tail = tail.filter(e => !ids.has(e.id)); saveTail();
      return true;
    }).catch(() => backedUp);
  }
  async function loadEvents() {
    let stored = [];
    try { stored = await dbAll(); } catch (e) { stored = []; }
    // If the database was cleared or unavailable, merge the remote logs before any upload.
    if (!stored.length) { st.sync.seen = {}; st.sync.pushed = {}; }
    const have = new Set(stored.map(e => e.id)), extra = [];
    (st.events || []).forEach((e, i) => { if (!e.id) e.id = st.dev + '-m' + i; });       // from the release that kept events in localStorage
    (st.events || []).concat(tail).forEach(e => { if (!have.has(e.id)) { have.add(e.id); extra.push(e); } });
    events = stored.concat(extra).sort(byTime);
    if (extra.length) await persist(extra);
    if (st.events) { delete st.events; save(); }
  }

  // ---------- the picture of what you know: always rebuilt from the events ----------
  let K;
  function rec(w) {
    return K.w[w] || (K.w[w] = { mark: null, want: 0, drop: false, parts: {}, intro: 0, stage: 'none', knows: false, diag: null,
      act: 0, lastSent: null, senses: {}, cyc: {} });
  }
  function prior(days, time) {   // a part you said you know: held firmly, no test behind it
    const c = F.createEmptyCard(time);
    Object.assign(c, { state: 2, stability: days, difficulty: 4, reps: 1, last_review: time, scheduled_days: Math.round(days / 2),
      due: new Date(+time + days * 43200000) });
    return { card: c, right: 0, wrong: 0, src: 'said' };
  }
  // Each kind of question: the part of the word it tests, the chance of a lucky right answer, and a starting difficulty
  // (which then adjusts to your own results).
  const TASK = {
    gap: { part: 'm', g: 0.25, d: -1.0 }, read: { part: 'm', g: 0.25, d: -1.0 },
    retype: { part: 'u', g: 0, d: -1.0 }, tiles: { part: 'u', g: 0, d: -0.3 },
    vocabMean: { part: 'm', g: 0, d: -0.3 }, vocabWord: { part: 'r', g: 0, d: 0.6 },      // the vocab test: Chinese to English, English to Chinese
    vocabChoice: { part: 'm', g: 0.10, d: -1.0 },
    tilesType: { part: 'r', g: 0, d: 0.0 }, typedGap: { part: 'r', g: 0, d: 0.4 }, meaningToWord: { part: 'r', g: 0, d: 0.6 }, typeBack: { part: 'r', g: 0, d: 1.0 },
  };
  const blank = () => ({ w: {}, sent: {}, translated: {}, retired: {}, sorted: {}, imported: {}, nAns: 0, ms: {}, read: {},
    d: Object.fromEntries(Object.keys(TASK).map(t => [t, TASK[t].d])) });
  // The scheduler counts days by the UTC calendar. Times are shifted so that its day turns over at 4 am local time
  // (tz = minutes behind UTC where the event happened; older events have none and are taken as China time).
  const schedTime = (iso, tz) => new Date(+new Date(iso) - ((tz == null ? -480 : tz) + 240) * 60000);
  function apply(ev) {      // (an answer marked "basically right" is replayed as a right one)
    const time = schedTime(ev.t, ev.tz);
    if (ev.k === 'reset') { K = blank(); return; }       // start again from nothing; what came before stays in the record
    if (ev.k === 'device') { devices[ev.dev || ev.id.split('-')[0]] = ev.info; return; }
    if (ev.k === 'sorted') { ev.ws.forEach(w => { K.sorted[w] = true; }); return; }
    if (ev.k === 'read') {         // an exam item: only whether it has been done, how it went and when
      const x = K.read[ev.rid] || (K.read[ev.rid] = { n: 0, right: 0, wrong: 0 });
      const ok = ev.ok || okayRefs.has(ev.id);      // ("I was right" counts too)
      x.n++; if (ok) x.right++; else x.wrong++;
      x.last = !!ok; x.t = +new Date(ev.t);
      return;
    }
    if (ev.k === 'flag' && ev.rid) { if (ev.flag === 'bad item' || ev.flag === 'dont care') { if (ev.on) K.retired['r:' + ev.rid] = true; else delete K.retired['r:' + ev.rid]; } return; }
    if (ev.k === 'flag') { if ((ev.flag === 'bad sentence' || (ev.type === 'hskSentence' && ev.flag === 'bad item')) && ev.sid) { if (ev.on) K.retired[ev.sid] = true; else delete K.retired[ev.sid]; } return; }
    // Audio and self-checked sentences have their own likelihoods in the vocabulary model.
    if (ev.k === 'ans' && (ev.type === 'hskListen' || ev.type === 'hskSentence')) {
      if (ev.sid != null) K.translated[ev.sid] = Date.parse(ev.t);
      K.nAns++;
      return;
    }
    if (!ev.w) return;
    const r = rec(ev.w);
    if (ev.k === 'mark') {
      if (ev.src === 'import') K.imported[ev.imp || (ev.v + ':' + ev.w)] = true;      // (events before 15 October carry no imp)
      if (ev.v === 'easy' || ev.v === 'unknown') r.markEv = ev.id;
      if (ev.v === 'easy') {
        if (r.mark === 'easy') return;       // already so (the same mark can arrive twice, from two devices)
        r.mark = 'easy'; r.stage = 'none'; r.diag = null; r.left = true; r.before = true;
        ['m', 's', 'r', 'u'].forEach(p => { r.parts[p] = prior(365, time); });
        r.parts.t = prior(15, time);       // tones are the part people are least aware of not knowing: checked after about a month
      } else if (ev.v === 'unknown') {
        if (r.mark === 'unknown' && r.stage === 'wait') return;
        r.mark = 'unknown'; r.parts = {}; r.stage = 'wait'; r.knows = false; r.intro = 0; r.diag = null; r.left = false; r.before = false; r.rr = []; r.started = false;
      } else if (ev.v === 'clear') {
        if (r.mark === 'easy') Object.keys(r.parts).forEach(p => { if (r.parts[p].src === 'said') delete r.parts[p]; });
        if (r.mark === 'unknown' && r.stage === 'wait') r.stage = 'none';
        r.mark = null;
      } else if (ev.v === 'want') r.want = 1;
      else if (ev.v === 'nowant') r.want = -1;
      else if (ev.v === 'unwant') r.want = 0;
      else if (ev.v === 'drop') r.drop = true;
      else if (ev.v === 'undrop') r.drop = false;
      return;
    }
    if (ev.k === 'look') {          // you clicked the word to see what it is: counted as not knowing its meaning
      if (!ev.noted || !byWord[ev.w]) return;
      if (r.mark === 'easy') r.mark = null;
      const part = r.parts.m || (r.parts.m = { card: F.createEmptyCard(time), right: 0, wrong: 0, src: null });
      part.card = fsrs.next(part.card, time, F.Rating.Again).card; part.wrong++; part.last = false; part.src = 'tested';
      return;
    }
    if (ev.k === 'intro' || ev.k === 'start') {
      r.stage = 'active'; r.act = +time; r.started = true;
      if (ev.k === 'intro') r.intro = +time;
      return;
    }
    if (ev.k !== 'ans') return;
    const okay = okayRefs.get(ev.id);      // "Basically right": counted as the right answer it would have been
    if (okay) ev = { ...ev, res: okay.res, verdict: 'right', idk: false, sres: ev.sid ? 'good' : ev.sres };
    const res = ev.res || {};
    const gradedLesson = lessonWords.has(ev.w) && Object.values(res).some(o => typeof o.ok === 'boolean' && o.how !== 'implied');
    const answeredAt = +new Date(ev.t);
    K.nAns++;
    // slow for you: more than three times your usual time for this kind of question (and not a long pause away from it)
    const times = K.ms[ev.type] || (K.ms[ev.type] = []);
    const usual = times.length >= 15 ? times.slice().sort((a, b) => a - b)[times.length >> 1] : 0;
    const slow = usual > 0 && ev.ms > 3 * usual && ev.ms < 180000;
    if (ev.verdict === 'right' && ev.ms < 180000) { times.push(ev.ms); if (times.length > 50) times.shift(); }
    const day = Math.floor(+time / 86400000);
    Object.keys(res).forEach(p => {
      const o = res[p];
      let part = r.parts[p];
      if (o.how === 'implied' && part && part.src === 'said') return;       // typing a word right renews its meaning too
      if (!part) part = r.parts[p] = { card: F.createEmptyCard(time), right: 0, wrong: 0, src: null };
      const first = part.right + part.wrong === 0 && part.src !== 'said';
      // right = Good, wrong = Again. Easy only for typing a word never taught here (you knew it already), and for the meaning
      // that implies. Hard for a right answer that was slow for you.
      const rating = !o.ok ? F.Rating.Again : (ev.hard || hardRefs.has(ev.id)) ? F.Rating.Hard : (first && ev.prior && (p === 'r' || o.how === 'implied')) ? F.Rating.Easy
        : (slow && o.how === 'typed') ? F.Rating.Hard : F.Rating.Good;
      // What does not change the memory state: a second answer on the same day (unless a right has turned wrong), and
      // a right pick from four on a part that was not slipping (it may be a guess, and proves little).
      const sameDay = part.day === day && !(part.last === true && !o.ok);
      const idlePick = o.ok && o.how === 'choice' && !first && part.card.state !== 0 && fsrs.get_retrievability(part.card, time, false) >= TARGET_R;
      if (!sameDay && !idlePick) { part.card = fsrs.next(part.card, time, rating).card; part.day = day; }
      if (o.ok) part.right++; else part.wrong++;
      part.last = o.ok;
      part.src = o.how === 'implied' ? 'implied' : 'tested';
      // Keep the last graded card available even if a later lookup or mark
      // changes the scheduler's current card for this part.
      if (gradedLesson && typeof o.ok === 'boolean') {
        (r.lessonTests ||= {})[p] = { ...part, card: { ...part.card }, answeredAt };
      }
    });
    // In play, and out of it. A word leaves play when you have typed it right twice in a sitting, at least eight
    // questions apart (once, if you typed it right before it was ever taught). It is "known" when typed right on a
    // second day. Missing its recall puts it back in play.
    r.started = true; r.lastAns = +time; r.lastN = K.nAns; r.lastOk = ev.verdict === 'right';
    if (ev.type === 'vocabMean' || ev.type === 'vocabWord' || ev.type === 'vocabChoice') {
      r.vt = answeredAt;
      if (lessonWords.has(ev.w)) r.lessonQuizMiss = gradedLesson && Object.values(res).some(o => o.ok === false);
    }
    if (res.r && res.r.how === 'typed') {
      if (res.r.ok) {
        r.rr = (r.rr || []).concat([{ n: K.nAns, d: day }]);
        if (ev.prior) r.before = true;
        if (r.before || r.rr.some(x => K.nAns - x.n >= 8)) r.left = true;
      } else { r.rr = []; r.left = false; r.before = false; }
    }
    // how hard each kind of question is for you: nudged by how answers turn out against what was expected
    if (ev.p != null && K.d[ev.type] != null && (ev.verdict === 'right' || ev.verdict === 'wrong') && !ev.idk)
      K.d[ev.type] += 0.15 * (ev.p - (ev.verdict === 'right' ? 1 : 0));
    const bad = p => res[p] && !res[p].ok;
    if (r.mark === 'easy' && (bad('m') || bad('r'))) r.mark = null;
    if (r.mark === 'unknown' && res.m && res.m.ok) r.mark = null;
    if (ev.reason === 'follow') { r.knows = !!(res.m && res.m.ok); r.stage = 'wait'; r.diag = 'done'; r.intro = 0; r.waitT = +time; }
    else if (ev.reason === 'findout' && res.r) r.diag = bad('r') ? 'recallFailed' : 'known';      // older events found out by typing first
    else if (ev.reason === 'findout' && (res.m || ev.idk)) {          // first met in a sentence and not known: show its card before asking again
      if (bad('m') || ev.idk) { r.stage = 'wait'; r.knows = false; r.intro = 0; r.diag = 'done'; r.waitT = +time; }
      else r.diag = 'recognised';
    } else if (ev.reason === 'probe' && res.r) {          // recognised; can it also be typed? If not, learn that, skipping the card
      if (bad('r')) { r.stage = 'wait'; r.knows = true; r.diag = 'done'; r.waitT = +time; }
      else r.diag = 'known';
    }
    else if (r.stage === 'none' && bad('r')) r.diag = 'recallFailed';
    else if (ev.idk && bad('m')) { r.stage = 'wait'; r.knows = false; r.intro = 0; r.waitT = +time; }   // "I don't know" what it means: teach it again
    if (ev.sid) {
      const sr = K.sent[ev.sid] || (K.sent[ev.sid] = { card: F.createEmptyCard(time), right: 0, wrong: 0, seen: 0 });
      sr.seen++; sr.at = K.nAns; sr.t = +new Date(ev.t);
      if (ev.sres) {
        sr.card = fsrs.next(sr.card, time, { good: F.Rating.Good, hard: F.Rating.Hard, again: F.Rating.Again }[ev.sres]).card;
        if (ev.sres === 'again') sr.wrong++; else sr.right++;
      }
      r.lastSent = ev.sid;
    }
    if (ev.sense >= 0) {       // each meaning of a word keeps its own count
      const u = r.senses[ev.sense] || (r.senses[ev.sense] = { right: 0, wrong: 0 });
      if (ev.verdict === 'right') u.right++; else if (ev.verdict === 'wrong') u.wrong++;
    }
    if (ev.part) r.cyc[ev.part] = (r.cyc[ev.part] || 0) + 1;     // how many times each kind of step has been done, to rotate tasks
  }
  let devices = {};      // device name -> what kind of device it said it was
  let hardRefs = new Set(), okayRefs = new Map();
  // One catalogue per page and one fit per history revision. Freeze probabilities when
  // a prompt is shown, before hints, corrections, other tabs' answers or a batch grade.
  let bank, trained;
  function studyBank() {
    if (!bank) {
      const list = words.filter(x => !x.extra && x.lv <= (D.dataLevel || 6));
      list.sort((a, b) => (b.usage || 0) - (a.usage || 0) || a.lv - b.lv || a.i - b.i);
      bank = window.HanyuModel.catalog(list, S, D.level, D);
      bank.list = list;
    }
    return bank;
  }
  function predictors() {
    return trained || (trained = forecasts.train(studyBank(), events, Date.now(), st.dev, openedAt));
  }
  function anticipate(task) {
    if (task.forecast) return;
    const t = task.started;
    if (task.type === 'reading') {
      const passages = predictors().at(t, 'passage');
      task.forecast = passages.predict({ k: 'read', rid: task.item.id });
      if (task.parts?.qs) task.questions = task.parts.qs.map(q => passages.predict({ k: 'read', rid:q.id }));
      const ws = task.ws || task.parts?.ws;
      if (ws?.length) {
        const gaps = predictors().at(t, 'gap');
        task.gaps = new Map(ws.map(w => [w, gaps.predict({ w, type: 'gap' })]));
      }
      if (task.parts?.tw) task.typed = predictors().at(t,'typedGap').predict({ w: task.parts.tw, type: 'typedGap' });
    } else task.forecast = predictors().at(t, task.type).predict({ w: task.word, type: task.type, check: task.check });
  }
  function rebuild() {
    trained = null;
    K = blank(); devices = {};
    const undone = new Set(events.filter(e => e.k === 'undo').map(e => e.ref));
    hardRefs = new Set(events.filter(e => e.k === 'hard' && !undone.has(e.id)).map(e => e.ref));      // right answers you said were hard
    okayRefs = new Map(events.filter(e => e.k === 'okay' && !undone.has(e.id)).map(e => [e.ref, e]));     // answers you said were basically right
    events.forEach(e => { if (!undone.has(e.id)) apply(e); });
    if (idle === 'lessons') refreshLessonScores();
    if (hsk) hsk.model = null;
    if (idle === 'hsk') refreshHskScores();
    hsk?.last?.refresh?.();
  }
  // Practice and /vocab/ can be open in separate tabs with the same device and sequence number.
  const logSession = Math.random().toString(36).slice(2, 11);
  function log(ev) {
    ev.t = new Date().toISOString(); ev.id = st.dev + '-' + (++st.seq) + '-' + logSession; ev.dev = st.dev; ev.tz = new Date().getTimezoneOffset();
    if (ev.k === 'ans' || ev.k === 'read') {
      const f = ev.forecast || (ev.hsk && current?.forecast);
      if (f) ev.forecast = forecasts.stamp(f, ev);
      if (ev.type !== 'hskSentence') ev.outcome = forecasts.outcomes(ev)[0];
    }
    events.push(ev); apply(ev); save();
    trained = null;
    if (idle === 'lessons' && ev.k === 'mark') refreshLessonScores();
    if (hsk && ['ans', 'mark', 'look'].includes(ev.k)) hsk.model = null;
    if (idle === 'hsk' && ev.k === 'mark') refreshHskScores();
    persist([ev]).then(saved => {
      if (hsk?.receipt?.id === ev.id) {
        hsk.receipt.local = saved;
        updateHskReceipt();
      } else if (!saved) toast('Could not save this action on the device.');
    });
    syncSoon();
    return ev;
  }
  // lists you gave me, built into the data file: applied once, as marks
  function applyImports() {
    if (localStorage.getItem('hanyu-test-noimport')) return;       // the tests start from nothing
    (D.marks || []).forEach(m => { const id = m.v + ':' + m.w; if (!K.imported[id]) log({ k: 'mark', w: m.w, v: m.v, src: 'import', imp: id }); });
  }

  // ---------- sync: each device writes only its own files in the private repository and reads the others' ----------
  const H = window.HANYU || {};
  const canSync = () => !!(!H.local && H.token && H.token());
  let syncing = null, syncTimer = null;
  async function gh(method, path, opt) {
    opt = opt || {};
    const headers = { Authorization: 'Bearer ' + H.token(), Accept: opt.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
    if (opt.body) headers['Content-Type'] = 'application/json';
    const r = await fetch('https://api.github.com/repos/' + H.repo + '/' + path,
      { method, headers, cache: 'no-store', body: opt.body ? JSON.stringify(opt.body) : undefined });
    if (!r.ok) { const e = new Error('GitHub ' + r.status); e.status = r.status; throw e; }
    return opt.raw ? r.text() : r.json();
  }
  function b64(text) {
    const bytes = new TextEncoder().encode(text);
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  const encPath = p => p.split('/').map(encodeURIComponent).join('/');
  let onMerged = () => {};
  function sync() {
    if (!canSync()) return Promise.resolve(false);
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const tree = await gh('GET', 'git/trees/main?recursive=1');
        const remote = {};
        tree.tree.forEach(f => { if (f.type === 'blob' && /^log\/[^/]+\/[\d-]+\.jsonl$/.test(f.path)) remote[f.path] = f.sha; });
        // read files that changed since last time
        const have = new Set(events.map(e => e.id)), fresh = [], seen = {};
        for (const path of Object.keys(remote)) {
          if (st.sync.seen[path] === remote[path]) continue;
          const text = await gh('GET', 'contents/' + encPath(path), { raw: true });
          text.split('\n').forEach(line => {
            if (!line.trim()) return;
            try { const e = JSON.parse(line); if (e.id && e.t && !have.has(e.id)) { have.add(e.id); fresh.push(e); } } catch (x) { /* skip a damaged line */ }
          });
          seen[path] = remote[path];
        }
        if (fresh.length) {
          events = events.concat(fresh).sort(byTime);
          if (await persist(fresh)) Object.assign(st.sync.seen, seen);
          else toast('Could not save downloaded history on this device.');
          rebuild();
          onMerged();
        } else Object.assign(st.sync.seen, seen);
        // write this device's own events, one file per month
        const mine = {};
        events.forEach(e => { if (e.id.startsWith(st.dev + '-')) (mine[e.t.slice(0, 7)] = mine[e.t.slice(0, 7)] || []).push(e); });
        for (const month of Object.keys(mine)) {
          if (st.sync.pushed[month] === mine[month].length) continue;
          const path = 'log/' + st.dev + '/' + month + '.jsonl';
          const body = { message: 'sync ' + st.dev, branch: 'main', content: b64(mine[month].map(e => JSON.stringify(e)).join('\n') + '\n') };
          if (remote[path]) body.sha = remote[path];
          const out = await gh('PUT', 'contents/' + encPath(path), { body });
          st.sync.seen[path] = out.content.sha;
          st.sync.pushed[month] = mine[month].length;
          if (hsk?.receipt && mine[month].some(e => e.id === hsk.receipt.id)) {
            hsk.receipt.synced = true;
            updateHskReceipt();
          }
        }
        st.sync.devices = new Set(Object.keys(remote).map(p => p.split('/')[1]).concat(Object.keys(mine).length ? [st.dev] : [])).size;
        st.sync.last = new Date().toISOString(); st.sync.err = null;
        return true;
      } catch (e) {
        st.sync.err = e.status === 401 ? 'the token was refused' : e.status === 403 || e.status === 404 ? 'the token cannot write to the data repository'
          : e.status ? 'GitHub answered ' + e.status : 'no connection';
        return false;
      } finally { syncing = null; save(); }
    })();
    return syncing;
  }
  // Keep the first deadline even if new answers arrive every few seconds.
  function syncSoon() {
    if (!canSync() || syncTimer) return;
    syncTimer = setTimeout(() => { syncTimer = null; sync(); }, 20000);
  }
  if (canSync()) {
    setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 300000);
    document.addEventListener('visibilitychange', () => { sync(); });
    window.addEventListener('online', () => { sync(); });
  }

  // ---------- reading the picture ----------
  function retr(part, now) {
    if (!part) return null;
    if (part.card.state === 0) return 0;
    const v = fsrs.get_retrievability(part.card, schedTime(now.toISOString(), now.getTimezoneOffset()), false);
    return typeof v === 'number' ? v : 0;
  }
  const tested = part => !!part && part.right + part.wrong > 0;
  const ratedR = (part, now) => part.last === false ? 0.3 : retr(part, now);
  const sentsOf = w => (byWord[w] ? byWord[w].s : []).filter(x => !K.retired[x[0]]);
  // ---------- words outside the HSK lists (通往): one you click, or mark, becomes a word of your own ----------
  // Its pinyin and meaning come from the dictionary entry the app already has for it (on the sentence's tile, or for
  // the exam items). Its sentences are the app's sentences that contain it, if any; with none, it is asked from its
  // meaning (type the word).
  function extraInfo(w) {
    if ((D.gloss || {})[w]) return { p: D.gloss[w][0], g: D.gloss[w][1] };
    for (const sid in S) { const t = S[sid].t.find(x => x.w === w && x.p); if (t) return { p: t.p, g: t.g }; }
    return null;
  }
  function addExtra(w, info) {
    if (byWord[w] || !info || !info.p || !/[一-鿿]/.test(w)) return byWord[w] || null;
    const items = String(info.g || '').split(/;\s*/).filter(Boolean);
    const s = [];
    for (const sid in S) { if (s.length >= 12) break; if (S[sid].t.some(t => t.w === w)) s.push([S[sid].id, -1]); }
    const word = { w, lv: 7, extra: true, p: [info.p], n: [], def: info.g || '', short: items.slice(0, 2).join('; ') || info.g || '', items: items.length ? items : [info.g || ''], pos: '', s, i: words.length };
    words.push(word); byWord[w] = word;
    return word;
  }
  function consolidated(r) { return ['m', 'r'].every(p => r.parts[p] && r.parts[p].right > 0 && r.parts[p].card.stability >= 4); }
  function status(w) {
    const r = K.w[w], word = byWord[w];
    if (r && r.drop) return 'drop';
    if (r && r.mark === 'easy') return 'easy';
    if (r && r.stage === 'wait') return 'wait';
    if (r && (r.started || r.stage === 'active')) {
      if (!r.left) return 'learning';
      return (r.before || new Set((r.rr || []).map(x => x.d)).size >= 2) ? 'known' : 'resting';      // resting: out of play, to be typed again another day
    }
    return !word || word.lv < D.level ? 'assumed' : word.lv === D.level ? 'untouched' : 'beyond';       // beyond: above the level being worked on; in the data, not active until you ask
  }
  // the chance that a part of a word is there right now
  function partR(w, p, now) {
    const r = K.w[w] || { parts: {} }, part = r.parts[p];
    if (!part) return p === 'm' ? (r.intro ? 0.5 : 0.3) : 0.7 * partR(w, 'm', now);       // no evidence yet
    return ratedR(part, now);
  }
  // the chance of a right answer to a kind of question about a word
  function pRight(w, t, now) {
    const R = Math.min(0.95, Math.max(0.05, partR(w, TASK[t].part, now)));
    return TASK[t].g + (1 - TASK[t].g) / (1 + Math.exp(K.d[t] - Math.log(R / (1 - R))));
  }
  const weakPart = (w, p, now) => partR(w, p, now) < TARGET_R && !(p === 'm' && partR(w, 'r', now) >= TARGET_R);      // meaning is not slipping while recall holds

  // ---------- small helpers ----------
  const $ = id => document.getElementById(id);
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const k in (props || {})) {
      if (k === 'class') n.className = props[k];
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), props[k]);
      else if (k === 'text') n.textContent = props[k];
      else n.setAttribute(k, props[k]);
    }
    kids.flat().forEach(c => { if (c != null) n.append(c); });
    return n;
  }
  const rand = n => Math.floor(Math.random() * n);
  function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  const normZh = s => s.replace(/[\s，。！？、；：“”‘’（）《》〈〉…—·,.!?;:"'()\[\]~～\-]/g, '');
  const normPin = s => s.toLowerCase().replace(/u:|ü/g, 'v').replace(/[\s'’·.…\-]/g, '').replace(/[05]/g, '');
  const letters = s => s.toLowerCase().replace(/u:|[üǖǘǚǜ]/g, 'v').normalize('NFD').replace(/[^a-z]/g, '');
  const toneDigits = s => s.replace(/[^0-5]/g, '').replace(/0/g, '5');
  const wordToks = s => s.t.filter(t => t.k !== 'p');
  const readings = w => byWord[w].p.join(' / ');
  function today() { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }

  // sentence for a word: one that shows a meaning you have succeeded with least, seen least, not the last one used
  function pickSent(w, opt) {
    opt = opt || {};
    // A sentence is shown at most once in twenty hours, whichever word it is for and whatever the question. (Before
    // 14 October a word with one or two sentences got the same one question after question.) Typing a sentence back
    // from memory therefore only happens on a later day.
    let c = sentsOf(w).filter(([id]) => Date.now() - Math.max(K.sent[id]?.t || 0, K.translated[id] || 0) > SENT_REST);
    if (opt.seenOnly) c = c.filter(x => K.sent[x[0]] && K.sent[x[0]].seen);      // met before
    if (opt.needHit) c = c.filter(x => x[1] >= 0);
    if (opt.short) c = c.filter(x => !S[x[0]].long);      // longer sentences are for reading and gaps, not for tiles or retyping
    // Since 21 October tiles only use the grammar examples graded by HSK level: Tatoeba and TED sentences can be put
    // in order in too many equivalent ways (your note on 却).
    if (opt.graded) c = c.filter(x => S[x[0]].src === 'gw');
    const r = K.w[w];
    if (c.length > 1 && r) c = c.filter(x => x[0] !== r.lastSent);
    if (!c.length) return null;
    // first: as few other words you don't know as possible (ideally the word asked about is the only new thing)
    // A sentence is worth more when it also holds other words you are working on (it teaches them too, up to two count),
    // and less for each word in it you have not met at all.
    const others = x => wordToks(S[x[0]]).filter(t => t.w !== w && byWord[t.w]);
    const teach = x => Math.min(2, others(x).filter(t => ['wait', 'learning'].includes(status(t.w)) || (K.w[t.w] && K.w[t.w].want > 0 && status(t.w) !== 'known')).length);
    const shaky = x => others(x).filter(t => ['untouched', 'beyond'].includes(status(t.w))).length - teach(x);
    // a word out of play gets a longer sentence when it has one (more to read); a word in play gets a short one
    const wantLong = !opt.short && r && (['known', 'resting', 'easy'].includes(status(w)) || ease() < 0) && ease() <= 0;
    if (ease() > 0 && c.some(x => !S[x[0]].long)) c = c.filter(x => !S[x[0]].long);      // simpler: short sentences only
    // A sentence you have already had counts against it more than a word in it that you may not know: each earlier
    // showing weighs as much as two and a half such words. (It used to be the other way round, and the same sentences kept coming.)
    const score = x => (wantLong ? (S[x[0]].long ? 0 : 3000) : (S[x[0]].long ? 500 : 0)) + shaky(x) * 250 + ((r && r.senses[x[1]] ? r.senses[x[1]].right : 0) * 10) + (K.sent[x[0]] ? K.sent[x[0]].seen : 0) * 600;
    const best = Math.min(...c.map(score));
    c = c.filter(x => score(x) === best);
    return c[rand(c.length)];
  }
  // the content words of a word's listed meanings, to tell when two words mean nearly the same
  const SMALL = new Set('the and for not with from into that this very some one any all are was has have had its our out off too can will would may also'.split(' '));
  function glossWords(word) {
    if (!word._g) {
      word._g = new Set();
      word.items.forEach(it => it.toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z]+/).forEach(t => {
        if (t.length > 2 && !SMALL.has(t)) word._g.add(t.replace(/(ing|ed|ly|s)$/, ''));
      }));
    }
    return word._g;
  }
  function overlaps(a, b) { const A = glossWords(a); for (const t of glossWords(b)) if (A.has(t)) return true; return false; }
  // wrong options: other level-4 words, never one that shares a meaning with the right answer (而 "but; yet" against 可是 "but")
  // The meanings of a word that real sentences use, commonest first (counted by reading the sentences). Words that were
  // not counted keep the list's own order.
  function usedMeanings(word) {
    const idx = word.items.map((_, i) => i);
    if (!word.freq) return idx;
    const used = idx.filter(i => word.freq[i] > 0).sort((a, b) => word.freq[b] - word.freq[a]);
    return used.length ? used : idx.slice(0, 3);
  }
  // which meaning to ask about next: the one you have got right least, commonest first
  function nextMeaning(w) {
    const word = byWord[w], r = K.w[w], used = usedMeanings(word);
    const rights = i => (r && r.senses[i] ? r.senses[i].right : 0);
    return used.slice().sort((a, b) => rights(a) - rights(b) || used.indexOf(a) - used.indexOf(b))[0];
  }
  function defView(word, cls) {
    if (!word.freq) return el('div', { class: cls, text: word.def });
    const used = usedMeanings(word), rest = word.items.map((_, i) => i).filter(i => !used.includes(i));
    return el('div', { class: cls }, used.map(i => word.items[i]).join('; '),
      rest.length ? el('div', { class: 'muted small', text: 'also listed, but not found in real sentences: ' + rest.map(i => word.items[i]).join('; ') }) : null);
  }
  function distractorWords(w, n, avoid) {
    const me = byWord[w];
    const ok = x => x.w !== w && !avoid.has(x.w) && !overlaps(me, x);
    let pool = targets.filter(x => ok(x) && x.pos === me.pos);
    if (pool.length < n * 3) pool = targets.filter(ok);
    const same = pool.filter(x => x.w.length === w.length);
    if (same.length >= n * 3) pool = same;
    return shuffle(pool).slice(0, n);
  }
  function diff(a, b) {
    const m = a.length, n = b.length, L = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const ya = el('div', { class: 'yours typed' }), yb = el('div', { class: 'yours missing' }), miss = new Set();      // miss: places in b that a lacks
    let i = 0, j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) { ya.append(a[i]); yb.append(b[j]); i++; j++; }
      else if (j < n && (i === m || L[i][j + 1] >= L[i + 1][j])) { yb.append(el('ins', { text: b[j] })); miss.add(j); j++; }
      else { ya.append(el('del', { text: a[i] })); i++; }
    }
    return [ya, yb, miss];
  }

  // ---------- pace: "slower" and "faster" nudge how much is new and how soon things come back. The nudge wears off. ----------
  // It wears off mainly with real time (so it is gone by the next day you open the app), and also with use.
  const PACE_HOURS = 6;       // hours of real time after which one step has worn off
  const PACE_ANSWERS = 60;    // ...or this many answers
  function pace() {
    const steps = Math.floor((Date.now() - (st.paceTime || 0)) / (PACE_HOURS * 3600000)) + Math.floor((st.counter - (st.paceAt || 0)) / PACE_ANSWERS);
    if (steps > 0) {
      if (st.pace) st.pace -= Math.sign(st.pace) * Math.min(Math.abs(st.pace), steps);
      st.paceAt = st.counter; st.paceTime = Date.now();
    }
    return st.pace || 0;
  }
  // simpler / more complex: what kind of question, for the next half hour (then it is gone). Up to two steps either way.
  // Not about how likely you are to get it right (that stays as it is). Simpler: short questions about one word (gaps,
  // typing a word), short sentences, fewer exam items, and a passage with only its own question and one word to type.
  // More complex: whole sentences, tiles, typing back, longer sentences, an exam item every other question, every step.
  const EASE_MIN = 30;
  function ease() {
    if (st.ease && Date.now() - (st.easeT || 0) > EASE_MIN * 60000) st.ease = 0;
    return st.ease || 0;
  }
  function nudgeEase(d) {
    st.ease = Math.max(-2, Math.min(2, ease() + d)); st.easeT = Date.now(); save();
    log({ k: 'ease', d, now: st.ease });
    const n = Math.abs(st.ease);
    toast(st.ease === 0 ? 'Back to the usual mix of questions' : (st.ease > 0 ? 'Simpler' : 'More complex') + ' questions for the next ' + EASE_MIN + ' minutes' + (n > 1 ? ' (two steps)' : ''));
  }
  function nudge(d) {
    pace();
    st.pace = Math.max(-3, Math.min(3, (st.pace || 0) + d)); st.paceAt = st.counter; st.paceTime = Date.now();
    log({ k: 'pace', d, now: st.pace });
    if (current && !current.done) { if (d > 0) current.fast = true; else current.slow = true; }
    // say what the press did, then where that leaves things (a "slower" press can still leave you faster than normal)
    const n = Math.abs(st.pace), where = st.pace === 0 ? 'back to the normal pace' : n + (n === 1 ? ' step ' : ' steps ') + (st.pace > 0 ? 'faster' : 'slower') + ' than normal';
    toast((d > 0 ? 'Faster' : 'Slower') + ': now ' + where);
  }

  // ---------- what comes next ----------
  const SITTING = 30 * 60000;
  function nextItem() {
    const now = new Date(), recentW = st.recent.slice(0, 3).map(x => x.w), last = recentW[0];
    const pc = pace();     // -3..3
    const dueLimit = DUE_THRESHOLD + 4 * pc, inPlayCap = YOUNG_CAP + 8 * pc;
    const cool = st.cool || {};
    const asks = st.asks || {};
    const parked = w => (!!cool[w] && cool[w].fails >= 2 && Date.now() - cool[w].t < SITTING) ||      // missed twice: put aside for this sitting
      (!!asks[w] && asks[w].n >= 5 && Date.now() - asks[w].t < SITTING);                              // or asked five times already: enough for now
    const cooling = w => !!cool[w] && st.counter < cool[w].until;                                  // missed once: not again for a while
    const base = w => byWord[w] && !(K.w[w] && (K.w[w].drop || K.w[w].stage === 'wait'));
    const live = w => base(w) && !parked(w) && !cooling(w);
    st.retry = st.retry.filter(x => base(x.w) && !parked(x.w));
    // 1. something missed a while ago. Never two of these in a row.
    const wasRetry = st.lastRetry; st.lastRetry = false;
    const ready = st.retry.filter(x => st.counter >= x.at);
    const r1 = wasRetry ? null : ready.find(x => x.w !== last);
    if (r1) { st.lastRetry = true; return { w: r1.w }; }
    const pending = new Set(st.retry.map(x => x.w));
    const free = w => live(w) && !pending.has(w);
    // reading: one question in four is an item from an HSK 4 exam paper (see pickReading)
    if (R.length && !st.noReading && (st.sinceReading || 0) >= Math.max(2, READ_EVERY + ease()) - 1) { const item = pickReading(); if (item) return { reading: item }; }
    // a word you marked "want to learn" that has not come up yet (a level 1-3 word would otherwise be assumed known):
    // it does not wait behind reviews, but takes at most one question in three
    // A few such words come in ahead of reviews, one question in three. A long list (imported from your homework) comes
    // in as new words instead, every other new word, so that it does not crowd out everything else.
    const wanted = Object.keys(K.w).filter(w => K.w[w].want > 0 && byWord[w] && ['assumed', 'beyond'].includes(status(w)) && free(w))
      .sort((a, b) => (byWord[a].lv - byWord[b].lv) || (byWord[a].i - byWord[b].i));
    if (wanted.length && wanted.length <= 3 && st.counter % 3 === 0) return { w: wanted[0], reason: 'findout' };
    // 2. a word out of play whose recall, use or meaning is slipping; the one most likely still remembered first
    const due = [];
    Object.keys(K.w).forEach(w => {
      const st2 = status(w);
      if (!free(w) || !['known', 'resting', 'easy'].includes(st2)) return;
      const weak = ['r', 'u', 'm'].filter(p => K.w[w].parts[p] && weakPart(w, p, now));
      if (weak.length) due.push({ w, v: Math.min(...weak.map(p => partR(w, p, now))) });
    });
    due.sort((a, b) => b.v - a.v);
    const d = due.find(x => !recentW.includes(x.w)) || due[0];
    if (d) return { w: d.w };
    // a pinyin check now and then: about one question in twelve, on a word you typed right today. It holds nothing up.
    if ((st.sinceRead || 0) >= 11) {
      const today = Math.floor(+schedTime(now.toISOString(), now.getTimezoneOffset()) / 86400000);
      const c = Object.keys(K.w).filter(w => free(w) && !recentW.includes(w) && (K.w[w].rr || []).some(x => x.d === today) &&
        (!K.w[w].parts.t || retr(K.w[w].parts.t, now) < TARGET_R))
        .sort((a, b) => (K.w[a].parts.t ? 1 : 0) - (K.w[b].parts.t ? 1 : 0) || (K.w[a].lastAns || 0) - (K.w[b].lastAns || 0))[0];
      if (c) return { w: c, type: 'read', check: true };
    }
    // 3. words in play, the one that has waited longest first
    const playing = Object.keys(K.w).filter(w => base(w) && status(w) === 'learning');
    const canPlay = playing.filter(w => free(w) && !recentW.includes(w)).sort((a, b) => (K.w[a].lastAns || 0) - (K.w[b].lastAns || 0));
    // Half of those turns go to a word you got right last time, at least eight questions ago, so that it moves on to
    // typing while it is fresh; the other half to whichever word has waited longest.
    const moving = canPlay.filter(w => K.w[w].lastOk && K.nAns - K.w[w].lastN >= 8);
    const inPlay = () => ({ w: st.mix % 2 && moving.length ? moving[0] : canPlay[0] });
    // 4. new words: met for the first time, or taught from the don't-know list. Only while fewer than the cap are in play.
    const want = w => (K.w[w] ? K.w[w].want : 0);
    const waitQ = Object.keys(K.w).filter(w => K.w[w].stage === 'wait' && !K.w[w].drop && byWord[w] && !parked(w) && !cooling(w))
      .sort((a, b) => (want(b) - want(a)) || ((K.w[a].waitT || 0) - (K.w[b].waitT || 0)) || (rankOf(a) - rankOf(b)));
    const findQ = order.filter(x => status(x.w) === 'untouched' && !pending.has(x.w)).map(x => x.w)
      .sort((a, b) => (want(b) - want(a)) || (rankOf(a) - rankOf(b)));
    const room = playing.length < inPlayCap && new Set(due.map(x => x.w)).size < dueLimit;
    const newOne = force => {
      if (!room && !force) return null;
      if (findQ.length && waitQ.length < 20 && !K.sorted[findQ[0]]) return { sort: findQ.filter(w => !K.sorted[w]).slice(0, SORT_BATCH) };
      if (wanted.length > 3 && (st.wantTurn = (st.wantTurn || 0) + 1) % 2) return { w: wanted[0], reason: 'findout' };
      st.turn++;
      if (waitQ.length && (st.turn % 3 === 0 || !findQ.length || waitQ.length >= 20)) return { intro: waitQ[0] };
      if (findQ.length) return { w: findQ[0], reason: 'findout' };
      return waitQ.length ? { intro: waitQ[0] } : null;
    };
    st.mix = (st.mix || 0) + 1;
    if (canPlay.length && (st.mix % 3 !== 0 || !room)) return inPlay();      // two turns for words in play, one for a new word
    const fresh = newOne();
    if (fresh) return fresh;
    if (canPlay.length) return inPlay();
    if (ready.length) return { w: ready[0].w };
    if (st.retry.length) return { w: (st.retry.find(y => y.w !== last) || st.retry[0]).w };
    // 5. nothing waiting: extra practice on words out of play
    const known = Object.keys(K.w).filter(w => free(w) && !recentW.includes(w) && ['known', 'resting'].includes(status(w)))
      .sort((a, b) => (K.w[a].lastAns || 0) - (K.w[b].lastAns || 0)).slice(0, 4);
    if (known.length) return { w: known[rand(known.length)], extra: true };
    const more = newOne(true);       // everything in play is resting for now: bring in something new rather than repeat
    if (more) return more;
    const stuck = playing.filter(w => base(w))[0];
    if (stuck) return { w: stuck };
    if (waitQ.length) return { intro: waitQ[0] };
    return { done: true };
  }

  // Which kind of question a word gets. There is no fixed order. Among the questions that test a part still in doubt,
  // it takes the hardest one you are likely to get right (the chance must be at least the floor); if none is likely,
  // the easiest. "faster" lowers the floor (harder questions sooner), "slower" raises it.
  function available(w) {
    const has = sentsOf(w).length > 0;
    if (!has) return byWord[w].extra ? ['meaningToWord'] : ['read', 'meaningToWord'];
    const hit = !!pickSent(w, { needHit: true }), short = !!pickSent(w, { short: true }), graded = !!pickSent(w, { short: true, graded: true });
    const tilesLately = st.recent.slice(0, 4).some(x => x.type === 'tiles');       // tile order cannot be fully marked: at most one in five
    const can = [hit && 'gap', graded && !tilesLately && 'tiles', graded && 'tilesType', hit && 'typedGap', short && 'retype', pickSent(w, { seenOnly: true, short: true }) && 'typeBack'].filter(Boolean);
    return can.length ? can : ['meaningToWord'];       // every sentence of the word has been shown today: ask for the word from its meaning instead
  }
  const COMPLEX = { gap: 1, read: 1, meaningToWord: 1, typedGap: 2, tilesType: 3, tiles: 3, retype: 4, typeBack: 5 };
  function chooseTask(w) {
    const now = new Date(), floor = Math.min(0.8, Math.max(0.5, 0.6 - 0.05 * pace()));
    const twice = t => st.recent.length > 1 && st.recent[0].type === t && st.recent[1].type === t;
    let can = available(w).filter(t => !twice(t));
    if (!can.length) can = available(w);
    let c = can.filter(t => weakPart(w, TASK[t].part, now));                // questions for parts still in doubt
    if (!c.length) c = can.filter(t => TASK[t].part === 'r');               // nothing in doubt: practise recall
    if (!c.length) c = can;
    const ok = c.filter(t => pRight(w, t, now) >= floor);
    const by = (list, sign) => list.slice().sort((a, b) => sign * (pRight(w, a, now) - pRight(w, b, now)))[0];
    const cx = ease();      // simpler (+) or more complex (-): among the questions likely enough to be got right, the least or the most complex
    if (cx && ok.length) return ok.slice().sort((a, b) => (cx > 0 ? 1 : -1) * ((COMPLEX[a] || 2) - (COMPLEX[b] || 2)) || (pRight(w, a, now) - pRight(w, b, now)))[0];
    return ok.length ? by(ok, 1) : by(c, -1);
  }
  function typeFor(it) { return it.type || chooseTask(it.w); }
  function makeTask(it) {
    const type = typeFor(it), w = it.w;
    const needsSent = !['read', 'tones', 'meaningToWord'].includes(type);
    const pick = needsSent ? pickSent(w, { seenOnly: type === 'typeBack', needHit: type === 'gap' || type === 'typedGap', short: type !== 'gap' && type !== 'typedGap', graded: type === 'tiles' || type === 'tilesType' }) : null;
    return { word: w, type, part: TASK[type] ? TASK[type].part : null, reason: it.reason || null, extra: !!it.extra, check: !!it.check,
      sent: pick ? S[pick[0]] : null, sense: pick ? pick[1] : (type === 'meaningToWord' ? nextMeaning(w) : -1), started: Date.now(), done: false };
  }

  // ---------- marks on words ----------
  let current = null;       // the question on screen
  let idkNow = () => {};
  function toast(content, undo) {
    const t = $('toast');
    t.replaceChildren(content, undo ? el('button', { text: 'undo', onclick: () => { undo(); t.hidden = true; } }) : '');
    t.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
  }
  function mark(w, v, src) {
    if (!byWord[w]) addExtra(w, extraInfo(w));
    const r = K.w[w], was = r ? r.mark : null;
    const during = current && !current.done && current.word === w;
    if (during && v === 'unknown') { idkNow(); log({ k: 'mark', w, v, src: src || 'click' }); return; }   // show the answer, then put it on the list
    const made = log({ k: 'mark', w, v, src: src || 'click' });
    const label = { easy: 'trivially easy', unknown: "don't know", want: 'want to learn', nowant: "don't want to learn", unwant: 'want-to-learn mark removed',
      drop: 'will not be shown', undrop: 'will be shown again', clear: 'mark removed' }[v];
    toast(w + ': ' + label + (byWord[w] ? '' : ' (not in the word lists, so it is only noted)'),
      ['easy', 'unknown'].includes(v) ? () => { log({ k: 'undo', ref: made.id }); rebuild(); } : null);
    if (during && (v === 'easy' || v === 'drop')) current.hsk ? nextHskWord() : advance();
  }
  function unmark(w) {       // take back the last "trivially easy" / "don't know" on a word; what was known before returns
    const r = K.w[w];
    if (!r || !r.markEv) return;
    log({ k: 'undo', ref: r.markEv }); rebuild();
    toast(w + ': mark removed');
  }
  function infoOf(w, tok) {
    if (tok && tok.p) return { p: tok.p, g: tok.g };
    return byWord[w] ? { p: readings(w), g: byWord[w].short } : { p: '', g: '' };
  }
  // clicking a word shows what it is, and is remembered as not having known it (unless it is the word just asked about)
  function showInfo(w, tok, node) {
    const i = infoOf(w, tok);
    const head = el('b', { class: 'zh', text: w }), info = '  ' + i.p + (i.g ? ' — ' + i.g : '');
    if (node && node._want) {       // third click: back to as it was before the first
      log({ k: 'undo', ref: node._want }); if (node._look) log({ k: 'undo', ref: node._look }); rebuild();
      node._want = node._look = null; node.classList.remove('noted', 'wanted');
      return toast(el('span', null, head, info, el('i', { text: '  · cleared' })));
    }
    if (node && node._look) {       // second click: also want to learn (it comes in soon)
      node._want = log({ k: 'mark', w, v: 'want', src: 'click' }).id; node.classList.add('wanted');
      return toast(el('span', null, head, info, el('i', { text: '  · want to learn. Tap again to clear' })));
    }
    const extra = !byWord[w] && !isName(w) && addExtra(w, i);
    const noted = !!byWord[w] && !(current && !current.done && current.word === w);
    const ev = log({ k: 'look', w, noted, during: !!(current && !current.done), sid: current && current.sent ? current.sent.id : null, ...(byWord[w] && byWord[w].extra ? { p: i.p, g: i.g } : {}) });
    if (noted && node) { node.classList.add('noted'); node._look = ev.id; }
    toast(el('span', null, head, info, noted ? el('i', { text: '  · noted as not known. Tap again: want to learn' }) : ''),
      noted ? () => { log({ k: 'undo', ref: ev.id }); rebuild(); if (node) { node.classList.remove('noted'); node._look = null; } } : null);
  }
  function wordMenu(w, tok, x, y, hideInfo) {
    const m = $('wordmenu'), r = K.w[w] || {}, i = infoOf(w, tok);
    const item = (text, v) => el('button', { text, onclick: () => { m.hidden = true; mark(w, v); } });
    m.replaceChildren(
      el('div', { class: 'head' }, el('b', { class: 'zh', text: w }), hideInfo ? '' : '  ' + i.p + (i.g ? ' — ' + i.g : '')),
      item("Don't know this word", 'unknown'), item('Trivially easy', 'easy'),
      r.want > 0 ? item('Remove “want to learn”', 'unwant') : r.want < 0 ? item('Remove “don’t want to learn”', 'unwant') : item('Want to learn', 'want'),
      r.drop ? item('Show this word again', 'undrop') : item("Don't show this word", 'drop'),
      (r.mark ? el('button', { text: 'Remove my mark (' + (r.mark === 'easy' ? 'trivially easy' : "don't know") + ')', onclick: () => { m.hidden = true; unmark(w); } }) : ''));
    m.hidden = false;
    m.style.left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8)) + 'px';
  }
  document.addEventListener('click', e => { if (!$('wordmenu').hidden && !$('wordmenu').contains(e.target)) $('wordmenu').hidden = true; }, true);
  // every Chinese word on screen goes through here: click = plain action, shift = don't know, ctrl = trivially easy, right-click or long-press = menu
  function wordEl(tag, w, tok, props, plain, hideInfo) {
    const n = el(tag, props);
    let held = false, timer = null;
    n.addEventListener('click', e => {
      if (held) { held = false; e.preventDefault(); e.stopPropagation(); return; }
      if (e.shiftKey) { e.preventDefault(); mark(w, 'unknown'); }
      else if (e.ctrlKey || e.metaKey) { e.preventDefault(); mark(w, 'easy'); }
      else if (plain) plain(e);
      else if (!hideInfo) showInfo(w, tok, n);
    });
    n.addEventListener('contextmenu', e => { e.preventDefault(); wordMenu(w, tok, e.clientX, e.clientY, hideInfo); });
    n.addEventListener('touchstart', e => {
      const p = e.touches[0];
      timer = setTimeout(() => { held = true; wordMenu(w, tok, p.clientX, p.clientY, hideInfo); }, 550);
    }, { passive: true });
    ['touchend', 'touchmove', 'touchcancel'].forEach(t => n.addEventListener(t, () => clearTimeout(timer), { passive: true }));
    return n;
  }

  // ---------- views ----------
  const main = $('main');
  const filePage = location.protocol === 'file:';
  const homeUrl = new URL(filePage ? 'index.html' : './', document.baseURI);
  const hskUrl = new URL(filePage ? 'vocab/index.html' : 'vocab/', homeUrl);
  homeUrl.search = hskUrl.search = location.search;
  const atHsk = () => location.pathname === hskUrl.pathname || location.pathname === hskUrl.pathname + 'index.html';
  let onEnter = null, onDigit = null;
  let vocabBack = null, leavingVocab = false;
  let hsk = null;
  document.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || document.querySelector('dialog[open]')) return;
    if (hsk && e.key === 'Escape' && e.target.type === 'search' && e.target.value) return;
    if (e.key === 'Escape' && vocabBack) { e.preventDefault(); return backFromVocab(); }
    if (!$('menu').hidden) return;
    if (e.key === '-' || e.code === 'NumpadSubtract') {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !$('wordmenu').hidden) return;
      // The answer box has autofocus. Leave drafts, search and feedback editable.
      if (e.target.closest?.('select, textarea, [contenteditable], .note, .hsk-last') ||
          (e.target.tagName === 'INPUT' && (e.target.type !== 'text' || e.target.value || !main.contains(e.target)))) return;
      const button = main.querySelector('button[aria-keyshortcuts="-"]:enabled');
      if (!button) return;
      e.preventDefault();
      if (!e.repeat) button.click();
      return;
    }
    if (hsk && (e.repeat || e.altKey || e.ctrlKey || e.metaKey || !$('wordmenu').hidden)) return;
    if (hsk && (e.target.tagName === 'SELECT' || (e.key === 'Enter' && (e.target.tagName === 'BUTTON' || e.target.closest('.hsk-last'))))) return;
    if (e.key === 'Enter' && onEnter) { e.preventDefault(); onEnter(); }
    else if (onDigit && (hsk ? /^[0-9]$/ : /^[1-4]$/).test(e.key) && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      onDigit(e.key === '0' ? 9 : +e.key - 1);
    }
  });
  function screen(statusText, ...kids) {
    exitHsk();
    vocabBack = null; leavingVocab = false;
    if (history.state?.hanyuVocab) history.replaceState(null, '');
    renderScreen(statusText, kids);
  }
  function renderScreen(statusText, kids) {
    onEnter = onDigit = null;
    $('status').replaceChildren(statusText || '');
    $('backBtn').hidden = !vocabBack && (viewing < 0 ? backTop() : viewing - 1) < 0;
    main.replaceChildren(...kids.flat().filter(Boolean));
    window.scrollTo(0, 0);
  }
  function rememberPractice() {
    const task = viewing >= 0 ? resume : current;
    vocabBack = () => restorePractice(task && !task.done ? task : null);
  }
  function vocabScreen(statusText, ...kids) {
    exitHsk();
    if (!vocabBack) {
      rememberPractice();
      history.pushState({ hanyuVocab: true }, '');
    }
    current = null; idle = null;
    renderScreen(statusText, kids);
  }
  function backFromVocab() {
    if (leavingVocab) return;
    if (!history.state?.hanyuVocab) return location.assign(homeUrl);
    leavingVocab = true;
    history.back();
  }
  window.addEventListener('popstate', () => {
    if (atHsk()) return openHsk();
    if (!vocabBack) {
      if (history.state?.hanyuVocab) history.replaceState(null, '');
      return;
    }
    if (history.state?.hanyuVocab) return;
    const back = vocabBack;
    exitHsk();
    vocabBack = null; leavingVocab = false; idle = null;
    viewing = -1; resume = null;
    $('menu').hidden = $('wordmenu').hidden = true;
    back();
  });
  function hskLink() {
    return el('a', { class: 'vlink', text: 'HSK vocab', href: hskUrl, onclick: e => {
      if (filePage || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (vocabBack) history.replaceState({ hanyuVocab: true }, '', hskUrl);
      else history.pushState({ hanyuVocab: true }, '', hskUrl);
      openHsk();
    } });
  }
  function exitHsk() {
    if (!hsk) return;
    stopHskAudio();
    hsk.last?.flush();
    hsk.observer?.disconnect();
    hsk = null;
    document.body.classList.remove('hsk-page');
    main.classList.remove('hsk-list', 'hsk-reverse');
    document.title = '汉语';
    if (atHsk() && !filePage) history.replaceState(history.state, '', homeUrl);
  }
  function textInput(placeholder, latin) {
    const i = el('input', { type: 'text', placeholder: placeholder || '', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    if (latin) i.style.fontFamily = 'inherit'; else i.setAttribute('lang', 'zh-CN');
    return i;
  }
  // The names in a sentence, to tap into the box: typing a name is not what is being practised.
  function nameTags(s, inp, task) {
    const names = [...new Set(s.t.filter(t => t.k === 'n').map(t => t.w))];
    if (!names.length) return '';
    return el('div', { class: 'names' }, names.map(n => el('button', { class: 'chip name', text: n, title: 'Put this name in', onclick: () => {
      const a = inp.selectionStart == null ? inp.value.length : inp.selectionStart, b = inp.selectionEnd == null ? a : inp.selectionEnd;
      inp.value = inp.value.slice(0, a) + n + inp.value.slice(b);
      inp.focus(); inp.setSelectionRange(a + n.length, a + n.length);
      (task.tapped = task.tapped || []).push(n);
    } })));
  }
  function sentView(s, opt) {
    opt = opt || {};
    const line = el('div', { class: 'sent' });
    let gapDone = false, pos = 0;
    const whole = opt.miss ? normZh(s.zh) : '';
    s.t.forEach(t => {
      if (t.k === 'p') { line.append(t.w); return; }
      if (opt.gap && t.w === opt.gap && !gapDone) { gapDone = true; line.append(el('span', { class: 'gap', text: '　' })); return; }
      const n = wordEl('span', t.w, t, { class: 'tok' + (t.w === opt.highlight ? ' target' : '') + (t.k === 'n' ? ' name' : '') });
      const at = opt.miss ? whole.indexOf(t.w, pos) : -1;
      if (at < 0) n.textContent = t.w;
      else { [...t.w].forEach((ch, k) => n.append(opt.miss.has(at + k) ? el('ins', { text: ch }) : ch)); pos = at + t.w.length; }
      line.append(n);
    });
    return line;
  }
  // set phrases in a sentence (出问题), from the dictionary: shown under it, since the tiles are the separate words
  // the other words of a sentence that it may be teaching you: level 3 and up, not known or marked easy. Tap one to note it.
  function alsoLine(s, w) {
    const seen = new Set([w]), list = [];
    wordToks(s).forEach(t => {
      if (seen.has(t.w) || !byWord[t.w] || byWord[t.w].lv < 3 || ['known', 'easy', 'resting', 'drop'].includes(status(t.w))) return;
      seen.add(t.w); list.push(t);
    });
    if (!list.length) return null;
    return el('div', { class: 'muted small phrase also' }, el('b', { text: 'Also here' }), '  ',
      list.slice(0, 5).flatMap((t, i) => [i ? ' · ' : '', wordEl('span', t.w, t, { class: 'zh', text: t.w }), ' ' + (t.p || readings(t.w)).replace(/ \/ /g, '/') + ' ' + byWord[t.w].short]));
  }
  // a grammar point the sentence uses: its structure line and a link to its page (AllSet Learning Chinese Grammar Wiki)
  const grammarLines = g => (g || []).filter(x => (D.grammar || {})[x[0]]).map(x => { const p = D.grammar[x[0]]; return el('div', { class: 'muted small phrase gram' },
    el('b', { text: 'Pattern' }), '  ' + (p.s[x[1]] || p.s[0] || '') + '  ', el('a', { href: p.u, target: '_blank', rel: 'noopener', text: p.t }), ' (AllSet Learning Chinese Grammar Wiki)'); });
  const phraseLines = s => (s.ph || []).map(ph => el('div', { class: 'muted small phrase' }, el('b', { class: 'zh', text: ph.w }), '  ' + ph.p + ' — ' + ph.g)).concat(grammarLines(s.g));
  const pinyinLine = s => el('div', { class: 'pinyin small', text: s.py || s.t.map(t => t.k === 'p' ? '' : t.p.replace(/ \/ /g, '/')).filter(Boolean).join('  ') });
  const bigWord = (w, hide) => wordEl('div', w, null, { class: 'big', text: w }, null, hide);
  // one click shows the first pinyin letter of the word; it is noted on the answer
  function hintButton(task) {
    const b = el('button', { class: 'hint', text: 'Hint', onclick: () => {
      task.hint = true;
      b.replaceWith(el('div', { class: 'muted small hintline', text: 'Starts with ' + byWord[task.word].n[0][0] }));
    } });
    return b;
  }
  const idkShortcut = { 'aria-keyshortcuts': '-', title: "I don't know (-)" };
  const idkKey = () => el('kbd', { 'aria-hidden': 'true', text: '-' });
  // under every question: slower · I don't know · faster
  const idkButton = () => [el('div', { class: 'under' },
    el('button', { class: 'pace slower', title: 'More repetition and fewer new words for a while', text: '‹ slower', onclick: () => nudge(-1) }),
    el('button', { class: 'idk', ...idkShortcut, onclick: () => idkNow() }, el('span', { class: 'x', text: '✗' }), el('span', { class: 'lbl', text: "I don't know" }), idkKey()),
    el('button', { class: 'pace faster', title: 'More new words and fewer easy steps for a while', text: 'faster ›', onclick: () => nudge(1) })),
    el('div', { class: 'under2' },
      el('button', { class: 'qlink', title: 'Simple questions for the next half hour', text: '‹ simpler', onclick: () => nudgeEase(1) }),
      el('button', { class: 'qlink', title: 'Complex questions and more reading for the next half hour', text: 'more complex ›', onclick: () => nudgeEase(-1) })),
    el('div', { class: 'vocabbar practice-vocab' }, el('button', { class: 'vlink', text: 'Vocab test', onclick: () => showVocab() }),
      el('button', { class: 'vlink', text: 'Chinese lesson vocab test', onclick: () => showVocab(true) }),
      el('button', { class: 'vlink addbtn', text: '+ word to learn', onclick: () => showAddWord() }),
      el('button', { class: 'vlink', text: 'Chinese lesson vocab', onclick: showLessonVocab }), hskLink())];

  let sortTouched = false;
  function showSort(batch) {
    current = null; idle = 'sort'; sortTouched = false;
    const know = {}, want = {};       // word -> 'easy' | 'unknown';  word -> 1 | -1. The two are kept apart.
    batch.forEach(w => { if (K.w[w] && K.w[w].want) want[w] = K.w[w].want; });
    const was = Object.assign({}, want);
    let pen = 'easy';
    const draw = (c, w) => {
      c.className = 'chip zh' + (know[w] ? ' ' + know[w] : '');
      c.replaceChildren(w, want[w] ? el('sup', { class: want[w] > 0 ? 'want' : 'nowant', text: want[w] > 0 ? '★' : '⊘' }) : '');
    };
    const apply = (c, w, p) => {
      sortTouched = true;
      if (p === 'easy' || p === 'unknown') { if (know[w] === p) delete know[w]; else know[w] = p; }
      else { const v = p === 'want' ? 1 : -1; if (want[w] === v) delete want[w]; else want[w] = v; }
      draw(c, w);
    };
    const chips = batch.map(w => {
      const c = el('button', { class: 'chip zh' });
      draw(c, w);
      c.addEventListener('click', e => apply(c, w, e.shiftKey ? 'unknown' : (e.ctrlKey || e.metaKey) ? 'easy' : pen));
      c.addEventListener('contextmenu', e => { e.preventDefault(); apply(c, w, 'unknown'); });
      return c;
    });
    const pens = [['easy', '✓ trivially easy', 'know'], ['unknown', "✗ don't know", 'dont'], ['want', '★ want to learn', 'want'], ['nowant', "⊘ don't want", 'nowant']];
    const bar = el('div', { class: 'under four pens' }, pens.map(p => el('button', { class: p[2] + (p[0] === pen ? ' on' : ''), text: p[1], onclick: e => {
      pen = p[0]; [...bar.children].forEach(b => b.classList.toggle('on', b === e.currentTarget));
    } })));
    const go = () => {
      batch.forEach(w => {
        if (know[w]) log({ k: 'mark', w, v: know[w], src: 'sort' });
        if ((want[w] || 0) !== (was[w] || 0)) log({ k: 'mark', w, v: want[w] > 0 ? 'want' : want[w] < 0 ? 'nowant' : 'unwant', src: 'sort' });
      });
      log({ k: 'sorted', ws: batch });
      advance();
    };
    const above = batch.some(w => byWord[w].lv > D.level);
    screen('sorting',
      el('div', { class: 'prompt', text: 'Pick a mark, then tap the words it fits. Mark only the extremes and leave the rest. ' +
        (above ? 'These are above level ' + D.level + ': one comes into play only if you mark it don\'t know or want to learn.' : 'Unmarked words will be tested.') }),
      bar,
      el('div', { class: 'chips' }, chips),
      el('button', { class: 'primary', text: 'Done', onclick: go }));
    onEnter = go;
  }

  // ---------- "+": type a word you want to learn ----------
  // A word of the HSK lists, or one the app has a dictionary entry for, is marked want to learn and comes in soon.
  // Anything else is recorded as asked for, so it can be added to the data later.
  function showAddWord() {
    const inp = textInput('the word, in characters'), list = el('div', { class: 'small addlist' });
    const add = () => {
      const w = normZh(inp.value); if (!w) return;
      if (!byWord[w]) addExtra(w, extraInfo(w));
      if (byWord[w]) {
        log({ k: 'mark', w, v: 'want', src: 'added' });
        list.prepend(el('div', null, el('b', { class: 'zh', text: w }), '  ' + readings(w) + '  ' + byWord[w].short + '  · want to learn'));
      } else {
        log({ k: 'ask', w });
        list.prepend(el('div', null, el('b', { class: 'zh', text: w }), '  · not in the word lists or the dictionary the app has; noted, to add later'));
      }
      inp.value = ''; inp.focus();
    };
    vocabScreen('add a word', el('div', { class: 'prompt', text: 'Type a word you want to learn and press Add. It comes into practice soon.' }),
      inp, el('button', { class: 'primary', text: 'Add', onclick: add }), list,
      el('button', { class: 'vlink', text: 'Back to practice', onclick: backFromVocab }));
    onEnter = add; inp.focus();
  }

  // ---------- vocab test: a table of words, half shown in Chinese (write the English), half in English (write the word) ----------
  // Marked by the app when you press OK; you can then change a mark (✗ or ? to ✓ if you had it, or back). Saved as answers
  // like any other, so it moves what the app thinks you know: Chinese to English tests the meaning, English to Chinese
  // tests recall. A word met here for the first time is found out by it: typed right, it counts as known already.
  const VOCAB_N = 16;
  function vocabWords() {
    // Not words of HSK 1 and 2: too easy (什么). A vague meaning (掉: "after a verb: completion, removal") stays in; each
    // English-to-Chinese row has a hint for it.
    const now = Date.now(), fresh = w => byWord[w] && byWord[w].lv >= 3 && !(K.w[w] && K.w[w].drop) && !(K.w[w] && K.w[w].vt && now - K.w[w].vt < SENT_REST);
    const want = w => (K.w[w] ? K.w[w].want || 0 : 0);
    const pick = [], add = (list, n) => { for (const w of list) { if (n <= 0) break; if (fresh(w) && !pick.includes(w)) { pick.push(w); n--; } } };
    const all = Object.keys(K.w);
    // words you want but have not met; then words in play or waiting; then words out of play, the most slipped first;
    // then level 4 words not met yet, in the order they would come
    add(all.filter(w => want(w) > 0 && ['untouched', 'assumed', 'beyond'].includes(status(w))).sort(() => Math.random() - 0.5), 4);
    add(all.filter(w => ['learning', 'wait'].includes(status(w))).sort(() => Math.random() - 0.5), 5);
    add(all.filter(w => ['known', 'resting'].includes(status(w))).sort((a, b) => partR(a, 'm', new Date()) - partR(b, 'm', new Date())), 3);
    add(order.filter(x => status(x.w) === 'untouched' && want(x.w) >= 0).map(x => x.w), VOCAB_N - pick.length);
    return pick.slice(0, VOCAB_N).sort(() => Math.random() - 0.5);
  }
  const enWords = text => new Set(text.toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z]+/).filter(t => t.length > 1 && !SMALL.has(t)).map(t => t.replace(/(ing|ed|ly|es|s)$/, '')));
  function markEnglish(answer, word) {          // the answer shares a content word with one of the listed meanings: right
    const mine = enWords(answer), theirs = enWords(word.items.join(' ; ') + ' ; ' + word.def);
    if (!mine.size) {           // only short words ("all", "be"): the answer must be one of the meanings as listed
      const said = answer.toLowerCase().trim();
      return word.items.some(it => it.toLowerCase().replace(/\(.*?\)/g, '').trim() === said) ? 'right' : 'unsure';
    }
    for (const t of mine) if (theirs.has(t)) return 'right';
    for (const t of mine) for (const u of theirs) if (t.length >= 4 && u.length >= 4 && t.slice(0, 4) === u.slice(0, 4)) return 'unsure';     // organise / organisation
    return 'wrong';             // no word in common: wrong, unless you change it (a synonym the list does not have)
  }
  function markChinese(answer, w) {
    const v = normZh(answer);
    if (!v) return null;
    if (v === normZh(w)) return 'right';
    if ((byWord[v] && overlaps(byWord[v], byWord[w])) || (v.length > 1 && (v.includes(w) || w.includes(v)))) return 'unsure';
    return 'wrong';
  }
  // a hint on an English-to-Chinese row: the first pinyin letter of the word; using it is recorded
  function vocabHint(r) {
    const word = byWord[r.w], first = letters(r.lesson?.p || (word.n && word.n[0]) || (word.p && word.p[0]) || '')[0];
    if (!first) return null;
    const b = el('button', { class: 'hint vhint', text: 'hint', onclick: () => { r.hint = true; b.replaceWith(el('span', { class: 'vhinted' }, 'pinyin starts with ', el('b', { text: first.toLowerCase() }))); } });
    return b;
  }
  // The batch test and the single-word test use the same event format and memory cards.
  function recordVocabAnswer(r, ms) {
    const w = r.w, type = r.type || (r.dir === 'zh' ? 'vocabMean' : 'vocabWord');
    const before = rec(w), first = before.stage === 'none' && !before.started;
    const ok = r.mark === 'right' || r.mark === 'hard', unsure = r.mark === 'unsure';
    const res = unsure ? {} : ok ? RIGHT_RES[type]() : { [TASK[type].part]: T(false, type === 'vocabChoice' ? 'choice' : 'typed') };
    return log({ k: 'ans', w, type, forecast: r.forecast, ...(!unsure ? { part: TASK[type].part } : {}), reason: first ? 'findout' : null,
      sid: null, verdict: unsure ? 'unchecked' : ok ? 'right' : 'wrong', res, ans: r.ans,
      shown: r.shown ?? (r.dir === 'zh' ? w : (r.lesson?.en || byWord[w].short)),
      ...(r.hsk ? { hsk: r.hsk, picked: r.picked ?? null, hintLetters: r.hintLetters } : {}),
      hint: !!r.hint, auto: r.auto, fixed: r.mark !== r.auto && !(r.mark === 'hard' && r.auto === 'right'),
      hard: r.mark === 'hard', idk: r.auto === 'idk' && !ok, ms, prior: !before.intro && first && !r.hint,
      p: +pRight(w, type, new Date()).toFixed(3), vt: true });
  }

  function showVocab(lessonOnly = false) {
    const rows = lessonOnly ? rankedLessonWords(new Date()).filter(row => row.availability === 'ready').slice(0, VOCAB_N)
      : vocabWords().map(w => ({ w }));
    rows.forEach(row => { row.dir ??= Math.random() < 0.5 ? 'zh' : 'en'; });
    if (!rows.length) return toast(lessonOnly ? 'No lesson words are available to test right now.' : 'No words to test right now.');
    const title = lessonOnly ? 'Chinese lesson vocab test' : 'vocab test';
    const started = Date.now();
    const batch = { zh: predictors().at(started, 'vocabMean'), en: predictors().at(started, 'vocabWord') };
    const table = el('div', { class: 'vt' }, el('div', { class: 'vrow head' }, el('span', { text: '' }), el('span', { text: 'Your answer' }), el('span', { class: 'c', text: "don't know" })));
    rows.forEach(r => {
      const word = byWord[r.w];
      r.forecast = batch[r.dir].predict({ w: r.w, type: r.dir === 'zh' ? 'vocabMean' : 'vocabWord' });
      r.inp = textInput(r.dir === 'zh' ? 'English' : '汉字', r.dir === 'zh');
      r.idk = el('input', { type: 'checkbox', title: "I don't know" });
      r.idk.addEventListener('change', () => { r.inp.disabled = r.idk.checked; });
      r.row = el('div', { class: 'vrow', 'data-word': r.w, 'data-dir': r.dir },
        r.dir === 'zh' ? wordEl('span', r.w, null, { class: 'q zh', text: r.w }, () => {}, true) : el('span', { class: 'q en' }, r.lesson?.en || word.short, vocabHint(r)),
        r.inp, el('label', { class: 'c' }, r.idk));
      table.append(r.row);
    });
    const draw = r => {
      r.cell.className = 'vmark ' + r.mark;
      r.cell.textContent = { right: '✓', hard: '✓ hard', wrong: '✗', unsure: '?', idk: '✗' }[r.mark];
    };
    const vfb = feedbackBits(() => ({ step: title, ws: rows.map(r => r.w) }));
    const check = () => {
      rows.forEach(r => {
        const a = r.inp.value.trim();
        r.ans = r.idk.checked ? '' : a;
        const word = byWord[r.w];
        const meanings = r.lesson ? { def: word.def, items: word.items.concat(r.lesson.en.split('; ')) } : word;
        r.auto = r.idk.checked || !a ? 'idk' : r.dir === 'zh' ? markEnglish(a, meanings) : markChinese(a, r.w);
        r.mark = r.auto;
        r.inp.disabled = true; r.idk.disabled = true;
        r.cell = el('button', { class: 'vmark', title: 'Tap to change' });
        // a tap goes round the marks: from ? to ✓ to ✗; otherwise between ✓ and ✗
        const cycle = r.auto === 'unsure' ? ['unsure', 'right', 'hard', 'wrong'] : r.auto === 'right' ? ['right', 'hard', 'wrong'] : [r.auto, 'right', 'hard'];
        r.cell.addEventListener('click', () => { r.mark = cycle[(cycle.indexOf(r.mark) + 1) % cycle.length]; draw(r); });
        draw(r);
        r.row.lastChild.replaceWith(r.cell);
        r.row.after(el('div', { class: 'vans small' }, wordEl('span', r.w, null, { class: 'zh', text: r.w }), '  ', el('span', { class: 'pinyin', text: r.lesson?.p || readings(r.w) }), '  ' + (r.lesson?.en || word.short)));
      });
      const n = k => rows.filter(r => r.mark === k).length;
      ok.replaceWith(el('div', { class: 'muted small', text: 'Tap a mark to change it: ✓, ✓ hard (right but it took effort), ✗. ' + n('right') + ' right, ' + (n('wrong') + n('idk')) + ' not, ' + n('unsure') + ' for you to decide (?).' }),
        el('button', { class: 'primary', text: 'Save', onclick: () => { vfb.flush(); save_(); } }), vfb.parts);
      onEnter = () => { vfb.flush(); save_(); };
    };
    const save_ = () => {
      if (leavingVocab) return;
      const ms = Math.round((Date.now() - started) / rows.length);
      let right = 0, not = 0;
      rows.forEach(r => {
        const ev = recordVocabAnswer(r, ms);
        if (ev.verdict === 'right') right++;
        if (ev.verdict === 'wrong') not++;
      });
      st.counter += rows.length; save();
      toast('Vocab test saved: ' + right + ' right, ' + not + ' not.');
      if (lessonOnly) showLessonVocab();
      else {
        vocabBack = advance;
        backFromVocab();
      }
    };
    const ok = el('button', { class: 'primary', text: 'OK', onclick: check });
    vocabScreen(title, el('div', { class: 'prompt', text: 'Write the English for the Chinese, and the Chinese for the English. Tick "don\'t know" rather than guess.' }),
      table, ok, el('button', { class: 'vlink', text: 'Back to practice', onclick: backFromVocab }));
    onEnter = null;
  }

  // ---------- all HSK levels in SUBTLEX-CH whole-word frequency order ----------
  function openHsk() {
    if (!vocabBack) rememberPractice();
    $('menu').hidden = $('wordmenu').hidden = true;
    document.title = 'HSK vocab · 汉语';
    document.body.classList.add('hsk-page');
    const bank = studyBank();
    hsk = { list: bank.list, reverse: !!st.hskReverse, listening: !!st.hskListening, kind: st.hskKind || 'adaptive',
      bank, query: '', expanded: new Set(), recent: [], skipped: [] };
    showHskList();
  }

  const skillName = { m: 'Chinese → English', r: 'English → Chinese', l: 'Listening' };
  const hskSkill = () => hsk.listening ? 'l' : hsk.reverse ? 'r' : 'm';
  const hskModel = () => hsk.model || (hsk.model = predictors().at(Date.now()));
  const pct = p => Math.round(100 * p);
  const hskPct = (w, skill) => pct(hskModel().score(w, skill).p);

  function showModels() {
    let groups = predictors().groups;
    const byId = new Map(events.map(e => [e.id, e]));
    const task = current, paused = Date.now();
    const dialog = el('dialog', { class: 'models', 'aria-label': 'Prediction models', onclose: () => {
      if (task && current === task && !task.done) task.started += Date.now() - paused;
      dialog.remove();
    } });
    const body = el('div'), tabs = el('div', { class: 'model-row' });
    const names = [...forecasts.names, 'Combined'];
    const namesFor = f => f?.version < 3 ? ['Pooled', ...names.slice(1)] : names;
    const label = { right: 'Correct', wrong: 'Incorrect', idk: "Didn't know" };
    const duration = ms => ms == null ? 'first test' : ms < 60000 ? Math.round(ms / 1000) + 's'
      : ms < 3600000 ? Math.floor(ms / 60000) + 'm' : ms < 86400000 ? (ms / 3600000).toFixed(1) + 'h' : (ms / 86400000).toFixed(1) + 'd';
    const mean = xs => xs.reduce((a,b) => a+b, 0) / xs.length;
    const exportAll = () => {
      const rows = Object.values(groups).flatMap(g => g.history).sort((a,b) => a.t.localeCompare(b.t))
        .map(row => {
          const e = byId.get(row.id);
          return { ...row, names:namesFor(row.f), hsk:e.hsk, words: e.ws || (e.w ? [e.w] : []), sid: e.sid, rid: e.rid, responseMs: e.ms, hintLetters: e.hintLetters };
        });
      const url = URL.createObjectURL(new Blob([JSON.stringify({ names, rows })], { type: 'application/json' }));
      el('a', { href: url, download: 'hanyu-forecasts.json' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    for (const [d, name] of Object.entries({ m:'Read', r:'Write', l:'Listen', other:'Other' })) {
      tabs.append(el('button', { class:'plain', text:name, 'data-skill':d, onclick: () => draw(d) }));
    }
    function draw(d, index) {
      for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.dataset.skill === d));
      const { weights, history, memories } = groups[d];
      index = Math.min(index ?? Infinity, history.length - 1);
      const row = history[index];
      const versionRows = row ? history.filter(h => h.f.version === row.f.version) : [];
      const marks = versionRows.flatMap(x => x.marks);
      const n = [...memories.values()].reduce((s,m) => s+m.count,0);
      const table = el('table', null, el('thead', null, el('tr', null,
        ['Model', 'Predicted', 'Bits', 'Avg bits', 'Weight'].map(text => el('th', { text })))));
      const results = el('tbody');
      const f = row?.f || (current?.forecast?.skill === d && !current.done ? current.forecast : null);
      const probs = f ? f.p.map(mean) : [];
      if (f) probs.push(probs.reduce((s,p,i) => s+f.weights[i]*p,0));
      const unknown = f?.pUnknown?.reduce((s,p,i) => s+f.weights[i]*p,0);
      const split = unknown == null ? '' : el('div', { class:'model-time model-split',
        text:'Combined forecast · ' + pct(probs.at(-1)) + '% correct · ' +
          pct(1-probs.at(-1)-unknown) + '% wrong · ' + pct(unknown) + '% unknown' });
      for (const [i,name] of namesFor(f).entries()) {
        const average = marks.length ? versionRows.reduce((s,h) => s+h.bits[i],0)/marks.length : null;
        const values = [name, f ? pct(probs[i]) + '%' : '–', row ? row.bits[i].toFixed(2) : '–',
          average == null ? '–' : average.toFixed(3), weights[i] != null ? (100*weights[i]).toFixed(1) + '%' : ''];
        results.append(el('tr', null, values.map(text => el('td', { text }))));
      }
      table.append(results);
      const prev = el('button', { class:'plain', text:'‹', 'aria-label':'Earlier prediction', onclick: () => draw(d,index-1) });
      const next = el('button', { class:'plain', text:'›', 'aria-label':'Later prediction', onclick: () => draw(d,index+1) });
      prev.disabled = index <= 0;
      next.disabled = index === history.length - 1;
      const e = row && byId.get(row.id);
      const detail = row ? (e.hsk?.mode === 'review' ? 'Review · ' : '') + (e.ws ? e.ws.join(' ') + ' · ' + row.marks.filter(m => m === 'right').length + '/' + row.marks.length
        : [e.w || TASKNAME[row.type] || 'Passage', label[row.marks[0]], row.corrected ? 'corrected' : ''].filter(Boolean).join(' · ')) : '';
      const latest = row ? el('div', { class:'model-row model-history' }, prev, el('span', { text: (index+1) + '/' + history.length + ' · ' + detail }), next)
        : el('div', { class:'model-history', text: f ? 'Current question' : 'No scored predictions yet.' });
      const correction = e?.hsk && e.w && e.verdict !== 'right' ? okayButton([e], () => {
        groups = predictors().groups;
        draw(d, index);
      }) : null;
      const timing = f ? ['Open ' + duration(f.sinceOpenMs), 'Session ' + duration(f.sessionMs),
        f.lagMs.length === 1 ? 'Same skill · ' + duration(f.lagMs[0]) : '',
        f.wordLagMs.length === 1 ? 'Any skill · ' + duration(f.wordLagMs[0]) : ''].filter(Boolean).join('   ·   ') : '';
      const revision = row && history.some(h => h.f.version < forecasts.version) ? 'Model v' + row.f.version + ' · ' : '';
      body.replaceChildren(el('p', { text: n.toLocaleString('en') + ' training marks · ' + revision + marks.length + ' scored · ' +
        marks.filter(m => m === 'wrong').length + ' wrong · ' + marks.filter(m => m === 'idk').length + ' unknown' }),
        latest, correction ? el('div', { class:'model-fix' }, correction) : '', f ? el('div', { class:'model-time', text:timing }) : '', split, table,
        el('p', { text:'Predicted is the chance of a correct answer before grading, averaged across words. Bits measure surprise at the actual result. Lower average bits per mark is better.' +
          (revision ? ' Averages cover the model version shown. Weights are current.' : '') }),
        el('details', null, el('summary', { text:'How the models work' }),
          el('p', { text:'Profile learns from word features, earlier practice, lessons and homework. Adaptive Test ranks questions by the expected reduction in uncertainty across all words in this skill.' }),
          el('p', { text:'On ten-choice questions, Profile learns how often you choose “I don’t know” or attempt a wrong answer at different levels of familiarity.' }),
          el('p', { text:'The two memory models give extra weight to either “I don’t know” or wrong attempts. Combined uses all five forecasts to predict your next result.' }),
          el('p', { text:'Lexical uses word lists, grammar and topic cues. Session adds timing, recent results, hints and previous encounters. Weights update separately for each skill.' }),
          el('p', { text:'Earlier practice helps train the models. Only predictions recorded before an answer count toward the averages. A session restarts after 30 minutes away.' })));
    }
    dialog.append(el('div', { class:'model-row' }, el('h2', { text:'Models' }),
      el('button', { class:'vlink', text:'Export predictions', onclick:exportAll }),
      el('button', { class:'plain', text:'Close', onclick: () => dialog.close() })), tabs, body);
    draw(hsk ? hskSkill() : current?.forecast?.skill || 'm');
    document.body.append(dialog);
    dialog.showModal();
  }

  // Review uses the same prompts and grading as Test. Changing activity never
  // answers the current question or moves the saved frequency-order cursor.
  function startHsk(review) {
    if (current?.hsk) restHskPrompt();
    hsk.review = review;
    hsk.kind = review ? 'auto' : st.hskKind || 'adaptive';
    showHskTest(!review && !current && hsk.query.trim() ? hsk.matches[0] : null);
  }

  const reviewReasons = {
    wrong: ['Past miss', 'Your last attempt was incorrect.'],
    idk: ['Unknown', 'You marked this as unknown last time.'],
    assisted: ['Difficult', 'The last attempt was slow, marked hard or needed a hint.'],
    due: ['Due', 'The spaced review interval has passed.'],
    personal: ['Your list', 'This is lesson vocabulary or a word you wanted to learn.'],
    studied: ['Practised', 'You have already studied this word in Hanyu.'],
    usage: ['Usage', 'There is little practice history yet, so usage helps set the priority.']
  };
  function reviewInfo(task) {
    const [label, why] = reviewReasons[task.review.reason];
    const { word, sentence } = task.review.auto || {};
    const time = x => Math.max(1,Math.round(x.seconds)) + 's';
    let comparison = ' Review estimates what practice now could help you remember in a week.';
    if (word && sentence) {
      const [picked, other] = task.ws ? [sentence, word] : [word, sentence];
      const format = task.ws ? 'a sentence' : 'a word';
      comparison = (picked.benefit*other.seconds >= other.benefit*picked.seconds
        ? ' Auto expects more benefit per minute from ' + format + '.'
        : ' Auto is trying ' + format + ' to learn your pace.') +
        ' Word ~' + time(word) + ' · sentence ~' + time(sentence) + '.';
    }
    return el('button', { class: 'hsk-gain hsk-why', text: label, title: 'Why review this?',
      onclick: () => toast((task.ws ? 'Main target · ' : '') + why + comparison) });
  }

  function hskHeader(test, find) {
    const change = (key, value) => {
      const anchor = test ? null : hskTopRow();
      if (key === 'kind') {
        hsk.kind = value;
        if (!hsk.review) st.hskKind = value;
      }
      if (key === 'audio') hsk.listening = st.hskListening = !hsk.listening;
      if (key === 'direction') {
        if (!hsk.listening) hsk.reverse = st.hskReverse = !hsk.reverse;
        hsk.listening = st.hskListening = false;
      }
      save();
      if (!test) return showHskList(anchor);
      showHskTest(key !== 'kind' && (current.pinned || hsk.kind === 'order') ? current.index : null);
    };
    const mode = el('select', { class: 'hsk-kind', 'aria-label': 'Question selection',
      onchange: e => change('kind', e.target.value) },
      hsk.review ? el('option', { value: 'auto', text: 'Auto' }) : null,
      el('option', { value: 'adaptive', text: hsk.review ? 'Words' : test ? 'Adaptive' : 'Adaptive words' }),
      el('option', { value: 'sentence', text: 'Sentences' }),
      hsk.review ? null : el('option', { value: 'order', text: 'In order' }));
    mode.value = hsk.kind;
    const sentence = test && current.type === 'hskSentence';
    const position = test ? el('span', { class: 'muted small hsk-position' },
      el('span', { class: 'hsk-level', text: sentence ? current.itemLength + ' 字' : 'HSK ' + byWord[current.word].lv }),
      el('span', { text: sentence ? current.ws.length + ' words' : '#' + (current.index + 1) })) : null;
    const info = test && hsk.review ? reviewInfo(current) : test && current.reduction > 0 ? el('button', {
      class: 'hsk-gain', text: sentence ? 'Why this sentence?' : 'Why this word?',
      onclick: () => toast(sentence
        ? 'Test scores the words together. About ' + pct(current.transfer/current.reduction) +
          '% of the expected reduction in uncertainty is for words outside the graded set.'
        : 'Of the expected reduction in uncertainty, ' + pct(current.direct/current.reduction) + '% is for this word and ' +
          (100-pct(current.direct/current.reduction)) + '% is for other words in this skill.') }) : null;
    return el('div', { class: 'hsk-header' },
      el('h1', { text: 'HSK vocab' }),
      el('div', { class: 'hsk-tabs', role: 'group', 'aria-label': 'Vocabulary activity' },
        test ? el('button', { class: 'plain hsk-mode', text: 'View', onclick: () => showHskList(current.index) }) : null,
        el('button', { class: 'plain hsk-test' + (test ? '' : ' hsk-mode hsk-start'), text: 'Test',
          title: 'Test your knowledge', 'aria-pressed': String(test && !hsk.review),
          onclick: () => { if (!test || hsk.review) startHsk(false); } }),
        el('button', { class: 'plain hsk-review-start', text: 'Review',
          title: 'Choose a word or sentence to improve recall in a week', 'aria-pressed': String(test && hsk.review),
          onclick: () => { if (!hsk.review) startHsk(true); } })),
      find, position, mode, info,
      el('button', { class: 'plain hsk-models', text: 'Models', onclick: showModels }),
      el('button', { class: 'plain hsk-listen', text: 'Listen', 'aria-pressed': String(hsk.listening),
        title: 'Listen and give both Chinese and English', onclick: () => change('audio') }),
      el('button', { class: 'plain hsk-dir', text: hsk.reverse ? 'EN → 中文' : '中文 → EN',
        title: hsk.listening ? 'Return to text' : 'Reverse translation direction', onclick: () => change('direction') }));
  }

  function hskTopRow() {
    const top = Math.max(document.querySelector('header').getBoundingClientRect().bottom,
      main.querySelector('.hsk-columns').getBoundingClientRect().bottom);
    const row = document.elementFromPoint(innerWidth / 2, top + 8)?.closest('.hsk-row');
    return row ? +row.dataset.index : null;
  }

  function refreshHskScores(rows = hsk.rows.values()) {
    const part = hskSkill(), model = hskModel();
    for (const row of rows) {
      const w = row.dataset.word;
      if (hsk.expanded.has(w)) row.querySelectorAll('.hsk-attempt .know').forEach(button => button.refresh());
      for (const cell of row.querySelectorAll('.hsk-score')) {
        const d = cell.dataset.skill, result = model.score(w, d);
        const value = pct(result.p) + '%';
        cell.textContent = (result.n ? '' : '≈') + value;
        cell.title = skillName[d] + ' ' + value + ' · 90% interval ' + pct(result.low) + '–' + pct(result.high) +
          '% · ' + (result.n ? result.n + (result.n === 1 ? ' observation' : ' observations') : 'estimate only') +
          (result.inHomework ? ' · lesson and homework' : result.inLesson ? ' · lesson' : '') +
          (hskAllowed(w) ? '' : ' · excluded from tests');
        cell.setAttribute('aria-label', w + ' · ' + cell.title);
        cell.classList.toggle('active', d === part);
        if (d === part) {
          row.style.setProperty('--score', value);
          row.classList.toggle('estimated', !result.n);
        }
      }
      if (w.length > 1) row.querySelector('.hsk-hanzi').replaceChildren(...[...w].map(ch => {
        if (!hsk.bank.entries.has(ch) || !model.score(ch, part).n) return ch;
        const value = hskPct(ch, part) + '%';
        return el('span', { class: 'hsk-char', text: ch, style: '--score:' + value,
          title: ch + ' · ' + skillName[part] + ' ' + value });
      }));
    }
  }

  function hskSource(s) {
    const source = s.src === 'gw' ? 'AllSet Learning Chinese Grammar Wiki'
      : s.src === 'ted' ? 'TED · OPUS TED2020 · CC BY-NC-ND' : 'Tatoeba #' + s.id + ' · ' + s.by + ' · CC BY 2.0 FR';
    const url = s.src === 'gw' ? D.grammar?.[s.g?.[0]?.[0]]?.u || 'https://resources.allsetlearning.com/chinese/grammar/'
      : s.src === 'ted' ? 'https://opus.nlpl.eu/TED2020/' : 'https://tatoeba.org/en/sentences/show/' + s.id;
    return el('a', { class: 'src', href: url, target: '_blank', rel: 'noopener', text: source });
  }

  // The first vocabulary tests saved answers before predictions and HSK ranks existed.
  function pastWordMisses(w) {
    const undone = new Set(), rows = [];
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.k === 'reset') break;
      if (e.k === 'undo') undone.add(e.ref);
      if (e.k !== 'ans' || e.w !== w || (!e.hsk && e.type !== 'vocabChoice') ||
          e.verdict === 'right' || undone.has(e.id)) continue;
      const when = new Date(e.t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
      const result = e.idk ? "Didn't know" : e.verdict === 'unchecked' ? 'Not checked' : 'Incorrect';
      rows.push(el('div', { class: 'hsk-attempt' },
        el('span', { text: [when, skillName[e.skill || TASK[e.type].part], result, e.ans].filter(Boolean).join(' · ') }),
        okayButton([e])));
    }
    return rows;
  }

  function hskExamples(word, meaning) {
    const examples = sentsOf(word.w).map(([id]) => S[id]).filter(Boolean);
    const cell = el('div', { class: 'hsk-examples' });
    const toggle = () => {
      if (hsk.expanded.has(word.w)) hsk.expanded.delete(word.w);
      else hsk.expanded.add(word.w);
      draw();
    };
    if (meaning) meaning.addEventListener('click', toggle);
    const draw = () => {
      const open = hsk.expanded.has(word.w);
      meaning?.setAttribute('aria-expanded', String(open));
      const misses = meaning && open ? pastWordMisses(word.w) : [];
      cell.classList.toggle('open', open);
      if (!examples.length) {
        cell.replaceChildren(...(misses.length ? [el('div', null, misses)] : []));
        return;
      }
      const lines = examples.slice(0, open ? examples.length : 1).map(s => {
        const zh = el('div', { class: 'zh', lang: 'zh-CN' },
          s.t.map(t => t.w === word.w ? el('b', { text: t.w }) : t.w));
        const en = el('div', { text: s.en });
        const source = hskSource(s);
        return el('div', { class: 'hsk-example', title: source.textContent }, hsk.reverse ? [en, zh] : [zh, en],
          open ? source : null);
      });
      const more = el('button', { class: 'hsk-more', 'aria-expanded': String(open),
        text: open ? '−' : examples.length === 1 ? '…' : '+' + (examples.length - 1),
        'aria-label': (open ? 'Collapse examples for ' : 'Show all examples and sources for ') + word.w,
        onclick: () => {
          toggle();
          cell.lastChild.focus({ preventScroll: true });
        } });
      cell.replaceChildren(el('div', null, misses, lines), more);
    };
    draw();
    return cell;
  }

  function hskRow(index) {
    const word = hsk.list[index], w = word.w;
    const hanzi = wordEl('button', w, null, { class: 'hsk-hanzi', lang: 'zh-CN', text: w }, e => {
      const box = e.currentTarget.getBoundingClientRect();
      wordMenu(w, null, box.left, box.bottom);
    });
    const zh = el('div', { class: 'hsk-zh' }, hanzi, ' ', el('span', { class: 'hsk-pinyin', text: readings(w), title: readings(w) }));
    const en = el('button', { class: 'hsk-en', text: word.def, title: word.def });
    const rank = el('button', { class: 'hsk-rank', text: index + 1, title: 'HSK ' + word.lv + ' · Test from here',
      'aria-label': 'Test from ' + w, onclick: () => showHskTest(index) });
    const row = el('li', { class: 'hsk-row', 'data-word': w, 'data-index': index },
      el('div', { class: 'hsk-meta' }, rank, el('span', { class: 'hsk-level', text: 'HSK ' + word.lv })),
      el('div', { class: 'hsk-terms' }, hsk.reverse ? [en, zh] : [zh, en]),
      hskExamples(word, en), el('div', { class: 'hsk-scores' }, Object.keys(skillName).map(d =>
        el('button', { class: 'hsk-score', 'data-skill': d, onclick: e => toast(e.currentTarget.getAttribute('aria-label')) }))));
    hsk.rows.set(w, row);
    return row;
  }

  function showHskList(anchor) {
    stopHskAudio();
    hsk.last?.flush();
    if (anchor != null && !hsk.matches?.includes(anchor)) hsk.query = '';
    current = null; idle = 'hsk'; hsk.model = null;
    hsk.review = false; hsk.kind = st.hskKind || 'adaptive';
    main.classList.add('hsk-list');
    main.classList.toggle('hsk-reverse', hsk.reverse);
    const search = el('input', { type: 'search', placeholder: 'Search', title: 'Search by word, pinyin, English or rank', 'aria-label': 'Find vocabulary',
      autocomplete: 'off', value: hsk.query, oninput: () => { hsk.query = search.value; draw(); window.scrollTo(0, 0); } });
    const count = el('span', { class: 'muted small', 'aria-live': 'polite' });
    const table = el('ol', { class: 'hsk-words' });
    const more = el('button', { class: 'vlink', text: 'Show more', onclick: () => append() });
    const zh = el('span', { class: 'hsk-zh', text: '中文' }), en = el('span', { class: 'hsk-en', text: 'English' });
    const header = hskHeader(false, el('div', { class: 'hsk-find' }, search, count));
    const columns = el('div', { class: 'hsk-columns' }, el('span', { title: 'Frequency rank', text: '#' }), el('span', { text: 'Level' }),
      hsk.reverse ? [en, zh] : [zh, en], el('span', { class: 'hsk-example-label', text: 'Examples' }),
      el('div', { class: 'hsk-scores' }, ['Read', 'Write', 'Listen'].map((text, i) => {
        const d = Object.keys(skillName)[i];
        return el('span', { class: d === hskSkill() ? 'active' : '', title: skillName[d], text });
      })));
    const empty = el('p', { class: 'muted small', text: 'No matching words.' });
    let cursor = 0;
    // Keep a long scrollable list without building thousands of offscreen examples at startup.
    const append = (through = -1) => {
      const end = Math.min(hsk.matches.length, Math.max(cursor, through) + 80);
      const rows = hsk.matches.slice(cursor, end).map(hskRow);
      cursor = end;
      table.append(...rows);
      refreshHskScores(rows);
      more.hidden = cursor >= hsk.matches.length;
    };
    const draw = index => {
      const q = hsk.query.trim().toLowerCase(), py = letters(q), rank = /^#?([0-9]+)$/.exec(q);
      hsk.matches = [];
      hsk.list.forEach((word, i) => {
        if (rank ? i + 1 === +rank[1] : !q || word.w.includes(q) || word.def.toLowerCase().includes(q) ||
            (py && word.p.some(p => letters(p).includes(py)))) hsk.matches.push(i);
      });
      cursor = 0;
      hsk.rows = new Map();
      table.replaceChildren();
      count.textContent = hsk.matches.length.toLocaleString('en') + (hsk.matches.length === 1 ? ' word' : ' words');
      empty.hidden = hsk.matches.length > 0;
      header.querySelector('.hsk-mode').disabled = !empty.hidden;
      append(hsk.matches.indexOf(index));
    };
    renderScreen(header, [columns, table, more, empty]);
    draw(anchor);
    if (anchor > 0) hsk.rows.get(hsk.list[anchor].w)?.scrollIntoView({ block: 'start' });
    hsk.observer?.disconnect();
    hsk.observer = new IntersectionObserver(items => {
      if (items[0].isIntersecting && more.isConnected && !more.hidden) append();
    }, { rootMargin: '900px' });
    hsk.observer.observe(more);
  }

  function hskEnglish(word) {
    // Use whole listed senses, including an alternate reading when short enough.
    const def = word.def.replaceAll(word.w, '…');
    if (def.length <= 60) return def;
    const items = def.split(/; | \| /);
    let text = items.shift();
    for (const item of items) {
      if (text.length + 2 + item.length > 55) break;
      text += '; ' + item;
    }
    return text;
  }

  const hskAllowed = w => !K.w[w]?.drop && !(K.w[w]?.want < 0);
  function hskOptions(word) {
    const choices = [word], used = new Set([hskEnglish(word).toLowerCase()]);
    const pool = shuffle(hsk.list.filter(x => x !== word && hskAllowed(x.w)));
    // Prefer alternatives of similar level and part of speech. Avoid shared senses,
    // including very short glosses that the app's stem matching ignores.
    const senses = new Set(word.items.map(s => s.trim().toLowerCase()));
    const add = matches => {
      for (const x of pool) {
        if (choices.length === 10) break;
        if (!matches(x) || overlaps(x, word) || x.items.some(s => senses.has(s.trim().toLowerCase()))) continue;
        const en = hskEnglish(x).toLowerCase();
        if (used.has(en)) continue;
        used.add(en);
        choices.push(x);
      }
    };
    add(x => x.pos === word.pos && Math.abs(x.lv - word.lv) <= 1);
    add(x => Math.abs(x.lv - word.lv) <= 1);
    add(() => true);
    return shuffle(choices);
  }

  function hskHint(task, input) {
    // One accented letter per press, with syllable separators attached to the next letter.
    const chunks = byWord[task.word].p[0].normalize('NFC').match(/[^\p{L}]*\p{L}\p{M}*/gu) || [];
    const output = el('span', { class: 'pinyin', 'aria-live': 'polite' });
    const button = el('button', { class: 'hint', text: 'Hint', title: 'Reveal one more pinyin letter', onclick: () => {
      task.hint = true;
      output.textContent += chunks[task.hintLetters++];
      button.disabled = task.hintLetters === chunks.length;
      input.focus();
    } });
    return chunks.length ? el('div', { class: 'hsk-hint' }, output, button) : null;
  }

  function restHskPrompt() {
    if (current.type === 'hskSentence') hsk.skipped = [...hsk.skipped.slice(-15), current.sent.id];
    else hsk.recent = [...hsk.recent.slice(-7), current.word];
  }
  function nextHskWord() {
    restHskPrompt();
    if (hsk.kind === 'order') {
      st.hskNext = hsk.list[(current.index + 1) % hsk.list.length].w;
      save();
    }
    if (window.__reloadWanted) return location.reload();
    showHskTest(null, current.done);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && current?.hsk && !current.done) current.interrupted = true;
  });
  function hskSelection(task) {
    const info = { mode: hsk.kind, bits: +task.gain.toFixed(5), elapsedMs: Date.now()-task.started };
    if (task.interrupted) info.interrupted = true;
    if (Number.isFinite(task.reduction)) info.expectedReduction = +task.reduction.toFixed(8);
    if (Number.isFinite(task.direct)) info.directReduction = +task.direct.toFixed(8);
    if (Number.isFinite(task.transfer)) info.otherReduction = +task.transfer.toFixed(8);
    if (task.review) {
      info.mode = 'review';
      const { reason, priority, benefit, seconds, auto } = task.review;
      info.review = { reason, priority:+priority.toFixed(6), benefit:+benefit.toFixed(6),
        seconds:+seconds.toFixed(3), ...(auto ? {auto} : {}) };
    }
    return info;
  }

  function showHskTest(index, announce = false) {
    stopHskAudio();
    hsk.last?.flush();
    const list = hsk.list, part = hskSkill(), pinned = index != null;
    const model = hsk.model = predictors().at(Date.now(), hsk.kind === 'sentence' ? 'hskSentence' : undefined);
    const review = hsk.review ? window.HanyuReview.plan(hsk.bank, model, part, K.w, events) : null;
    const auto = hsk.review && hsk.kind === 'auto';
    const pick = auto ? review.auto(hskAllowed, K.retired, hsk.recent, hsk.skipped) : null;
    hsk.observer?.disconnect();
    hsk.rows.clear();
    idle = null;
    main.classList.remove('hsk-list', 'hsk-reverse');
    const notice = el('div', { class: 'hsk-notice', role: 'status' }, announce ? hsk.last.notice : null);
    if (hsk.kind === 'sentence' || pick?.item.s) {
      const item = pick?.item || model.bestSentence(part, hskAllowed, K.retired, hsk.skipped, pinned ? list[index].w : null, review);
      if (!item) {
        showHskList(index);
        return toast(pinned ? 'No available 10–20 character sentence for this word.' : 'No fresh sentences available. Try words instead.');
      }
      const task = current = { hsk: true, type: 'hskSentence', part, sent: item.s, itemLength: item.length,
        ws: item.ws, gain: item.gain, reduction:item.reduction, direct:item.direct, transfer:item.transfer,
        review: pick?.review || review?.sentence(item.ws,item.length), forecast: model.predict({ type: 'hskSentence', skill: part, ws: item.ws }), started: Date.now(), done: false };
      return hskTranslation(task, notice);
    }
    const selection = auto ? pick?.item : !pinned && hsk.kind !== 'order' ? model.bestWord(part, hskAllowed, hsk.recent, review) : null;
    if (!pinned) index = hsk.kind === 'order' ? Math.max(0, list.findIndex(x => x.w === st.hskNext)) : selection?.i;
    if (index == null) {
      showHskList();
      return toast(review ? 'No words available to review.' : 'All words are excluded from tests.');
    }
    const start = index;
    while (!hskAllowed(list[index].w)) {
      index = (index + 1) % list.length;
      if (index === start) {
        showHskList();
        return toast('All words are excluded from tests.');
      }
    }
    const word = list[index], reverse = hsk.reverse;
    if (hsk.kind === 'order' && st.hskNext !== word.w) { st.hskNext = word.w; save(); }
    const type = hsk.listening ? 'hskListen' : reverse ? 'vocabWord' : 'vocabChoice';
    const task = current = { hsk: true, index, word: word.w, type, part, pinned, review: pick?.review || review?.word(word.w),
      forecast: model.predict({ type, skill: part, w: word.w }), before: hskPct(word.w, part),
      gain: model.score(word.w, part).gain, reduction:selection?.reduction, direct:selection?.direct, transfer:selection?.transfer,
      started: Date.now(), done: false, hintLetters: 0 };
    if (hsk.listening) return hskTranslation(task, notice);
    const opts = reverse ? null : hskOptions(word);
    const submit = (ans, result, picked) => {
      if (task.done || current !== task || leavingVocab) return;
      task.done = true;
      hsk.last?.flush();
      const before = task.before;
      if (hsk.kind === 'order') st.hskNext = list[(index + 1) % list.length].w;
      st.counter++;
      const ev = recordVocabAnswer({ w: word.w, type, ans, mark: result, auto: result, picked, hsk: { level: word.lv, rank: index + 1, ...hskSelection(task) },
        hint: task.hint, hintLetters: task.hintLetters, shown: reverse ? hskEnglish(word) : opts.map(x => x.w) },
        Date.now() - task.started);
      hsk.last = hskResult(ev, before);
      nextHskWord();
    };
    idkNow = () => submit('', 'idk');
    const controls = el('div', { class: 'under hsk-controls' },
      el('button', { text: 'Skip', title: 'Next question without grading', onclick: nextHskWord }),
      el('button', { class: 'idk', ...idkShortcut, text: "✗ I don't know", onclick: idkNow }, idkKey()),
      el('button', { class: 'know', text: 'Trivially easy', onclick: () => mark(word.w, 'easy') }));
    const header = hskHeader(true);
    // Starting the same word again from the list must not show its solution.
    const previous = hsk.last?.w === word.w ? null : hsk.last?.footer;
    const display = (...question) => renderScreen(header, [notice, ...question, controls, previous]);
    if (reverse) {
      const input = textInput('汉字');
      input.setAttribute('aria-label', 'Chinese translation');
      input.enterKeyHint = 'done';
      const check = () => {
        const answer = input.value.trim(), result = markChinese(answer, word.w);
        if (!result) return input.focus();
        submit(answer, result);
      };
      display(el('div', { class: 'en hsk-question', text: hskEnglish(word) }),
        input, hskHint(task, input), el('button', { class: 'primary', text: 'Check', onclick: check }));
      onEnter = check;
      input.focus();
    } else {
      const choose = i => {
        if (opts[i]) submit(hskEnglish(opts[i]), opts[i] === word ? 'right' : 'wrong', opts[i].w);
      };
      const buttons = opts.map((x, i) => el('button', { class: 'choice', onclick: () => choose(i) },
        el('span', { class: 'hsk-digit', text: (i + 1) % 10 }), el('span', { text: hskEnglish(x) })));
      display(bigWord(word.w, true), el('div', { class: 'choices hsk-choices' }, buttons));
      onDigit = choose;
    }
  }

  // Audio stays on the learner's device. No prompt or answer goes to a speech service.
  let playing = null;
  function stopHskAudio() {
    if (!playing) return;
    playing = null;
    window.speechSynthesis?.cancel();
  }
  function audioPrompt(task, text, ready) {
    const synth = window.speechSynthesis;
    const play = el('button', { class: 'plain hsk-play', text: '▶ Play Mandarin' });
    const status = el('span', { class: 'muted small', role: 'status' });
    const panel = el('div', { class: 'hsk-audio' }, play, status);
    if (synth && !synth.getVoices().length) {
      // Chrome may populate the list after the first playback request.
      synth.addEventListener?.('voiceschanged', () => {
        if (current === task && !task.done && !task.plays && !playing && play.isConnected) play.click();
      }, { once: true });
    }
    play.onclick = () => {
      if (current !== task) return;
      stopHskAudio();
      const voices = (synth?.getVoices() || []).filter(v => v.localService);
      const voice = voices.find(v => /^(zh[-_](CN|Hans)|cmn)/i.test(v.lang)) ||
        voices.find(v => /^zh([_-](TW|Hant|SG))?$/i.test(v.lang));
      if (!voice || !window.SpeechSynthesisUtterance) {
        status.textContent = 'No local Mandarin voice found. Enable one on this device and retry.';
        return;
      }
      const line = playing = new SpeechSynthesisUtterance(text);
      line.voice = voice; line.lang = voice.lang; line.rate = .9;
      const finish = ok => {
        if (playing !== line || current !== task) return;
        playing = null;
        play.textContent = ok ? '▶ Replay' : '▶ Retry';
        status.textContent = ok ? '' : 'Audio unavailable. Check your Mandarin voice and retry.';
        if (ok) { task.plays++; ready(); }
      };
      line.onend = () => finish(true);
      line.onerror = () => finish(false);
      status.textContent = 'Playing…';
      try { synth.speak(line); } catch (e) { finish(false); }
    };
    return panel;
  }

  // Free translations have many valid forms. Compare with the reference and mark missed words.
  function hskTranslation(task, notice) {
    const s = task.sent, audio = task.part === 'l', recall = task.part === 'r';
    const zh = s ? s.zh : task.word, en = s ? s.en : byWord[task.word].def;
    const ws = s ? task.ws : [task.word], missed = new Set(), unknown = new Set();
    const header = hskHeader(true), area = el('div', { class: 'hsk-translation' });
    const skip = el('button', { class: 'plain', text: 'Skip', onclick: nextHskWord });
    const chinese = textInput('Chinese (optional)'), english = textInput('English (optional)', true);
    chinese.setAttribute('aria-label', 'Chinese translation');
    english.setAttribute('aria-label', 'English translation');
    let shown = false, elapsed = 0;
    task.plays = 0;
    const finish = () => {
      if (!shown || current !== task || task.done || leavingVocab) return;
      task.done = true;
      hsk.last?.flush();
      const before = task.before;
      const correct = !missed.size;
      st.counter++;
      if (hsk.kind === 'order') st.hskNext = hsk.list[(task.index + 1) % hsk.list.length].w;
      const ev = log({ k: 'ans', type: task.type, skill: task.part, sid: s?.id ?? null,
        ...(s ? { ws, missed: [...missed], unknown: [...unknown] } : { w: task.word, part: 'l', idk: unknown.has(task.word) }),
        ans: [chinese.value.trim(), english.value.trim()].filter(Boolean).join(' · '),
        zhAnswer: chinese.value.trim(), enAnswer: english.value.trim(), ms: elapsed, plays: task.plays,
        verdict: correct ? 'right' : 'wrong', res: s ? {} : { l: T(correct, 'self') },
        hsk: { ...(s ? { length: task.itemLength } : { level: byWord[task.word].lv, rank: task.index + 1 }),
          ...hskSelection(task) } });
      hsk.last = s ? sentenceResult(ev, s) : hskResult(ev, before);
      nextHskWord();
    };
    const reveal = el('button', { class: 'primary', text: 'Show answer', onclick: compare });
    const idk = s ? null : el('button', { class: 'plain idk', ...idkShortcut, text: "I don't know", onclick: () => {
      if (!task.plays || task.done || current !== task) return;
      if (!shown) elapsed = Date.now() - task.started;
      shown = true;
      missed.add(task.word);
      unknown.add(task.word);
      finish();
    } }, idkKey());
    reveal.disabled = audio;
    if (idk) idk.disabled = true;
    function compare() {
      if (shown || current !== task || reveal.disabled) return;
      shown = true;
      elapsed = Date.now() - task.started;
      stopHskAudio();
      const answer = [chinese.value.trim(), english.value.trim()].filter(Boolean).join(' · ');
      const line = el('div', { class: 'hsk-reference zh', lang: 'zh-CN', text: zh });
      const saveGrade = el('button', { class: 'primary', text: s ? 'All correct' : 'Both correct', onclick: finish });
      const targets = el('div', { class: 'hsk-tokens' });
      for (const w of ws) {
        const button = el('button', { class: 'plain zh', text: w, 'aria-pressed': 'false',
          title: readings(w) + ' · ' + byWord[w].def, onclick: () => {
            if (unknown.has(w)) { unknown.delete(w); missed.delete(w); }
            else if (missed.has(w)) unknown.add(w);
            else missed.add(w);
            const mark = unknown.has(w) ? 'unknown' : missed.has(w) ? 'wrong' : 'correct';
            button.dataset.mark = mark;
            button.setAttribute('aria-label', w + ' · ' + mark);
            button.setAttribute('aria-pressed', String(missed.has(w)));
            saveGrade.textContent = missed.size ? 'Save · ' + missed.size + ' missed' : 'All correct';
          } });
        targets.append(button);
      }
      const missAll = el('button', { class: 'plain', text: s ? 'Missed all' : 'Incorrect', onclick: () => {
        ws.forEach(w => missed.add(w)); finish();
      } });
      const reference = el('div', { class: 'hsk-compare' }, line,
        s ? pinyinLine(s) : el('div', { class: 'pinyin small', text: readings(task.word) }),
        el('div', { text: en }), answer ? el('div', { class: 'muted small', text: 'Your answer · ' + answer }) : null,
        s ? hskSource(s) : null);
      area.replaceChildren(reference);
      if (s) area.append(el('div', { class: 'prompt', text:
        (audio ? 'Check both Chinese and English. ' : '') + 'Tap once for wrong, twice for unknown, again for correct.' }), targets);
      area.append(el('div', { class: 'hsk-grade' }, saveGrade, missAll, idk, skip));
      onEnter = finish;
    }
    const prompt = audio ? audioPrompt(task, zh, () => { reveal.disabled = false; if (idk) idk.disabled = false; })
      : el('div', { class: 'hsk-question' + (recall ? '' : ' zh'), text: recall ? en : zh });
    area.append(prompt, el('div', { class: 'prompt', text: audio ? 'Recall both the Chinese and the English meaning.'
      : recall ? 'Translate into Chinese.' : 'Translate into English.' }));
    if (audio || recall) area.append(chinese);
    if (audio || !recall) area.append(english);
    area.append(el('div', { class: 'hsk-grade' }, reveal, idk, skip));
    idkNow = compare;
    const previous = hsk.last?.w && ws.includes(hsk.last.w) ? null : hsk.last?.footer;
    renderScreen(header, [notice, area, previous]);
    onEnter = () => {
      if (audio && document.activeElement === chinese) return english.focus();
      compare();
    };
    if (audio) prompt.querySelector('button').click();
    else if (matchMedia('(pointer: fine)').matches) (recall ? chinese : english).focus();
  }

  function sentenceResult(ev, s) {
    const receipt = hsk.receipt = { id: ev.id, label: el('span', { class: 'hsk-receipt' }) };
    updateHskReceipt();
    const correct = ev.ws.length - ev.missed.length, wrong = ev.missed.filter(w => !ev.unknown.includes(w));
    const notice = el('span', { class: ev.missed.length ? 'wrong' : 'right',
      text: ev.missed.length ? correct + ' / ' + ev.ws.length + ' correct' : 'Correct' });
    const feedback = feedbackBits(() => ({ ref: ev.id, sid: ev.sid, type: ev.type, ans: ev.ans }), 'last sentence');
    const review = el('details', { class: 'hsk-review' },
      el('summary', { text: correct + '/' + ev.ws.length + ' · ' + s.zh }), el('div', { text: s.en }),
      wrong.length ? el('div', { text: 'Wrong · ' + wrong.join(' · ') }) : null,
      ev.unknown.length ? el('div', { text: 'Unknown · ' + ev.unknown.join(' · ') }) : null,
      ev.ans ? el('div', { text: 'Your answer · ' + ev.ans }) : null, hskSource(s));
    const footer = el('section', { class: 'hsk-last', 'aria-label': 'Previous sentence' },
      el('div', { class: 'hsk-summary' }, review, receipt.label), feedback.parts);
    return { notice, footer, flush: feedback.flush };
  }

  function updateHskReceipt() {
    const receipt = hsk?.receipt;
    if (!receipt) return;
    receipt.label.classList.toggle('save-error', !receipt.synced && receipt.local === false);
    receipt.label.textContent = receipt.synced ? 'Synced' : receipt.local === false ? 'Not saved on device'
      : receipt.local ? 'Saved on device' : 'Saving…';
  }

  // The next prompt is live immediately. All controls below it belong to the answer just logged.
  function hskResult(ev, before) {
    const w = ev.w, word = byWord[w], right = ev.verdict === 'right', part = ev.skill || TASK[ev.type].part;
    const after = hskPct(w, part);
    const delta = after - before;
    const notice = el('span', { class: right ? 'right' : 'wrong' }, right ? 'Correct' : 'Incorrect');
    // A first miss can replace a low prior with a higher score. Never present that as a gain.
    if (right ? delta > 0 : delta < 0) {
      notice.append(el('b', { class: 'hsk-delta', text: (delta > 0 ? '+' : '−') + Math.abs(delta) + '%',
        title: skillName[part] + ' ' + before + '% → ' + after + '%' }));
    }
    const receipt = hsk.receipt = { id: ev.id, label: el('span', { class: 'hsk-receipt' }) };
    updateHskReceipt();
    const offers = ev.type === 'hskListen' ? (right ? null : okayBar([ev])) : right ? rightOffers(w, rec(w), ev)
      : missedOffers(w, rec(w), ev, ev.verdict === 'unchecked' ? 'unchecked' : 'missed');
    const mark = el('b', { class: 'hsk-outcome' });
    const refresh = () => {
      const correct = right || okayRefs.has(ev.id);
      mark.textContent = correct ? '✓' : '✗';
      mark.setAttribute('aria-label', correct ? 'Correct' : 'Incorrect');
      if (!right) {
        notice.hidden = correct;
        offers?.querySelector('.know')?.refresh();
      }
    };
    refresh();
    const review = el('details', { class: 'hsk-review' + (ev.hsk.review && !right ? ' hsk-correction' : '') },
      el('summary', null, mark, el('span', { class: 'zh', text: w }), ' ' + readings(w) + ' · ' + word.def),
      !right && ev.ans ? el('div', { text: (ev.picked ? 'You chose “' : 'You typed “') + ev.ans + '”' }) : null,
      ev.verdict === 'unchecked' ? el('div', { text: 'Possible alternative. No penalty.' }) : null,
      word.s.length ? hskExamples(word) : null);
    const feedback = feedbackBits(() => ({ ref: ev.id, w, type: ev.type, ans: ev.ans }), w);
    const care = careBar(w, null, feedback.flush, () => { care.hidden = true; });
    const footer = el('section', { class: 'hsk-last', 'aria-label': 'Previous answer', 'data-word': w },
      el('div', { class: 'hsk-summary' }, review, receipt.label),
      el('div', { class: 'hsk-actions' }, offers, care), feedback.parts);
    return { id: ev.id, w, notice, footer, refresh, flush: feedback.flush };
  }

  const LESSON_DAY = 86400000;
  const LESSON_MISS_REST = 3600000;
  function lessonRecency(at, now, halfLife) {
    return at > 0 ? 2 ** (-Math.max(0, now - at) / (halfLife * LESSON_DAY)) : 0;
  }
  function lessonDifficulty(entry) {
    const word = byWord[entry.w], levels = D.dataLevel || 6;
    const chars = entry.w.match(/\p{Script=Han}/gu) || [];
    const band = word.lv <= levels ? (word.lv - 1) / Math.max(1, levels - 1) : 0.55;
    const length = Math.min(0.2, Math.max(0, chars.length - 1) * 0.05);
    return Math.min(1, band * 0.8 + length + (entry.w.includes('…') ? 0.12 : 0) + (entry.p.includes(' / ') ? 0.04 : 0));
  }
  function lessonFamiliarity(entry, record, now, difficulty) {
    const scores = {};
    for (const [part, card] of Object.entries(record?.lessonTests || {})) {
      const retention = retr(card, now);
      const accuracy = (card.right + 1) / (card.right + card.wrong + 2);
      // A miss still signals weak recall, with some credit for earlier correct answers.
      scores[part] = card.last === false ? Math.min(retention, 0.2 + 0.3 * accuracy) : retention * (0.85 + 0.15 * accuracy);
    }
    const measured = [scores.m, scores.r].filter(score => score !== undefined);
    if (measured.length) return { score: Math.min(...measured), scores };
    if (Object.keys(scores).length) return { score: Math.min(...Object.values(scores)), scores };

    const { correct = 0, errors = 0, lookup = 0 } = entry.usage || {};
    const lessonAge = Math.max(0, (latestLesson - Date.parse(entry.date)) / LESSON_DAY);
    // Older lessons have had more opportunity to consolidate through this
    // review. After the review, estimates fade until there is actual practice.
    const consolidation = Math.min(13, lessonAge / 6);
    const elapsed = Math.max(0, (now - latestLesson) / LESSON_DAY);
    const fading = Math.min(20, elapsed / 7);
    const homework = Math.min(28, correct * 9) - Math.min(30, errors * 13 + lookup * 7);
    const familiarity = 72 - 38 * difficulty + consolidation - fading + homework;
    let score = Math.max(15, Math.min(90, familiarity)) / 100;
    const selfRating = record?.mark === 'easy' ? partR(entry.w, 'r', now) : record?.mark === 'unknown' ? 0.3 : null;
    if (selfRating !== null) score = score * 0.25 + selfRating * 0.75;
    return { score, scores, selfRating };
  }
  function rankedLessonWords(now) {
    const candidates = Array.from(lessonWords.values(), lesson => {
      const record = K.w[lesson.w];
      const rest = record?.lessonQuizMiss ? LESSON_MISS_REST : SENT_REST;
      const excluded = record?.drop || record?.want < 0;
      const availability = excluded ? 'excluded' : record?.vt && now - record.vt < rest ? 'cooldown' : 'ready';
      const difficulty = lessonDifficulty(lesson);
      const { score, scores } = lessonFamiliarity(lesson, record, now, difficulty);
      const tests = record?.lessonTests || {};
      const miss = part => tests[part]?.last === false ? lessonRecency(tests[part].answeredAt, now, 6) : 0;
      const right = part => tests[part]?.last === true ? lessonRecency(tests[part].answeredAt, now, 18) : 0;
      const recentMiss = Math.max(miss('m'), miss('r'), 0.4 * Math.max(miss('s'), miss('t'), miss('u')));
      const newWord = Math.max(lessonRecency(Date.parse(lesson.date), now, 16), lessonRecency(record?.intro, now, 12));
      const latestTest = Math.max(0, ...Object.values(tests).map(part => part.answeredAt));
      const emailError = Date.parse(lesson.usage?.lastError);
      const correctedAt = Math.max(Date.parse(lesson.usage?.lastCorrect) || 0,
        ...Object.values(tests).filter(part => part.last).map(part => part.answeredAt));
      const emailMiss = correctedAt <= emailError ? lessonRecency(emailError, now, 25) : 0;

      // Old grades gradually give way to the word's difficulty when deciding what to ask next.
      const expectedNeed = 0.18 + 0.55 * difficulty;
      const evidenceWeight = latestTest ? lessonRecency(latestTest, now, 20) : 0.75;
      const need = expectedNeed + ((1 - score) - expectedNeed) * evidenceWeight;
      const recentSuccess = Math.max(right('r'), 0.55 * right('m'), 0.4 * right('u'));
      const priority = 0.47 * need + 0.39 * recentMiss + 0.37 * newWord * (1 - 0.7 * score)
        + 0.48 * difficulty + 0.14 * emailMiss - 0.31 * recentSuccess - (record?.mark === 'easy' ? 0.65 : 0);
      const meaningNeed = 1 - (scores.m ?? score) + 0.5 * miss('m');
      const recallNeed = 1 - (scores.r ?? score) + 0.5 * miss('r');
      const dir = Math.abs(meaningNeed - recallNeed) > 0.08
        ? (meaningNeed > recallNeed ? 'zh' : 'en') : null;
      return { w: lesson.w, lesson, dir, priority, availability };
    });
    return candidates.sort((a, b) => b.priority - a.priority || b.lesson.date.localeCompare(a.lesson.date));
  }

  const lessonDateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const lessonDate = date => el('time', { datetime: date, text: lessonDateFormat.format(new Date(date + 'T00:00:00Z')) });

  function arrangeLessonList(list, now) {
    const rows = new Map(Array.from(list.querySelectorAll('.lesson-word'), row => [row.dataset.word, row]));
    if (!rows.size) return;
    const byPriority = !!st.lessonTestOrder;
    const groups = byPriority ? new Map([['ready', []], ['cooldown', []], ['excluded', []]]) : new Map();
    const entries = byPriority ? rankedLessonWords(now).map(row => [row.availability, row.w])
      : [...lessonWords.values()].sort((a, b) => b.date.localeCompare(a.date)).map(lesson => [lesson.date, lesson.w]);
    for (const [group, w] of entries) {
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(rows.get(w));
    }
    const labels = { cooldown: 'Recently tested', excluded: 'Excluded from tests' };
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    list.toggleAttribute('data-test-order', byPriority);
    const sections = [...groups].filter(([, words]) => words.length).map(([group, words]) => {
      const heading = byPriority ? labels[group] : lessonDate(group);
      return el('section', { class: byPriority ? 'lesson-review' : 'lesson-date', 'data-lesson-group': group },
        heading ? el('h2', null, heading) : null, el('ol', null, words));
    });
    list.replaceChildren(...sections);
    if (focused) focused.focus({ preventScroll: true });
  }

  function refreshLessonScores(reorder = false) {
    const now = new Date();
    const list = main.querySelector('.lesson-words');
    if (!list) return;
    if (reorder || st.lessonTestOrder) arrangeLessonList(list, now);
    list.querySelectorAll('.lesson-word').forEach(row => {
      const w = row.dataset.word, r = K.w[w], entry = lessonWords.get(w);
      const { score, scores, selfRating } = lessonFamiliarity(entry, r, now, lessonDifficulty(entry));
      const tested = Object.entries(PARTS).filter(([p]) => scores[p] !== undefined)
        .map(([p, name]) => name + ' ' + Math.round(100 * scores[p]) + '%');
      const percent = Math.round(100 * score) + '%';
      let label;
      if (tested.length) {
        label = 'Tested familiarity ' + percent + ' · ' + tested.join(' · ');
      } else {
        const { correct = 0, errors = 0, lookup = 0 } = entry.usage || {};
        const evidence = [correct ? correct + ' correct' : '',
          errors ? errors + (errors === 1 ? ' error' : ' errors') : '',
          lookup ? lookup + (lookup === 1 ? ' lookup or recall note' : ' lookups or recall notes') : ''].filter(Boolean);
        label = 'Estimated familiarity ' + percent;
        if (selfRating !== null) label += ' · Marked ' + r.mark;
        if (evidence.length) label += ' · Email evidence · ' + evidence.join(' · ');
      }
      row.dataset.band = score >= TARGET_R ? 'strong' : score >= 0.5 ? 'partial' : 'weak';
      row.style.setProperty('--lesson-familiarity', score * 100 + '%');
      row.querySelector('.lesson-score').textContent = label + (r?.drop ? ' · Hidden from practice' : '');
    });
  }

  function showLessonVocab() {
    const rows = [...lessonWords.values()].map(entry => {
      const notes = entry.notes || [], info = { p: entry.p, g: entry.en };
      const details = el('div', { class: 'lesson-details', id: 'lesson-details-' + entry.w, hidden: '' },
        el('div', { class: 'lesson-score small' }),
        el('div', { class: 'lesson-entry-date small muted' }, lessonDate(entry.date)),
        notes.map(note => el('div', { class: 'lesson-note', text: note })));
      const toggle = el('button', {
        class: 'lesson-toggle', text: '⋯', title: notes.length ? 'Notes and rating' : 'Rating',
        'aria-label': (notes.length ? 'Notes and rating for ' : 'Rating for ') + entry.w,
        'aria-expanded': 'false', 'aria-controls': details.id,
        onclick: () => {
          details.hidden = !details.hidden;
          toggle.setAttribute('aria-expanded', String(!details.hidden));
        },
      });
      const hanzi = wordEl('button', entry.w, info, { class: 'lesson-hanzi', lang: 'zh-CN', text: entry.w }, e => {
        const bounds = e.currentTarget.getBoundingClientRect();
        wordMenu(entry.w, info, bounds.left, bounds.bottom);
      });
      return el('li', { class: 'lesson-word', 'data-word': entry.w },
        el('div', { class: 'lesson-line' },
          el('div', null, hanzi, ' ', el('span', { class: 'pinyin', text: entry.p }), ' · ', entry.en), toggle),
        details);
    });
    const orderToggle = el('button', {
      class: 'vlink', text: 'Test order', 'aria-pressed': String(!!st.lessonTestOrder), onclick: () => {
        st.lessonTestOrder = !st.lessonTestOrder;
        save();
        orderToggle.setAttribute('aria-pressed', String(st.lessonTestOrder));
        refreshLessonScores(true);
      },
    });
    vocabScreen('', el('div', { class: 'lesson-header' },
      el('h1', { text: 'Chinese lesson vocab' }),
      el('div', { class: 'vocabbar' },
        rows.length ? orderToggle : null,
        el('button', { class: 'vlink', text: 'Chinese lesson vocab test', onclick: () => showVocab(true) }),
        el('button', { class: 'vlink', text: 'Back to practice', onclick: backFromVocab }))),
      rows.length ? el('div', { class: 'lesson-words' }, el('ol', null, rows))
        : el('p', { text: 'No lesson vocabulary in the downloaded word data.' }));
    idle = 'lessons';
    refreshLessonScores(true);
  }

  // the words currently being learned, checked, or waiting to be taught: a list to mark
  function showWords() {
    current = null; idle = null;
    const now = new Date(), pct = v => Math.round(100 * v);
    const all = Object.keys(K.w).filter(w => byWord[w] && !K.w[w].drop);
    const SHOWN = [['m', 'meaning'], ['r', 'recall'], ['u', 'use']];
    const how = (w, p) => { const part = K.w[w].parts[p]; return !part ? 'not tested yet, a guess' : part.src === 'said' ? 'you said' : part.right + ' right, ' + part.wrong + ' wrong'; };
    const strip = w => el('span', { class: 'strip' }, el('i', { class: 'at85' }),
      SHOWN.map(([p, name]) => el('i', { class: 'mk ' + p + (K.w[w].parts[p] ? '' : ' guess'), style: 'left:' + pct(partR(w, p, now)) + '%',
        title: name + ' ' + pct(partR(w, p, now)) + '% (' + how(w, p) + ')' })));
    const row = (w, asked) => {
      const line = el('div', { class: 'wrow', id: 'w-' + w });
      const set = (v, label) => { mark(w, v); line.classList.add('marked'); state.textContent = label; };
      const state = el('span', { class: 'muted small state' });
      let next = '';
      if (asked) { const t = chooseTask(w); next = 'next: ' + TASKNAME[t] + ', ' + pct(pRight(w, t, now)) + '% · '; }
      line.append(wordEl('span', w, null, { class: 'h zh', text: w }, null, true),
        el('span', { class: 'mid' }, el('span', null, el('span', { class: 'pinyin small', text: readings(w) + ' ' }), el('span', { class: 'muted small', text: byWord[w].short })),
          strip(w),
          el('span', { class: 'muted small nums', text: next + SHOWN.map(([p, name]) => name + ' ' + pct(partR(w, p, now))).join(' · ') })),
        state,
        el('button', { class: 'know', title: 'I know this well', text: '✓', onclick: () => set('easy', 'known') }),
        el('button', { class: 'dont', title: "I don't know this at all", text: '✗', onclick: () => set('unknown', "don't know") }));
      return line;
    };
    const by = s => all.filter(w => status(w) === s);
    const waiting = by('wait').sort((a, b) => (K.w[b].want - K.w[a].want) || ((K.w[a].waitT || 0) - (K.w[b].waitT || 0)) || (rankOf(a) - rankOf(b)));
    const playing = by('learning').sort((a, b) => (K.w[a].lastAns || 0) - (K.w[b].lastAns || 0));        // next up first
    const slipping = w => ['r', 'u', 'm'].some(p => K.w[w].parts[p] && weakPart(w, p, now));
    const out = by('resting').concat(by('known'));
    const due = out.filter(slipping).sort((a, b) => partR(w0(b), 'r', now) - partR(w0(a), 'r', now)), held = out.filter(w => !slipping(w));
    function w0(w) { return w; }
    const group = (title, list, asked, cap) => (list.length ? [el('h3', { text: title + ' (' + list.length + ')' }), list.slice(0, cap || 60).map(w => row(w, asked)),
      list.length > (cap || 60) ? el('div', { class: 'muted small', text: 'and ' + (list.length - (cap || 60)) + ' more' }) : null] : null);
    // one column a word: how likely you are to type it now. Tall columns are close to leaving play.
    const cols = (list, cls) => list.map(w => el('i', { class: 'col ' + cls + (K.w[w].parts.r ? '' : ' guess'), style: 'height:' + Math.max(3, pct(partR(w, 'r', now))) + '%',
      title: w + ': recall ' + pct(partR(w, 'r', now)) + '%', onclick: () => { const n = document.getElementById('w-' + w); if (n) n.scrollIntoView({ behavior: 'smooth', block: 'center' }); } }));
    const chart = el('div', { class: 'cols' }, el('i', { class: 'at85' }), cols(playing, 'play'), el('i', { class: 'sep' }), cols(due, 'due'), el('i', { class: 'sep' }), cols(held.slice(0, 80), 'held'));
    const hard = Object.keys(TASK).filter(t => (K.ms[t] || []).length || K.d[t] !== TASK[t].d);
    const parts = [
      el('div', { class: 'prompt', text: 'What the app goes by when it picks the next question.' }),
      el('div', { class: 'muted small', text: 'One column a word: its height is the chance you can type the word now. Left to right: in play (next up first), out of play and slipping, out of play and holding. Tap a column to find its row.' }),
      chart,
      el('div', { class: 'legend small' }, SHOWN.map(([p, name]) => el('span', null, el('i', { class: 'mk ' + p }), name)), el('span', null, el('i', { class: 'mk m guess' }), 'faint: not tested yet, a guess'),
        el('span', null, el('i', { class: 'at85 key' }), '85%: below it a part is in doubt and gets asked')),
      group('In play, next up first', playing, true),
      group('Waiting to be taught', waiting, false),
      group('Out of play and slipping: these come back as reviews', due, true),
      group('Out of play and holding', held, false, 30),
      hard.length ? [el('h3', { text: 'How hard each kind of question has been for you' }),
        el('div', { class: 'muted small', text: 'The chance of a right answer on a word you half know. It starts as a guess and moves with your answers.' }),
        hard.map(t => { const v = pct(TASK[t].g + (1 - TASK[t].g) / (1 + Math.exp(K.d[t]))); return el('div', { class: 'trow small' }, el('span', { text: TASKNAME[t] }),
          el('span', { class: 'strip' }, el('i', { class: 'bar', style: 'width:' + v + '%' })), el('span', { class: 'muted', text: v + '%' })); })] : null,
      el('button', { class: 'primary', text: 'Back to practice', onclick: advance })];
    screen('words in play', ...parts.flat(Infinity).filter(Boolean));
    onEnter = advance;
  }

  // ctx: 'missed' offers "I didn't know this at all"; 'right' offers "Trivially easy"; nothing else to press
  function missedOffers(w, r, ansEv, ctx) {
    const kids = [okayButton([ansEv]),
      ctx === 'missed' && r.mark !== 'unknown' ? (() => { const b = el('button', { class: 'dont', text: "✗ I didn't know this at all", onclick: () => { mark(w, 'unknown'); b.disabled = true; b.textContent = 'Noted'; } }); return b; })() : null].filter(Boolean);
    return kids.length ? el('div', { class: 'under ' + (kids.length === 2 ? 'two' : 'one') }, kids) : null;
  }
  function wordCard(w, ctx, ansEv) {
    const word = byWord[w], r = K.w[w] || { parts: {} }, now = new Date();
    const one = p => {
      const part = r.parts[p], v = retr(part, now);
      const cls = !part ? 'none' : part.src === 'said' ? 'said' : part.last === false ? 'bad' : v >= TARGET_R ? 'good' : 'slip';     // red = wrong last time
      const how = !part ? 'not tested' : part.src === 'said' ? 'you said' : part.src === 'implied' ? 'implied' : part.right + ' right, ' + part.wrong + ' wrong';
      return el('span', { class: 'part ' + cls, title: how, text: PARTS[p] });
    };
    const offer = (text, v, cls) => {
      const b = el('button', { class: cls, text, onclick: () => { mark(w, v); b.disabled = true; b.textContent = 'Noted'; } });
      return el('div', { class: 'under one' }, b);
    };
    return [el('div', { class: 'wordcard' },
      wordEl('span', w, null, { class: 'h', text: w }), el('span', { class: 'pinyin', text: readings(w) }),
      defView(word, 'def'),
      el('div', { class: 'parts' }, Object.keys(PARTS).map(one))),
      ctx === 'missed' || ctx === 'unchecked' || ctx === 'wrong' ? missedOffers(w, r, ansEv, ctx) : null,
      ctx === 'right' ? rightOffers(w, r, ansEv) : null];
  }
  // after a right answer: "Trivially easy", and "Hard" (right, but it took effort: held less firmly than a plain right)
  // after a typed answer marked wrong or not checked: "Basically right" (counted as right; tap again to undo)
  const RIGHT_RES = { retype: () => ({ u: T(true) }), typeBack: () => ({ r: T(true), s: T(true) }), typedGap: () => ({ r: T(true), s: T(true) }),
    tilesType: () => ({ r: T(true), s: T(true) }), meaningToWord: () => ({ r: T(true), s: T(true) }), gap: () => ({ m: T(true, 'choice') }), tiles: () => ({ u: T(true) }),
    vocabMean: () => ({ m: T(true) }), vocabChoice: () => ({ m: T(true, 'choice') }), vocabWord: () => ({ r: T(true), s: T(true), m: T(true, 'implied') }),
    hskListen: () => ({ l: T(true, 'self') }) };
  // Keep the original answer and its prediction. Corrections and their undos refer to it by ID.
  function okayButton(evs, onChange) {
    evs = (evs || []).filter(e => e && (e.k === 'read' || RIGHT_RES[e.type]));
    if (!evs.length) return null;
    const label = evs.some(e => e.hsk || e.type === 'vocabChoice' || e.idk) ? 'I actually knew this' : '✓ I was right';
    const b = el('button', { class: 'know' });
    b.refresh = () => { b.textContent = evs.some(a => okayRefs.has(a.id)) ? 'Counted as right (tap to undo)' : label; };
    b.refresh();
    b.addEventListener('click', click => {
      const oks = evs.map(a => okayRefs.get(a.id)).filter(Boolean);
      const edits = oks.length ? oks.map(o => log({ k: 'undo', ref: o.id }))
        : evs.map(a => log({ k: 'okay', ref: a.id, w: a.w, ...(a.k === 'ans' ? { res: RIGHT_RES[a.type]() } : {}) }));
      if (evs[0].hsk && hsk?.last?.id === evs[0].id) {
        hsk.receipt = { id: edits[0].id, label: hsk.receipt.label };
        updateHskReceipt();
      }
      rebuild();
      b.refresh();
      onChange?.();
      if (click.detail && b.closest('.hsk-last')) {
        b.blur();
        main.querySelector('input[lang="zh-CN"]:enabled')?.focus({ preventScroll: true });
      }
    });
    return b;
  }
  // "I don't care": the word is not shown again (as "I don't want to learn" in the menu); a reading item is retired
  function careBar(w, rid, before, next = goForward) {
    const b = el('button', { class: 'dont', text: "I don't care", onclick: () => {
      if (before) before();
      if (w && byWord[w]) { log({ k: 'mark', w, v: 'nowant', src: 'care' }); mark(w, 'drop', 'care'); }
      else if (rid) log({ k: 'flag', rid, flag: 'dont care', on: true });
      next();
    } });
    return el('div', { class: 'under one' }, b);
  }
  const okayBar = evs => { const b = okayButton(evs); return b ? el('div', { class: 'under one' }, b) : null; };
  function rightOffers(w, r, ansEv) {
    const easy = r.mark !== 'easy' ? el('button', { class: 'know', text: '✓ Trivially easy', onclick: () => { mark(w, 'easy'); easy.disabled = true; easy.textContent = 'Noted'; } }) : null;
    let hardEv = ansEv && events.find(e => e.k === 'hard' && e.ref === ansEv.id);
    const hard = ansEv ? el('button', { class: 'hardb', text: hardEv ? 'Hard ✓ (tap to undo)' : 'Right, but hard' }) : null;
    if (hard) hard.addEventListener('click', () => {
      if (hardEv) { log({ k: 'undo', ref: hardEv.id }); hardEv = null; hard.textContent = 'Right, but hard'; }
      else { hardEv = log({ k: 'hard', ref: ansEv.id, w }); hard.textContent = 'Hard ✓ (tap to undo)'; }
      rebuild();
    });
    const kids = [easy, hard].filter(Boolean);
    return kids.length ? el('div', { class: 'under ' + (kids.length === 2 ? 'two' : 'one') }, kids) : null;
  }

  function showIntro(w) {
    current = null;
    const word = byWord[w], sents = sentsOf(w).slice(0, 2).map(x => S[x[0]]);
    const go = knew => {
      log({ k: 'intro', w, knew: knew === false ? false : null }); st.counter++;
      st.retry.push({ w, at: st.counter + 2 });
      st.recent.unshift({ w, type: 'intro' }); st.recent.length = Math.min(st.recent.length, 5);
      save(); advance();
    };
    screen('new word',
      el('div', { class: 'prompt', text: 'A new word. Read it; you will be asked about it in a moment.' }),
      bigWord(w), el('div', { class: 'center pinyin', text: readings(w) }), defView(word, 'center def'),
      sents.map(s => el('div', null, sentView(s, { highlight: w }), el('div', { class: 'muted', text: s.en }), phraseLines(s))),
      el('button', { class: 'primary', text: 'Next', onclick: () => go() }),
      el('div', { class: 'under two' },
        el('button', { class: 'know', text: '✓ Trivially easy', onclick: () => { mark(w, 'easy'); advance(); } }),
        el('button', { class: 'dont', text: "✗ I didn't know this", onclick: () => go(false) })));
    onEnter = () => go();
  }

  function showTask(task) {
    current = task;
    anticipate(task);
    VIEWS[task.type](task, (...kids) => screen(task.extra ? 'caught up · extra practice' : '', ...kids, idkButton()));
  }
  const T = (ok, how) => ({ ok, how: how || 'typed' });

  const VIEWS = {
    read(task, put) {
      const w = byWord[task.word];
      const inp = textInput('pinyin with tone numbers, e.g. ni3hao3', true);
      if (task.check) {        // the side check: how it is said, nothing to pick
        const go = () => {
          const typed = inp.value.trim(); if (!typed) return;
          const syl = w.n.some(n => letters(n) === letters(typed));
          const tone = w.n.some(n => normPin(n) === normPin(typed)) || w.p.some(p => normPin(p) === normPin(typed));
          const res = { s: T(syl) }; if (syl) res.t = T(tone);
          finish(task, { verdict: syl && tone ? 'right' : 'wrong', res, answer: typed, typed,
            lines: [{ label: 'Pinyin', ok: syl && tone, note: syl && tone ? typed : (syl ? 'the tones: ' : '') + 'you typed “' + typed + '”, it is ' + w.n.join(' or ') }] });
        };
        idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { s: T(false), t: T(false) }, answer: '' });
        put(el('div', { class: 'prompt', text: 'How is it said? (A side check: it changes nothing else.)' }), bigWord(w.w, true), inp,
          el('button', { class: 'primary', text: 'Check', onclick: go }));
        onEnter = go; inp.focus();
        return;
      }
      const opts = shuffle([w].concat(distractorWords(w.w, 3, new Set())));
      const answer = i => {
        const typed = inp.value.trim();
        if (!typed) { inp.focus(); inp.placeholder = 'type the pinyin first (or press ✗)'; return; }
        const syl = w.n.some(n => letters(n) === letters(typed));
        const tone = w.n.some(n => normPin(n) === normPin(typed)) || w.p.some(p => normPin(p) === normPin(typed));
        const mean = opts[i].w === w.w;
        const res = { s: T(syl), m: T(mean, 'choice') };
        if (syl) res.t = T(tone);
        finish(task, { verdict: syl && tone && mean ? 'right' : 'wrong', res, answer: typed + ' | ' + opts[i].short,
          shown: opts.map(o => o.w), picked: opts[i].w, typed,
          lines: [
            { label: 'Pinyin', ok: syl && tone, note: syl && tone ? typed : (syl ? 'the tones: ' : '') + 'you typed “' + typed + '”, it is ' + w.n.join(' or ') },
            { label: 'Meaning', ok: mean, note: mean ? opts[i].short : 'you chose “' + opts[i].short + '”' }] });
      };
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { m: T(false, 'choice'), s: T(false), t: T(false) }, answer: '' });
      put(el('div', { class: 'prompt', text: 'How is it said, and what does it mean?' }), bigWord(w.w, true), inp,
        el('div', { class: 'choices' }, opts.map((o, i) => el('button', { class: 'choice', text: o.short, onclick: () => answer(i) }))));
      inp.focus();
    },

    gap(task, put) {
      const s = task.sent, inSent = new Set(wordToks(s).map(t => t.w));
      const opts = shuffle([byWord[task.word]].concat(distractorWords(task.word, 3, inSent)));
      const answer = i => finish(task, { verdict: opts[i].w === task.word ? 'right' : 'wrong', res: { m: T(opts[i].w === task.word, 'choice') }, answer: opts[i].w,
        shown: opts.map(o => o.w), picked: opts[i].w });
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { m: T(false, 'choice') }, answer: '' });
      put(el('div', { class: 'prompt', text: 'Which word goes in the gap?' }), el('div', { class: 'en', text: s.en }), sentView(s, { gap: task.word }),
        el('div', { class: 'choices two' }, opts.map((o, i) => wordEl('button', o.w, null, { class: 'choice zh', text: o.w }, () => answer(i), true))));
      onDigit = answer;
    },

    tiles(task, put) { tilesView(task, put, false); },
    tilesType(task, put) { tilesView(task, put, true); },

    typedGap(task, put) {
      const s = task.sent, inp = textInput('the missing word, in characters');
      const go = () => {
        const v = normZh(inp.value); if (!v) return;
        const ok = v === task.word;
        if (!ok && byWord[v] && overlaps(byWord[v], byWord[task.word])) {       // another real word with a shared meaning: the app cannot call it wrong
          return finish(task, { verdict: 'unchecked', res: {}, answer: v,
            lines: [{ label: v, ok: null, note: 'has a meaning in common with this one, so it is not counted as wrong. The word wanted here was ' + task.word }] });
        }
        finish(task, { verdict: ok ? 'right' : 'wrong', res: ok ? { r: T(true), s: T(true) } : { r: T(false) }, answer: v });
      };
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { r: T(false) }, answer: '' });
      put(el('div', { class: 'prompt', text: 'Type the missing word.' }), el('div', { class: 'en', text: s.en }), sentView(s, { gap: task.word }),
        el('div', { class: 'muted small', text: 'Missing word: ' + (task.sense >= 0 ? byWord[task.word].items[task.sense] : byWord[task.word].short) }), inp, hintButton(task), el('button', { class: 'primary', text: 'Check', onclick: go }));
      onEnter = go; inp.focus();
    },

    meaningToWord(task, put) {
      const w = byWord[task.word], inp = textInput('the word, in characters');
      const go = () => {
        const v = normZh(inp.value); if (!v) return;
        const ok = v === normZh(w.w);
        if (!ok && byWord[v] && overlaps(byWord[v], byWord[w.w])) {       // another real word with a shared meaning: the app cannot call it wrong
          return finish(task, { verdict: 'unchecked', res: {}, answer: v,
            lines: [{ label: v, ok: null, note: 'has a meaning in common with this one, so it is not counted as wrong. The word wanted here was ' + w.w }] });
        }
        finish(task, { verdict: ok ? 'right' : 'wrong', res: ok ? { r: T(true), s: T(true) } : { r: T(false) }, answer: v });
      };
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { r: T(false) }, answer: '' });
      put(el('div', { class: 'prompt', text: 'Type the word.' }), el('div', { class: 'en', text: task.sense >= 0 ? w.items[task.sense] : w.def }),
        inp, hintButton(task), el('button', { class: 'primary', text: 'Check', onclick: go }));
      onEnter = go; inp.focus();
    },

    retype(task, put) {
      const s = task.sent;
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: {}, sres: 'again', answer: '' });
      const phase2 = () => {
        const inp = textInput('type the sentence from memory');
        const go = () => {
          const v = normZh(inp.value); if (!v) return;
          const ok = v === normZh(s.zh);
          finish(task, { verdict: ok ? 'right' : 'wrong', res: ok ? { u: T(true) } : {}, sres: ok ? 'good' : 'again',      // a retyped sentence counts for the sentence, and for use when right
            answer: v, diff: !ok, why: ok ? '' : 'Not the sentence that was shown.' });
        };
        put(el('div', { class: 'prompt', text: 'Type the sentence you just read.' }), el('div', { class: 'en', text: s.en }),
          inp, nameTags(s, inp, task), el('button', { class: 'primary', text: 'Check', onclick: go }));
        onEnter = go; inp.focus();
      };
      const hide = () => {
        let n = 3; const c = el('div', { class: 'countdown', text: n });
        put(el('div', { class: 'en', text: s.en }), c);
        const tick = setInterval(() => { n--; if (n <= 0) { clearInterval(tick); if (c.isConnected) phase2(); } else c.textContent = n; }, 1000);
      };
      put(el('div', { class: 'prompt', text: 'Read this. It will be hidden, then you type it.' }),
        sentView(s, { highlight: task.word }), pinyinLine(s), el('div', { class: 'en', text: s.en }),
        el('button', { class: 'primary', text: 'Hide it', onclick: hide }));
      onEnter = hide;
    },

    typeBack(task, put) {
      const s = task.sent, inp = textInput('the Chinese sentence');
      const go = () => {
        const v = normZh(inp.value); if (!v) return;
        const ok = v === normZh(s.zh), has = usesWord(v, task);
        finish(task, { verdict: ok ? 'right' : 'unchecked', res: has ? { r: T(true), s: T(true) } : { r: T(false) }, sres: ok ? 'good' : null,
          answer: v, diff: !ok,
          lines: ok ? null : [
            { label: 'The word ' + task.word, ok: has, note: has ? 'it is in your answer, so it counts as recalled' : 'it is not in your answer, so it counts as not recalled' },
            { label: 'The sentence', ok: null, note: 'differs from the one you met. The app cannot tell whether yours is also correct, so it is saved for checking later' }] });
      };
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { r: T(false) }, sres: 'again', answer: '' });
      put(el('div', { class: 'prompt', text: 'You have met this sentence. Type it in Chinese.' }), el('div', { class: 'en', text: s.en }),
        inp, nameTags(s, inp, task), el('button', { class: 'primary', text: 'Check', onclick: go }));
      onEnter = go; inp.focus();
    },
  };

  function tilesView(task, put, typed) {
    const s = task.sent, toks = wordToks(s), inSent = new Set(toks.map(t => t.w));
    let id = 0, blankDone = false;
    const tiles = toks.map(t => {
      if (typed && t.w === task.word && !blankDone) { blankDone = true; return { id: id++, w: '', tok: t, blank: true }; }
      return { id: id++, w: t.w, tok: t };
    });
    const others = Object.values(S).filter(x => x.id !== s.id), pool = [];   // two tiles that do not belong
    for (let i = 0; i < 40 && pool.length < 2; i++) {
      const t = wordToks(others[rand(others.length)]), c = t[rand(t.length)];
      if (c.k === 'w' && !inSent.has(c.w) && !pool.some(p => p.w === c.w) && !(byWord[c.w] && byWord[c.w].lv > D.level)) pool.push({ id: id++, w: c.w, tok: c });
    }
    let bank = shuffle(tiles.concat(pool)), row = [];
    const rowEl = el('div', { class: 'row' }), bankEl = el('div', { class: 'bank' });
    const inp = typed ? textInput('type the word for the ✎ tile') : null;
    const check = el('button', { class: 'primary', text: 'Check' });
    const move = (t, from) => { if (from === 'bank') { bank = bank.filter(x => x !== t); row.push(t); } else { row = row.filter(x => x !== t); bank.push(t); } draw(); };
    const tileEl = (t, from) => {
      const n = t.blank ? el('div', { class: 'tile blank', onclick: () => move(t, from) }) : wordEl('div', t.w, t.tok, { class: 'tile' + (t.tok.k === 'n' ? ' name' : '') }, () => move(t, from));
      n.append(el('span', { class: 'h', text: t.blank ? (normZh(inp.value) || '✎') : t.w }), el('span', { class: 'g', text: t.blank ? '' : t.tok.g }));
      return n;
    };
    function draw() {
      rowEl.replaceChildren(...row.map(t => tileEl(t, 'row')));
      bankEl.replaceChildren(...bank.map(t => tileEl(t, 'bank')));
      check.disabled = !row.length;
    }
    if (inp) inp.addEventListener('input', draw);
    const go = () => {
      if (!row.length) return;
      const typedWord = inp ? normZh(inp.value) : '';
      if (typed && !typedWord) { inp.focus(); return; }
      const ans = row.map(t => t.blank ? typedWord : t.w).join('');
      const ok = ans === normZh(s.zh);
      const orderOk = row.map(t => t.blank ? task.word : t.w).join('') === normZh(s.zh);
      // What can be decided: a tile that does not belong, or words left out, is wrong. The same words in another
      // order may be good Chinese, so that alone is "not checked".
      const used = row.map(t => t.id), stray = row.some(t => !tiles.includes(t)), short = tiles.some(t => !used.includes(t.id));
      const res = orderOk ? { u: T(true) } : (stray || short) ? { u: T(false) } : {};
      if (typed) { res.r = T(typedWord === task.word); if (typedWord === task.word) res.s = T(true); }
      const wordWrong = typed && typedWord !== task.word;
      finish(task, { verdict: ok ? 'right' : (wordWrong || stray || short) ? 'wrong' : 'unchecked', res, sres: ok ? (typed ? 'good' : 'hard') : 'again', answer: ans, diff: !ok, tiles: true,
        shown: bank.concat(row).map(t => t.blank ? '?' : t.w), picked: row.map(t => t.blank ? typedWord : t.w), typed: typed ? typedWord : undefined,
        lines: typed ? [
          { label: 'Missing word', ok: typedWord === task.word, note: typedWord === task.word ? typedWord : 'you typed “' + typedWord + '”, it is ' + task.word },
          { label: 'Order', ok: orderOk ? true : (stray || short) ? false : null, note: orderOk ? '' : stray ? 'a word that does not belong was used' : short ? 'not all the words were used' : 'not the order of the source sentence; yours may still be right' }] : null,
        why: ok || typed ? '' : stray ? 'A word that does not belong was used.' : short ? 'Not all the words were used.' : 'Not the order of the source sentence. The app cannot tell whether yours is also right, so nothing is counted against you.' });
    };
    idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: typed ? { r: T(false) } : {}, sres: 'again', answer: '', tiles: true });
    check.addEventListener('click', go);
    const tog = el('input', { type: 'checkbox' }); tog.checked = st.glosses;
    tog.addEventListener('change', () => { st.glosses = tog.checked; document.body.classList.toggle('noglosses', !st.glosses); save(); });
    put(el('div', { class: 'prompt', text: typed ? 'Build the sentence. One word is missing: type it.' : 'Build the sentence.' }),
      el('div', { class: 'en', text: s.en }), rowEl, bankEl, inp, typed ? hintButton(task) : null, check, el('label', { class: 'toggle' }, tog, 'English on the tiles'));
    draw(); onEnter = go;
  }

  // is the word in what was typed as itself, and not only inside a longer word of the sentence (以 inside 可以)?
  function usesWord(v, task) {
    let t = v;
    if (task.sent) wordToks(task.sent).forEach(k => { if (k.w !== task.word && k.w.includes(task.word)) t = t.split(k.w).join(' '); });
    return t.includes(task.word);
  }

  // ---------- after an answer ----------
  function finish(task, out) {
    if (task.done) return;
    task.done = true;
    const w = task.word, before = rec(w), res = out.res || {};
    if (res.r && res.r.ok && !res.m) res.m = T(true, 'implied');     // producing a word implies recognising it
    st.counter++;
    st.retry = st.retry.filter(x => x.w !== w);
    const stageBefore = before.stage;
    const pred = {};          // the chance the app gave each part just before this answer
    Object.keys(res).forEach(p => { pred[p] = before.parts[p] ? +retr(before.parts[p], new Date()).toFixed(3) : null; });
    out.ev = log({ k: 'ans', w, forecast: task.forecast, type: task.type, part: task.part, reason: task.reason, sid: task.sent ? task.sent.id : null, rid: task.item ? task.item.id : undefined, sense: task.sense,
      verdict: out.verdict, res, sres: out.sres || null, ans: out.answer, shown: out.shown, picked: out.picked, typed: out.typed,
      ms: Date.now() - task.started, idk: !!out.idk, hint: !!task.hint, tapped: task.tapped,
      prior: !before.intro && stageBefore === 'none' && !task.hint,       // "knew it already" only counts without the hint
      pred, p: TASK[task.type] && !task.check ? +pRight(w, task.type, new Date()).toFixed(3) : null });
    // A miss of the word itself (not pinyin, not tile order): it is left alone for a while, and comes back once.
    // Missed twice in a sitting, it is put aside until later. A pinyin check changes none of this.
    st.sinceRead = task.type === 'read' ? 0 : (st.sinceRead || 0) + 1;
    st.sinceReading = (st.sinceReading || 0) + 1;
    st.asks = st.asks || {};
    Object.keys(st.asks).forEach(x => { if (Date.now() - st.asks[x].t > SITTING) delete st.asks[x]; });
    st.asks[w] = { n: (st.asks[w] ? st.asks[w].n : 0) + 1, t: st.asks[w] ? st.asks[w].t : Date.now() };
    st.cool = st.cool || {};
    Object.keys(st.cool).forEach(x => { if (Date.now() - st.cool[x].t > SITTING) delete st.cool[x]; });
    const missedWord = !task.check && (out.idk || Object.keys(res).some(p => !['u', 's', 't'].includes(p) && !res[p].ok));
    if (missedWord) {
      const c = st.cool[w] || { fails: 0 };
      c.fails++; c.t = Date.now(); c.until = st.counter + 8; st.cool[w] = c;
    } else if (out.verdict === 'right') delete st.cool[w];
    if (missedWord && st.cool[w].fails < 2 && K.w[w].stage !== 'wait') st.retry.push({ w, at: st.counter + 8 + rand(4) });
    if (task.slow && !st.retry.some(x => x.w === w) && K.w[w].stage !== 'wait') st.retry.push({ w, at: st.counter + 4 });      // "slower": this word comes round again soon
    st.recent.unshift({ w, type: task.type }); st.recent.length = Math.min(st.recent.length, 5);
    // a short sentence with a word to put in: half the time the same sentence comes straight back to be read, hidden and retyped
    if ((task.type === 'gap' || task.type === 'typedGap') && task.sent && !task.sent.long && !task.check && !missedWord && Math.random() < 0.5) follow.unshift({ step: 'retype', w, sent: task.sent });
    save();
    hist.push({ task, out }); if (hist.length > 30) hist.shift();
    viewing = -1;
    showResult(task, out);
  }

  // a feedback note is saved when you leave the box, press Enter in it, or press Next (on a phone the box can vanish
  // before it would otherwise be saved)
  // the quiet "Feedback" link under a result: flags (bad, dull, liked, too hard) and a note, about this exercise
  // short things to tick under Feedback, from what the learner has complained about so far
  const FLAGS = ['bad item', 'too easy', 'too hard', 'guessable without the Chinese', 'the English gives it away', 'marked unfairly', 'bad translation',
    'unclear', 'seen too often', 'dull', 'liked this'];
  function feedbackBits(about, previousWord) {
    const flagRow = el('div', { class: 'flags' });
    FLAGS.forEach(f => {
      const b = el('button', { text: f, onclick: () => { const on = b.classList.toggle('on'); log(Object.assign({ k: 'flag', flag: f, on }, about())); } });
      flagRow.append(b);
    });
    const note = el('input', { type: 'text', placeholder: 'note (optional)' });
    const flush = noteSaver(note, about);
    const more = el('div', { class: 'feedback', hidden: '' }, flagRow, previousWord ? null : el('div', { class: 'note' }, note));
    const link = el('button', { class: 'hint fb', text: previousWord ? 'Flags' : 'Feedback', 'aria-expanded': 'false',
      onclick: () => { more.hidden = !more.hidden; link.setAttribute('aria-expanded', String(!more.hidden)); } });
    if (previousWord) {
      note.placeholder = 'Feedback on ' + previousWord;
      note.setAttribute('aria-label', note.placeholder);
      // Writing a comment on the previous word should not inflate the next response time.
      note.addEventListener('focus', () => {
        const task = current, start = Date.now();
        note.addEventListener('blur', () => {
          if (current === task && !task.done) task.started += Date.now() - start;
        }, { once: true });
      });
      note.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        e.stopPropagation(); e.preventDefault();
        flush(); note.blur();
        main.querySelector('input[lang="zh-CN"]')?.focus();
      });
      return { flush, parts: [el('div', { class: 'note' }, note, link), more] };
    }
    return { flush, parts: [link, more] };
  }
  function noteSaver(note, about) {
    let saved = '';
    const flush = () => { const v = note.value.trim(); if (v && v !== saved) { saved = v; log(Object.assign({ k: 'note', note: v }, about())); toast('Note saved'); } };
    note.addEventListener('change', flush);
    return flush;
  }
  function showResult(task, out) {
    if (task.type === 'reading') return showReadingResult(task, out);
    const w = task.word, s = task.sent;
    // a question that tests more than one part shows each part's result on its own line
    const lines = out.idk ? null : out.lines;
    const mixed = out.verdict === 'wrong' && lines && lines.some(l => l.ok) && lines.some(l => l.ok === false);
    const cls = mixed ? 'partial' : out.verdict;
    const label = out.idk ? 'Here it is' : { right: 'Right', wrong: 'Wrong', partial: 'Partly right', unchecked: 'Not checked' }[cls];
    const parts = [el('div', { class: 'verdict ' + cls }, label, out.why ? el('span', { class: 'why', text: out.why }) : null,
      lines ? lines.map(l => el('div', { class: 'vline ' + (l.ok === null ? 'unk' : l.ok ? 'ok' : 'bad') },
        el('b', { text: (l.ok === null ? '? ' : l.ok ? '✓ ' : '✗ ') + l.label }), l.note ? ' — ' + l.note : '')) : null)];
    let miss = null;       // what you typed, in red; then the sentence once, with what yours lacked marked in it
    if (out.diff && s) {
      const d = diff(out.answer, normZh(s.zh));
      miss = d[2];
      parts.push(el('div', { class: 'muted small', text: 'You typed' }), d[0], el('div', { class: 'muted small', text: 'The sentence' }));
    }
    if (s) parts.push(sentView(s, { highlight: w, miss }), pinyinLine(s), el('div', { class: 'en', text: s.en }), ...phraseLines(s), alsoLine(s, w));
    else if (task.item) parts.push(readToks(task.item.t, { blank: task.at, fill: w }), enOf(task.item) ? el('div', { class: 'en small', text: enOf(task.item) }) : null);
    else {       // a question about the word alone still shows it in use
      const want = task.sense >= 0 ? sentsOf(w).filter(x => x[1] === task.sense) : [];
      want.concat(sentsOf(w).filter(x => !want.includes(x))).slice(0, 2).forEach(x => {
        parts.push(sentView(S[x[0]], { highlight: w }), pinyinLine(S[x[0]]), el('div', { class: 'en', text: S[x[0]].en }), ...phraseLines(S[x[0]]));
      });
    }
    const missed = out.idk || Object.keys(out.res || {}).some(p => p !== 'u' && !out.res[p].ok);
    parts.push(...wordCard(w, missed ? 'missed' : out.verdict === 'right' ? 'right' : out.verdict === 'unchecked' ? 'unchecked' : out.verdict === 'wrong' ? 'wrong' : null, out.ev).filter(Boolean));
    if (s) parts.push(el('div', { class: 'src', text: s.src === 'gw' ? 'Sentence: an example from the AllSet Learning Chinese Grammar Wiki (non-commercial use, with attribution).'
      : s.src === 'ted' ? 'Sentence: a subtitle line from a TED talk, with the English line it translates (OPUS TED2020; TED talks are CC BY-NC-ND). The pair was checked by a model, not by a person.'
      : 'Sentence: Tatoeba #' + s.id + ', by ' + s.by + ' (CC BY 2.0 FR).' }));
    // feedback is one quiet link; it opens the flags and the note
    const flagRow = el('div', { class: 'flags' });
    const names = (s ? ['bad sentence'] : []).concat(FLAGS.filter(f => f !== 'bad item'), out.tiles && out.verdict === 'unchecked' ? ['my order may also be right'] : []);
    names.forEach(f => {
      const b = el('button', { text: f, onclick: () => {
        const on = b.classList.toggle('on');
        log({ k: 'flag', w, flag: f, on, sid: s ? s.id : null, type: task.type, ans: out.answer });
      } });
      flagRow.append(b);
    });
    const note = el('input', { type: 'text', placeholder: 'note (optional)' });
    const flush = noteSaver(note, () => ({ w, sid: s ? s.id : null, type: task.type, ans: out.answer }));
    const more = el('div', { class: 'feedback', hidden: '' }, flagRow, el('div', { class: 'note' }, note));
    const link = el('button', { class: 'hint fb', text: 'Feedback', onclick: () => { more.hidden = !more.hidden; } });
    const next = () => { flush(); goForward(); };
    parts.push(el('button', { class: 'primary', text: 'Next', onclick: next }), careBar(w, null, flush), link, more);
    screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '', parts);
    onEnter = () => { if (document.activeElement === note) flush(); else next(); };
  }

  // ---------- reading: items from HSK 4 exam papers, marked by the paper's own answer key ----------
  // Four kinds: c = a gap with a word bank, o = three parts to put in order, p = a short passage with a question,
  // b = words to build into a sentence. They are not tied to one word: they are there for reading. Every word in them
  // can be clicked, and that is remembered as for any other word.
  const R = D.reading || [], GL = D.gloss || {}, READ_EVERY = 3;
  // A passage whose question runs straight on from the text ("……支持你。这段话主要谈：") gets a line break and a ★ before it.
  R.forEach(x => {
    if (x.k !== 'p' || x.t.includes('\n')) return;
    for (let i = x.t.length - 2; i > 0; i--) if (/[。！？…]$/.test(x.t[i])) { if (/[：:？?]$/.test(x.t.slice(i + 1).join(''))) x.t = x.t.slice(0, i + 1).concat(['\n', '★ '], x.t.slice(i + 1)); break; }
  });
  let follow = [];        // steps still to come on the passage just read
  // Turns go round: an HSK passage (p), a C3 dialogue (d), a film exchange (f), a gap with a word bank (c), three parts
  // in order (o), building a sentence (b). Passages, dialogues and films come up most.
  const KINDS = ['p', 'd', 'f', 'c', 'p', 'd', 'f', 'o', 'p', 'd', 'f', 'b'];
  const FILM = D.film || [];
  const kindOf = x => (x.src === 'C3' ? 'd' : x.k === 'n' ? 'f' : x.k);
  const isName = w => !byWord[w] && !!(D.gloss || {})[w] && D.gloss[w][2] === 'n';      // 李校长, 小张: a name, not a word to learn
  const isZh = w => /[一-鿿]/.test(w);
  const itemToks = x => (x.t || []).concat(...(x.parts || []), ...(x.ctx || []));
  function pickReading() {
    const now = Date.now(), DAY = 86400000;
    const ok = x => !K.retired['r:' + x.id];
    const ALL = R.concat(FILM);
    const fresh = ALL.filter(x => ok(x) && !K.read[x.id]);
    // done before: a missed one comes back after two days, a right one after two months
    const again = ALL.filter(x => ok(x) && K.read[x.id] && now - K.read[x.id].t > (K.read[x.id].last ? 60 : 2) * DAY);
    st.readTurn = (st.readTurn || 0) + 1;
    const kind = KINDS[st.readTurn % KINDS.length];
    const pool = [fresh.filter(x => kindOf(x) === kind), again.filter(x => kindOf(x) === kind), fresh, again].find(l => l.length);
    if (!pool) return null;
    // Of thirty taken at random: first the one that holds most words you are working on (up to three count), then the
    // one with the fewest other words you may not know.
    const mine = x => Math.min(3, new Set(itemToks(x).filter(w => byWord[w] && ['learning', 'wait'].includes(status(w)))).size);
    const hard = x => itemToks(x).filter(w => isZh(w) && (byWord[w] ? ['untouched', 'beyond'].includes(status(w)) : !!GL[w])).length / (itemToks(x).length || 1);
    const some = []; for (let i = 0; i < 30; i++) some.push(pool[rand(pool.length)]);
    return some.sort((a, b) => (mine(b) - mine(a)) || (hard(a) - hard(b)))[0];
  }
  function readToks(toks, opt) {
    opt = opt || {};
    const line = el('div', { class: 'sent rd' + (opt.cls ? ' ' + opt.cls : '') });
    toks.forEach((w, i) => {
      const gi = opt.gaps ? opt.gaps.indexOf(i) : -1;
      if (gi >= 0) { line.append(opt.gapEl(gi)); return; }
      if (opt.hide && i >= opt.hide[0] && i < opt.hide[1]) { if (i === opt.hide[0]) line.append(el('span', { class: 'gap wide', text: '　　　　' })); return; }
      if (i === opt.blank) { line.append(opt.fill ? el('span', { class: 'tok target filled', text: opt.fill }) : el('span', { class: 'gap', text: '　' })); return; }
      if (opt.mark && i >= opt.mark[0] && i < opt.mark[1] && isZh(w)) { line.append(wordEl('span', w, byWord[w] ? null : GL[w] ? { p: GL[w][0], g: GL[w][1] } : null, { class: 'tok target', text: w })); return; }
      if (w === '\n' || w === '¶') line.append(el('br'));
      else if (w === '＿') line.append(opt.fill ? el('span', { class: 'tok target filled', text: opt.fill }) : el('span', { class: 'gap', text: '　' }));
      else if (isZh(w)) line.append(wordEl('span', w, byWord[w] ? null : GL[w] ? { p: GL[w][0], g: GL[w][1] } : null, { class: 'tok' + (isName(w) ? ' name' : ''), text: w }));
      else line.append(w);
    });
    return line;
  }
  const PERMS = ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'];
  // Chinese text that came without word breaks (the options of a question): split into the longest words the app knows,
  // so that every word in an answer can be tapped and marked too
  function zhToks(text) {
    const out = [];
    for (let i = 0; i < text.length;) {
      let n = Math.min(4, text.length - i);
      while (n > 1 && !byWord[text.slice(i, i + n)] && !GL[text.slice(i, i + n)]) n--;
      out.push(text.slice(i, i + n)); i += n;
    }
    return out;
  }
  const answerLine = (text, cls, toks) => readToks(toks || zhToks(text), { cls: 'answerline ' + (cls || '') });
  // English for an exam item (a model's translation, prepared beforehand; the papers have none). Behind a button
  // while the question is open, and pressing it is recorded.
  const enOf = item => (item.k === 'o' ? (item.ep ? item.a.split('').map(c => item.ep[c]).join(' ') : '') : item.en) || '';
  function englishButton(task, text) {
    if (!text) return '';
    const b = el('button', { class: 'hint', text: 'English', onclick: () => { task.en = true; b.replaceWith(el('div', { class: 'en small', text })); } });
    return b;
  }
  // After a passage's own question, up to two more steps on the same passage: type a word of it that you are working
  // on, then type one of its sentences from memory.
  // the passage of an exam item without its question: items that share it are the paper's questions on one passage
  const passageOf = x => { const t = x.t.join('').split('\n★')[0]; const m = t.match(/^([\s\S]*[。！？…”])([^。！？…”]+[：:？?])$/); return (m ? m[1] : t).trim(); };
  const SAME = {};
  R.filter(x => x.k === 'p').forEach(x => { (SAME[passageOf(x)] = SAME[passageOf(x)] || []).push(x); });
  function planFollow(item, asked) {
    follow = [];
    if (item.k !== 'p') return;
    const body = item.t.indexOf('\n') > 0 ? item.t.slice(0, item.t.indexOf('\n')) : item.t;
    // 1. the paper's other questions on the same passage (not when they were all asked together on the first screen)
    if (!asked) (SAME[passageOf(item)] || []).filter(x => x.id !== item.id && !K.retired['r:' + x.id]).forEach(x => follow.push({ step: 'more', item: x }));
    // 2. three words of the passage taken out, to put back from a bank (with one word that does not belong): words of
    //    level 3 to 5 that occur once, the ones you are working on or want first, then level 4 words not met yet
    const pref = w => (['learning', 'wait'].includes(status(w)) || (K.w[w] && K.w[w].want > 0)) ? 0 : status(w) === 'untouched' ? 1 : 2;
    const pool = [...new Set(body.filter(w => byWord[w] && byWord[w].lv >= 3 && byWord[w].lv <= 5 && body.indexOf(w) === body.lastIndexOf(w) && !['easy', 'drop'].includes(status(w))))]
      .sort((a, b) => pref(a) - pref(b) || rand(3) - 1);
    const bank = [];
    for (const w of pool) { if (bank.length < 3 && bank.every(b => Math.abs(body.indexOf(b) - body.indexOf(w)) > 2)) bank.push(w); }
    bank.sort((a, b) => body.indexOf(a) - body.indexOf(b));
    if (bank.length >= 2 && ease() <= 0) follow.push({ step: 'bank', item, ws: bank, at: bank.map(w => body.indexOf(w)) });
    const rank = w => ({ learning: 0, wait: 1, resting: 2, known: 3, untouched: 4 })[status(w)];
    const inBank = new Set(bank);
    const cands = [...new Set(body.filter(w => byWord[w] && byWord[w].lv === D.level && rank(w) != null && body.indexOf(w) === body.lastIndexOf(w) && !inBank.has(w)))].sort((a, b) => rank(a) - rank(b));
    if (cands.length) follow.push({ step: 'word', item, w: cands[0], at: body.indexOf(cands[0]) });
    // a sentence of 8 to 24 characters that is not the first one
    const ends = []; body.forEach((w, i) => { if (/[。！？]/.test(w)) ends.push(i); });
    const spans = ends.map((e, k) => [k ? ends[k - 1] + 1 : 0, e]).filter((sp, k) => k > 0);
    const fit = spans.filter(sp => { const n = normZh(body.slice(sp[0], sp[1]).join('')).length; return n >= 8 && n <= 24 && !/[0-9０-９A-Za-z]/.test(body.slice(sp[0], sp[1]).join('')); });
    // (A step that hid one sentence to type from memory was taken out on 15 October: the learner reads for meaning, not to memorise.)
  }
  function showFollow(f) {
    const item = f.item;
    if (f.step === 'retype') return showTask({ word: f.w, type: 'retype', part: 'u', reason: null, extra: false, check: false, sent: f.sent, sense: -1, started: Date.now(), done: false });
    if (f.step === 'more') return showReading(item, true);
    if (f.step === 'bank') {
      const task = current = { word: null, type: 'reading', item, step: 'bank', ws: f.ws, at: f.at, started: Date.now(), done: false };
      anticipate(task);
      const odd = distractorWords(f.ws[0], 1, new Set(item.t)).map(x => x.w);
      const bank = shuffle(f.ws.concat(odd)), filled = f.ws.map(() => null);
      const host = el('div'), chips = el('div', { class: 'chips bankchips' });
      const draw = () => {
        host.replaceChildren(readToks(item.t, { gaps: f.at, gapEl: gi => filled[gi]
          ? el('span', { class: 'gap filledgap', text: filled[gi], onclick: () => { filled[gi] = null; draw(); } })
          : el('span', { class: 'gap numgap', text: '①②③'[gi] }) }));
        chips.replaceChildren(...bank.map(w => el('button', { class: 'chip zh', text: w, disabled: filled.includes(w) ? '' : null, onclick: () => {
          const gi = filled.indexOf(null); if (gi < 0) return; filled[gi] = w; draw();
        } })));
        [...chips.children].forEach((c, i) => { c.disabled = filled.includes(bank[i]); });
      };
      const go = () => {
        if (filled.includes(null)) return;
        const ms = Date.now() - task.started, refs = [];
        f.ws.forEach((w, i) => {
          const ok = filled[i] === w, before = rec(w);
          refs.push(log({ k: 'ans', w, forecast: task.gaps.get(w), type: 'gap', part: 'm', reason: before.stage === 'none' && !before.started ? 'findout' : null, sid: null, rid: item.id, step: 'bank',
            verdict: ok ? 'right' : 'wrong', res: { m: T(ok, 'choice') }, ans: filled[i], shown: bank, ms, p: +pRight(w, 'gap', new Date()).toFixed(3) }));
        });
        st.counter += f.ws.length - 1;
        finishReading(task, { ok: filled.every((w, i) => w === f.ws[i]), ans: filled.join(','), filled: filled.slice(), refs: refs.filter(e => e.verdict !== 'right') });
      };
      idkNow = () => finishReading(task, { ok: false, idk: true, ans: '', filled: f.ws.map(() => '') });
      draw();
      screen('reading · gaps', el('div', { class: 'prompt', text: 'The same passage with words taken out. Tap the words in order: ① first. (One word does not belong.)' }),
        host, chips, el('button', { class: 'primary', text: 'Check', onclick: go }), idkButton());
      onEnter = go;
      return;
    }
    if (f.step === 'word') {
      const task = current = { word: f.w, type: 'typedGap', part: 'r', reason: null, extra: false, check: false, sent: null, sense: -1, started: Date.now(), done: false, item, at: f.at };
      anticipate(task);
      const inp = textInput('the missing word, in characters');
      const go = () => {
        const v = normZh(inp.value); if (!v) return;
        const ok = v === f.w;
        if (!ok && byWord[v] && overlaps(byWord[v], byWord[f.w])) return finish(task, { verdict: 'unchecked', res: {}, answer: v,
          lines: [{ label: v, ok: null, note: 'has a meaning in common with this one, so it is not counted as wrong. The word wanted here was ' + f.w }] });
        finish(task, { verdict: ok ? 'right' : 'wrong', res: ok ? { r: T(true), s: T(true) } : { r: T(false) }, answer: v });
      };
      idkNow = () => finish(task, { verdict: 'wrong', idk: true, res: { r: T(false) }, answer: '' });
      screen('reading · step 2', el('div', { class: 'prompt', text: 'The same passage with a word taken out. Type it.' }), readToks(item.t, { blank: f.at }),
        el('div', { class: 'muted small', text: 'Missing word: ' + byWord[f.w].short }), inp, hintButton(task), el('button', { class: 'primary', text: 'Check', onclick: go }), idkButton());
      onEnter = go; inp.focus();
    } else {
      const task = current = { word: null, type: 'reading', item, step: 'sentence', span: f.span, started: Date.now(), done: false };
      anticipate(task);
      const want = item.t.slice(f.span[0], f.span[1]).join(''), inp = textInput('the missing sentence');
      const names = [...new Set(item.t.slice(f.span[0], f.span[1]).filter(w => !byWord[w] && GL[w] && /^[A-Z]/.test(GL[w][0])))];
      const go = () => { const v = normZh(inp.value); if (!v) return; finishReading(task, { ok: v === normZh(want), ans: v }); };
      idkNow = () => finishReading(task, { ok: false, idk: true, ans: '' });
      screen('reading · last step', el('div', { class: 'prompt', text: 'The same passage with one sentence taken out. Type that sentence from memory.' }), readToks(item.t, { hide: f.span }),
        inp, names.length ? el('div', { class: 'names' }, names.map(n => el('button', { class: 'chip name', text: n, onclick: () => { inp.value += n; inp.focus(); } }))) : '',
        el('button', { class: 'primary', text: 'Check', onclick: go }), idkButton());
      onEnter = go; inp.focus();
    }
  }
  // ---------- a passage: the paper's questions on it, all at once; then the steps that take words out of it ----------
  // First screen: the passage and every question the paper asks on it (one or two), one "Check". Then, one at a time
  // (as the learner liked on 15 October): three words to put back from a bank, a word to type, a sentence to type
  // from memory (planFollow; fewer when "simpler" is on).
  function passageParts(item) {
    const body = item.t.indexOf('\n') > 0 ? item.t.slice(0, item.t.indexOf('\n')) : item.t;
    const qs = [item].concat((SAME[passageOf(item)] || []).filter(x => x.id !== item.id && !K.retired['r:' + x.id]));
    const pref = w => (['learning', 'wait'].includes(status(w)) || (K.w[w] && K.w[w].want > 0)) ? 0 : status(w) === 'untouched' ? 1 : 2;
    const pool = [...new Set(body.filter(w => byWord[w] && byWord[w].lv >= 3 && byWord[w].lv <= 5 && body.indexOf(w) === body.lastIndexOf(w) && !['easy', 'drop'].includes(status(w))))]
      .sort((a, b) => pref(a) - pref(b) || rand(3) - 1);
    const rank = w => ({ learning: 0, wait: 1, resting: 2, known: 3, untouched: 4 })[status(w)];
    const typed = [...new Set(body.filter(w => byWord[w] && byWord[w].lv === D.level && rank(w) != null && body.indexOf(w) === body.lastIndexOf(w)))].sort((a, b) => rank(a) - rank(b))[0] || null;
    const ws = [];
    if (ease() <= 0) for (const w of pool) { if (ws.length < 3 && w !== typed && ws.concat(typed ? [typed] : []).every(b => Math.abs(body.indexOf(b) - body.indexOf(w)) > 2)) ws.push(w); }
    ws.sort((a, b) => body.indexOf(a) - body.indexOf(b));
    return { body, qs, ws: ws.length >= 2 ? ws : [], tw: typed, tat: typed ? body.indexOf(typed) : -1 };
  }
  const NUM = '①②③④⑤';
  function showPassage(item, again) {
    const p0 = again || passageParts(item), parts = Object.assign({}, p0, { ws: [], tw: null, tat: -1 });      // the gaps come in the later steps
    const task = current = { word: null, type: 'reading', item, multi: true, parts, started: Date.now(), done: false };
    anticipate(task);
    follow = [];
    const ws = parts.ws, at = ws.map(w => parts.body.indexOf(w));
    const odd = ws.length ? distractorWords(ws[0], 1, new Set(item.t)).map(x => x.w) : [];
    const bank = shuffle(ws.concat(odd)), filled = ws.map(() => null), chosen = parts.qs.map(() => null);
    const host = el('div'), chips = el('div', { class: 'chips bankchips' });
    const tn = ws.length;          // the typed word's number comes after the bank's
    const draw = () => {
      host.replaceChildren(readToks(parts.body, { gaps: at.concat(parts.tw ? [parts.tat] : []), gapEl: gi => gi === tn
        ? el('span', { class: 'gap numgap', text: NUM[gi] })
        : filled[gi] ? el('span', { class: 'gap filledgap', text: filled[gi], onclick: () => { filled[gi] = null; draw(); } }) : el('span', { class: 'gap numgap', text: NUM[gi] }) }));
      chips.replaceChildren(...bank.map(w => el('button', { class: 'chip zh', text: w, onclick: () => { const gi = filled.indexOf(null); if (gi < 0) return; filled[gi] = w; draw(); } })));
      [...chips.children].forEach((c, i) => { c.disabled = filled.includes(bank[i]); });
    };
    const inp = parts.tw ? textInput('the missing word, in characters') : null, hintTask = { word: parts.tw };
    const qblocks = parts.qs.map((q, qi) => {
      const line = q.t.slice(q.t.indexOf('\n') + 1).join('').replace(/^★\s*/, '');
      const box = el('div', { class: 'choices' + (q.o.every(o => o.length <= 4) ? ' two' : '') });
      q.o.forEach((o, oi) => box.append(el('button', { class: 'choice zh', text: o, onclick: () => { chosen[qi] = oi; [...box.children].forEach((b, k) => b.classList.toggle('picked', k === oi)); } })));
      return el('div', { class: 'qblock' }, el('div', { class: 'qline' }, el('b', { text: (parts.qs.length > 1 ? 'Question ' + (qi + 1) + '  ' : '') }), readToks(q.t.slice(q.t.indexOf('\n') + 2))), box);
    });
    const go = () => {
      const ms = Date.now() - task.started, out = { filled: filled.slice(), typed: inp ? normZh(inp.value) : '', chosen: chosen.slice(), refs: [] };
      ws.forEach((w, i) => {
        const ok = filled[i] === w, before = rec(w);
        log({ k: 'ans', w, forecast: task.gaps.get(w), type: 'gap', part: 'm', reason: before.stage === 'none' && !before.started ? 'findout' : null, sid: null, rid: item.id, step: 'bank',
          verdict: ok ? 'right' : 'wrong', res: { m: T(ok, 'choice') }, ans: filled[i] || '', shown: bank, ms, p: +pRight(w, 'gap', new Date()).toFixed(3) });
      });
      if (parts.tw) {
        const v = out.typed, ok = v === parts.tw, before = rec(parts.tw);
        const near = !ok && v && byWord[v] && overlaps(byWord[v], byWord[parts.tw]);
        out.typedMark = ok ? 'right' : near ? 'unchecked' : 'wrong';
        log({ k: 'ans', w: parts.tw, forecast: task.typed, type: 'typedGap', part: 'r', reason: before.stage === 'none' && !before.started ? 'findout' : null, sid: null, rid: item.id, step: 'typed',
          verdict: out.typedMark, res: ok ? { r: T(true), s: T(true), m: T(true, 'implied') } : near ? {} : { r: T(false) }, ans: v, ms, hint: !!hintTask.hint, p: +pRight(parts.tw, 'typedGap', new Date()).toFixed(3) });
      }
      parts.qs.forEach((q, qi) => { const e = log({ k: 'read', forecast: task.questions[qi], rid: q.id, kind: 'p', src: q.src, step: qi ? 'more' : null, ok: chosen[qi] === q.a, ans: chosen[qi] == null ? '' : q.o[chosen[qi]], ms, idk: chosen[qi] == null, en: !!task.en }); if (!e.ok) out.refs.push(e); });
      task.done = true; st.counter += ws.length + (parts.tw ? 1 : 0) + parts.qs.length; st.sinceReading = 0;
      planFollow(item, true); save();
      hist.push({ task, out }); if (hist.length > 30) hist.shift();
      viewing = -1;
      showPassageResult(task, out);
    };
    idkNow = () => { inp && (inp.value = ''); filled.fill(null); chosen.fill(null); go(); };
    draw();
    screen('reading', el('div', { class: 'prompt', text: 'Read the passage. ' + (ws.length ? 'Put back ' + NUM.slice(0, ws.length).split('').join(' ') + ' from the words below (one does not belong). ' : '') +
        (parts.tw ? 'Type the missing word ' + NUM[tn] + '. ' : '') + 'Then answer the question' + (parts.qs.length > 1 ? 's.' : '.') }),
      host, englishButton(task, enOf(item)), ws.length ? chips : '',
      parts.tw ? el('div', { class: 'typedline' }, el('span', { class: 'muted small', text: NUM[tn] + '  ' + byWord[parts.tw].short }), inp, hintButton(hintTask)) : '',
      qblocks, el('button', { class: 'primary', text: 'Check', onclick: go }), idkButton());
  }
  function showPassageResult(task, out) {
    const fb = feedbackBits(() => ({ rid: task.item.id, step: 'questions' }));
    const item = task.item, parts = task.parts, ws = parts.ws, tn = ws.length;
    const marks = ws.map((w, i) => out.filled[i] === w).concat(parts.tw ? [out.typedMark === 'right'] : []).concat(parts.qs.map((q, qi) => out.chosen[qi] === q.a));
    const n = marks.filter(Boolean).length;
    const gapEl = gi => {
      const w = gi === tn ? parts.tw : ws[gi], put = gi === tn ? out.typed : out.filled[gi];
      const ok = gi === tn ? out.typedMark === 'right' : put === w;
      return el('span', { class: 'tok filled ' + (ok ? 'okgap' : gi === tn && out.typedMark === 'unchecked' ? '' : 'badgap') }, wordEl('span', w, null, { text: w }), put && !ok ? el('sup', { text: ' not ' + put }) : null);
    };
    screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '',
      el('div', { class: 'verdict ' + (n === marks.length ? 'right' : 'wrong') }, n === marks.length ? 'Right' : marks.length === 1 ? 'Wrong' : n + ' of ' + marks.length + ' right'),
      readToks(parts.body, { gaps: ws.map(w => parts.body.indexOf(w)).concat(parts.tw ? [parts.tat] : []), gapEl }),
      enOf(item) ? el('div', { class: 'en small', text: enOf(item).split('\n★')[0] }) : '',
      parts.qs.map((q, qi) => el('div', { class: 'qblock' },
        el('div', { class: 'qline' }, readToks(q.t.slice(q.t.indexOf('\n') + 2))),
        el('div', { class: 'vline ' + (out.chosen[qi] === q.a ? 'ok' : 'bad') }, el('b', { text: out.chosen[qi] === q.a ? '✓ ' : '✗ ' }), answerLine(q.o[q.a], '', q.ot && q.ot[q.a]),
          out.chosen[qi] != null && out.chosen[qi] !== q.a ? [' you chose ', answerLine(q.o[out.chosen[qi]], '', q.ot && q.ot[out.chosen[qi]])] : out.chosen[qi] == null ? ' not answered' : '',
          q.eo ? el('span', { class: 'muted small', text: '  (' + q.eo[q.a] + ')' }) : null))),
      ws.length || parts.tw ? el('div', { class: 'small also' }, ws.concat(parts.tw ? [parts.tw] : []).flatMap((w, i) => [i ? ' · ' : '', el('b', { class: 'zh', text: w }), ' ' + readings(w) + ' ' + byWord[w].short])) : '',
      ...grammarLines(item.g),
      el('div', { class: 'muted small', text: 'English by a model, prepared beforehand; the paper has none.' }),
      n < marks.length ? okayBar(out.refs) : null,
      el('div', { class: 'src', text: paperLine(item, parts.qs) }),
      el('button', { class: 'primary', text: 'Next', onclick: () => { fb.flush(); goForward(); } }), careBar(null, task.item.id, fb.flush), fb.parts);
    onEnter = () => { fb.flush(); goForward(); };
  }
  // where an exam-style item comes from, for the result screen
  function paperLine(item, qs) {
    if (item.src === 'C3') return 'A dialogue and question from Chinese-as-a-foreign-language exams, from the C3 collection (github.com/nlpdata/c3, for research use). English by a model.';
    if (item.src === 'film') return 'Film subtitles (OPUS OpenSubtitles 2018). The lines were checked and translated by a model, not by a person.';
    const paper = (D.papers || {})[item.src] || {};
    return 'HSK 4 paper ' + item.src + ', question' + (qs && qs.length > 1 ? 's ' + qs.map(q => q.id.split('-')[1]).join(' and ') : ' ' + item.id.split('-')[1]) +
      (paper.official ? '' : ' (from a mock test said to be based on that paper)') + '. Tap any word for its pinyin and meaning.';
  }
  // ---------- film: three lines of a film, then "which line comes next?" or "what does the next line mean?" ----------
  // lines of the same speaker run on in one block, with no gaps; each speaker has a colour. lines: [{ sp, zh: tokens, en?, cls? }]
  function filmBlocks(lines) {
    const groups = [];
    lines.forEach(l => {
      const sp = l.sp && l.sp !== '?' ? l.sp : '?', g = groups[groups.length - 1];
      if (g && g.sp === sp) g.lines.push(l); else groups.push({ sp, lines: [l] });
    });
    return groups.map(g => el('div', { class: 'filmblock sp-' + (g.sp === '?' ? 'q' : (g.sp.charCodeAt(0) - 65) % 6) },
      g.sp !== '?' ? el('b', { class: 'speaker', text: g.sp }) : null,
      g.lines.map(l => readToks(l.zh, { cls: l.cls })),
      g.lines.some(l => l.en) ? el('div', { class: 'en small', text: g.lines.map(l => l.en).filter(Boolean).join(' ') }) : null));
  }
  function showFilm(item, mode) {
    // "which line comes next?" was dropped on 21 October: from a few lines of a film the next one is guesswork (your notes)
    mode = mode || 'mean';
    const task = current = { word: null, type: 'reading', item, film: mode, step: 'film-' + mode, started: Date.now(), done: false };
    anticipate(task);
    follow = [];
    // who says each line (A, B, ...), as a model judged it: subtitles do not say
    const sp = i => item.sp && item.sp[i];
    const ctx = el('div', { class: 'filmctx' }, filmBlocks(item.ctx.map((c, i) => ({ sp: sp(i), zh: c }))));
    const pick = i => finishReading(task, { ok: i === item.a, ans: mode === 'next' ? item.o[i].join('') : item.en.o[i], pick: i });
    let choices;
    if (mode === 'next') {
      choices = el('div', { class: 'choices' }, item.o.map((o, i) => el('button', { class: 'choice zh', text: o.join(''), onclick: () => pick(i) })));
      screen('reading', el('div', { class: 'prompt', text: 'Three lines from a film. Which line comes next?' + (item.sp && item.sp[3] && item.sp[3] !== '?' ? ' (said by ' + item.sp[3] + ')' : '') }), ctx, choices, idkButton());
    } else {
      choices = el('div', { class: 'choices' }, item.en.o.map((o, i) => el('button', { class: 'choice', text: o, onclick: () => pick(i) })));
      screen('reading', el('div', { class: 'prompt', text: 'Three lines from a film and the one that came next. What does that last line mean?' }),
        el('div', { class: 'filmctx' }, filmBlocks(item.ctx.map((c, i) => ({ sp: sp(i), zh: c })).concat([{ sp: sp(3), zh: item.o[item.a], cls: 'last' }]))), choices, idkButton());
    }
    onDigit = pick;
    idkNow = () => finishReading(task, { ok: false, idk: true, ans: '' });
  }
  function showFilmResult(task, out) {
    const item = task.item, right = item.o[item.a];
    const fb = feedbackBits(() => ({ rid: item.id, step: task.step, ans: out.ans })), flush = fb.flush;
    screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '',
      el('div', { class: 'verdict ' + (out.idk ? 'unchecked' : out.ok ? 'right' : 'wrong') }, out.idk ? 'Here it is' : out.ok ? 'Right' : 'Wrong'),
      el('div', { class: 'filmctx' }, filmBlocks(item.ctx.map((c, i) => ({ sp: item.sp && item.sp[i], zh: c, en: item.en.ctx[i] }))
        .concat([{ sp: item.sp && item.sp[3], zh: right, cls: 'ok last', en: item.en.o[item.a] }]))),
      !out.ok && !out.idk && out.pick != null ? el('div', { class: 'small muted' }, 'You chose: ', readToks(item.o[out.pick]), ' ' + item.en.o[out.pick]) : null,
      !out.ok && !out.idk ? okayBar(out.refs) : null,
      el('div', { class: 'src', text: paperLine(item) }),
      el('button', { class: 'primary', text: 'Next', onclick: () => { flush(); goForward(); } }), careBar(null, item.id, flush), fb.parts);
    onEnter = () => { flush(); goForward(); };
  }
  function showReading(item, inFollow) {
    if (item.k === 'n') return showFilm(item);
    if (item.k === 'p' && !inFollow) return showPassage(item);
    const task = current = { word: null, type: 'reading', item, step: inFollow ? 'more' : null, started: Date.now(), done: false };
    anticipate(task);
    if (!inFollow) planFollow(item);
    const done = (ok, ans) => finishReading(task, { ok, ans });
    idkNow = () => finishReading(task, { ok: false, idk: true, ans: '' });
    const kids = [];
    if (item.k === 'c' || item.k === 'p') {
      const answer = i => done(i === item.a, item.o[i]);
      kids.push(el('div', { class: 'prompt', text: item.k === 'c' ? 'Which word goes in the gap?' : 'Read this, then answer.' }), readToks(item.t), englishButton(task, item.k === 'p' ? enOf(item) : ''),
        el('div', { class: 'choices' + (item.k === 'c' ? ' two' : '') }, item.o.map((o, i) => el('button', { class: 'choice zh', text: o, onclick: () => answer(i) }))));
      onDigitNext = answer;
    } else if (item.k === 'o') {
      // The order alone can often be guessed from the shape of the parts ("大家都知道" comes first). So, where the English
      // of the parts is there, each English line is also matched to its part: that needs the Chinese understood.
      let order = null;
      const match = {}, eng = [];      // (matching each part to its English was taken out on 21 October: the English gave the order away)
      const permBox = el('div', { class: 'choices three' }, PERMS.map(o => el('button', { class: 'choice', text: o, onclick: e => {
        order = o; [...permBox.children].forEach(b => b.classList.toggle('picked', b === e.currentTarget)); } })));
      const matchRows = eng.map(c => {
        const row = el('div', { class: 'matchbtns' }, ['A', 'B', 'C'].map(x => el('button', { class: 'choice', text: x, onclick: e => {
          match[c] = x; [...row.children].forEach(b => b.classList.toggle('picked', b === e.currentTarget)); } })));
        return el('div', { class: 'matchrow' }, el('div', { class: 'en small', text: item.ep[c] }), row);
      });
      const go = () => {
        if (!order) return;
        const matchOk = eng.every(c => match[c] === c);
        finishReading(task, { ok: order === item.a && matchOk, ans: order + (eng.length ? ' ' + eng.map(c => c + '=' + (match[c] || '-')).join(',') : ''), order, match, orderOk: order === item.a, matchOk, eng });
      };
      kids.push(el('div', { class: 'prompt', text: 'These three parts make one passage. Which order?' + (eng.length ? ' And which part does each English line translate?' : '') }),
        item.parts.map((p, i) => el('div', { class: 'part3' }, el('b', { text: 'ABC'[i] }), readToks(p))), permBox,
        eng.length ? [el('div', { class: 'small muted', text: 'Which part is this?' }), matchRows] : [], el('button', { class: 'primary', text: 'Check', onclick: go }));
      onEnterNext = go;
    } else {
      const picked = [], bank = item.o.map((w, i) => ({ w, i })).sort(() => Math.random() - 0.5);
      const row = el('div', { class: 'row' }), pool = el('div', { class: 'bank' });
      const draw = () => {
        row.replaceChildren(...picked.map(t => el('button', { class: 'tile zh', text: t.w, onclick: () => { picked.splice(picked.indexOf(t), 1); bank.push(t); draw(); } })));
        pool.replaceChildren(...bank.map(t => el('button', { class: 'tile zh', text: t.w, onclick: () => { bank.splice(bank.indexOf(t), 1); picked.push(t); draw(); } })));
      };
      const go = () => { if (bank.length) return; const ans = picked.map(t => t.w).join(''); done(normZh(ans) === normZh(item.a), ans); };
      draw();
      kids.push(el('div', { class: 'prompt', text: 'Make one sentence from these.' }), row, pool, el('button', { class: 'primary', text: 'Check', onclick: go }));
      onEnterNext = go;
    }
    screen('reading', ...kids.flat(), idkButton());
    onEnter = onEnterNext; onDigit = onDigitNext; onEnterNext = onDigitNext = null;
  }
  let onEnterNext = null, onDigitNext = null;
  function finishReading(task, out) {
    if (task.done) return;
    task.done = true;
    const item = task.item;
    st.counter++; st.sinceReading = 0;
    out.refs = (out.refs || []).concat([log({ k: 'read', forecast: task.forecast, rid: item.id, kind: item.k, src: item.src, step: task.step || null, ok: !!out.ok, ans: out.ans, ms: Date.now() - task.started, idk: !!out.idk, en: !!task.en })]);
    if (task.film === 'mean') {       // then the last line once more, with one word of it to type (the one most worth learning)
      const toks = item.o[item.a], rank = w => (byWord[w].lv === D.level ? 0 : byWord[w].lv >= 3 ? 1 : 2) + (['easy', 'drop', 'known'].includes(status(w)) ? 5 : 0);
      const cand = toks.map((w, i) => ({ w, i })).filter(x => isZh(x.w) && byWord[x.w] && toks.indexOf(x.w) === toks.lastIndexOf(x.w)).sort((a, b) => rank(a.w) - rank(b.w));
      follow = cand.length && rank(cand[0].w) < 5 ? [{ step: 'word', item: { id: item.id, k: 'n', src: 'film', t: toks, en: item.en.o[item.a] }, w: cand[0].w, at: cand[0].i }] : [];
    }
    save();
    hist.push({ task, out }); if (hist.length > 30) hist.shift();
    viewing = -1;
    showReadingResult(task, out);
  }
  function showReadingResult(task, out) {
    if (task.multi) return showPassageResult(task, out);
    if (task.film) return showFilmResult(task, out);
    const item = task.item, paper = (D.papers || {})[item.src] || {};
    if (task.step === 'bank') {            // the words put back: each gap right or wrong, the passage whole again
      const fbb = feedbackBits(() => ({ rid: item.id, step: 'bank' }));
      const n = task.ws.filter((w, i) => out.filled[i] === w).length;
      screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '',
        el('div', { class: 'verdict ' + (out.idk ? 'unchecked' : out.ok ? 'right' : 'wrong') }, out.idk ? 'Here it is' : out.ok ? 'Right' : n + ' of ' + task.ws.length + ' right'),
        readToks(item.t, { gaps: task.at, gapEl: gi => el('span', { class: 'tok filled ' + (out.filled[gi] === task.ws[gi] ? 'okgap' : 'badgap') }, wordEl('span', task.ws[gi], null, { text: task.ws[gi] }),
          out.filled[gi] && out.filled[gi] !== task.ws[gi] ? el('sup', { text: ' not ' + out.filled[gi] }) : null) }),
        enOf(item) ? el('div', { class: 'en small', text: enOf(item) }) : '',
        el('div', { class: 'small also' }, task.ws.map((w, i) => [i ? ' · ' : '', el('b', { class: 'zh', text: w }), ' ' + readings(w) + ' ' + byWord[w].short]).flat()),
        !out.ok && !out.idk ? okayBar(out.refs) : null,
        el('button', { class: 'primary', text: 'Next', onclick: () => { fbb.flush(); goForward(); } }), fbb.parts);
      onEnter = () => { fbb.flush(); goForward(); };
      return;
    }
    if (task.step === 'sentence') {        // the sentence typed from memory: the same, or shown against the passage's own
      const want = item.t.slice(task.span[0], task.span[1]).join('');
      const d = out.ok || out.idk ? null : diff(out.ans, normZh(want));
      screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '',
        el('div', { class: 'verdict ' + (out.idk ? 'unchecked' : out.ok ? 'right' : 'unchecked') }, out.idk ? 'Here it is' : out.ok ? 'Right' : 'Not checked',
          d ? el('span', { class: 'why', text: 'Not the passage\'s own sentence. Yours may also be good Chinese; the app cannot tell.' }) : null),
        d ? [el('div', { class: 'muted small', text: 'You typed' }), d[0]] : [], readToks(item.t, { mark: task.span }), enOf(item) ? el('div', { class: 'en small', text: enOf(item) }) : '',
        el('div', { class: 'src', text: 'HSK 4 paper ' + item.src + ', question ' + item.id.split('-')[1] + '.' }),
        el('button', { class: 'primary', text: 'Next', onclick: goForward }));
      onEnter = goForward;
      return;
    }
    const right = item.k === 'c' || item.k === 'p' ? item.o[item.a] : item.a;
    const parts = [el('div', { class: 'verdict ' + (out.idk ? 'unchecked' : out.ok ? 'right' : 'wrong') }, out.idk ? 'Here it is' : out.ok ? 'Right' : 'Wrong',
      !out.ok && !out.idk && item.k === 'b' ? el('span', { class: 'why', text: 'Not the sentence in the paper\'s answer key.' }) : null)];
    if (!out.ok && !out.idk) parts.push(el('div', { class: 'muted small', text: 'Your answer' }), el('div', { class: 'yours typed', text: out.ans }));
    if (item.k === 'c') parts.push(readToks(item.t, { fill: right }), el('div', { class: 'small muted', text: 'The words to choose from:' }), answerLine(item.o.join('　')));
    else if (item.k === 'p') parts.push(readToks(item.t), answerLine(right, 'ok', item.ot && item.ot[item.a]));
    else if (item.k === 'o') parts.push(el('div', { class: 'muted small', text: 'The order is ' + right.split('').join(', ') + (out.order && out.order !== item.a ? ' (you chose ' + out.order.split('').join(', ') + ')' : '') +
        (out.eng && out.eng.length ? '. Matching the English: ' + out.eng.filter(c => out.match[c] === c).length + ' of 3 right' + (out.matchOk ? '' : ' (' + out.eng.map(c => (item.ep[c] || '').slice(0, 24) + '… is ' + c).join('; ') + ')') : '') }),
      readToks([].concat(...right.split('').map((c, i) => (i ? ['，'] : []).concat(item.parts['ABC'.indexOf(c)]))).concat(['。'])));
    else parts.push(readToks(item.t));
    if (enOf(item)) parts.push(el('div', { class: 'en small', text: enOf(item) }), item.k === 'p' && item.eo ? el('div', { class: 'small muted', text: 'Answer: ' + item.eo[item.a] }) : null,
      el('div', { class: 'muted small', text: 'English by a model, prepared beforehand; the paper has none.' }));
    parts.push(...grammarLines(item.g));
    if (!out.ok && !out.idk) parts.push(okayBar(out.refs));
    if (item.x) parts.push(el('div', { class: 'small explain' }, item.x, el('div', { class: 'muted', text: 'This explanation comes with the transcription of the paper, not from the paper. It has not been checked.' })));
    parts.push(el('div', { class: 'src', text: paperLine(item) }));
    const flagRow = el('div', { class: 'flags' });
    FLAGS.forEach(f => {
      const b = el('button', { text: f, onclick: () => { const on = b.classList.toggle('on'); log({ k: 'flag', rid: item.id, flag: f, on }); } });
      flagRow.append(b);
    });
    const note = el('input', { type: 'text', placeholder: 'note (optional)' });
    const flush = noteSaver(note, () => ({ rid: item.id, ans: out.ans }));
    const more = el('div', { class: 'feedback', hidden: '' }, flagRow, el('div', { class: 'note' }, note));
    parts.push(el('button', { class: 'primary', text: 'Next', onclick: () => { flush(); goForward(); } }), careBar(null, item.id, flush), el('button', { class: 'hint fb', text: 'Feedback', onclick: () => { more.hidden = !more.hidden; } }), more);
    screen(viewing >= 0 && viewing < hist.length - 1 ? 'looking back' : '', parts);
    onEnter = goForward;
  }

  // ---------- back: look again at earlier results of this sitting, then return to where you were ----------
  const hist = [];
  let viewing = -1;        // which earlier result is on screen; -1 = the live screen
  let resume = null;       // the unanswered question to come back to
  const backTop = () => hist.length - 1 - (current && current.done ? 1 : 0);      // on a live result, "back" means the one before it
  function goBack() {
    if (vocabBack) return backFromVocab();
    const i = viewing < 0 ? backTop() : viewing - 1;
    if (i < 0) return;
    if (viewing < 0) resume = current && !current.done ? current : null;
    viewing = i;
    showResult(hist[i].task, hist[i].out);
  }
  function goForward() {
    if (viewing >= 0 && viewing < hist.length - 1) { viewing++; return showResult(hist[viewing].task, hist[viewing].out); }
    const t = viewing >= 0 ? resume : null;
    viewing = -1; resume = null;
    restorePractice(t);
  }
  function restorePractice(t) {
    if (t && t.multi) return showPassage(t.item, t.parts);
    if (t && t.film) return showFilm(t.item, t.film);
    if (t && t.item) return t.step === 'sentence' ? showFollow({ step: 'sentence', item: t.item, span: t.span }) : t.step === 'bank' ? showFollow({ step: 'bank', item: t.item, ws: t.ws, at: t.at })
      : t.type === 'reading' ? showReading(t.item, t.step === 'more') : showFollow({ step: 'word', item: t.item, w: t.word, at: t.at });
    if (t) return showTask(t);
    advance();
  }
  $('backBtn').addEventListener('click', goBack);

  function advance() {
    if (window.__reloadWanted) { save(); return location.reload(); }
    $('wordmenu').hidden = true;
    idkNow = () => {};
    if (follow.length) { idle = null; return showFollow(follow.shift()); }
    const it = nextItem();
    save();
    idle = null;
    if (it.done) { current = null; idle = 'done'; return screen('', el('p', { text: 'Nothing left to do right now.' })); }
    if (it.sort) return showSort(it.sort);
    if (it.intro) return showIntro(it.intro);
    if (it.reading) return showReading(it.reading);
    if (it.start) { log({ k: 'start', w: it.start }); return advance(); }
    showTask(makeTask(it));
  }

  // ---------- menu ----------
  function exportData() {
    const now = new Date(), picture = {};
    Object.keys(K.w).forEach(w => {
      const r = K.w[w], o = { status: status(w), mark: r.mark, want: r.want, parts: {}, uses: r.senses };
      Object.keys(r.parts).forEach(p => { o.parts[PARTS[p]] = { chance: +retr(r.parts[p], now).toFixed(3), how: r.parts[p].src, right: r.parts[p].right, wrong: r.parts[p].wrong }; });
      picture[w] = o;
    });
    const blob = new Blob([JSON.stringify({ exported: now.toISOString(), device: st.dev, devices, picture, events }, null, 1)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: 'hanyu-' + today() + '.json' });
    document.body.append(a); a.click(); a.remove();
  }
  function openMenu() {
    const c = {}; targets.forEach(x => { const s = status(x.w); c[s] = (c[s] || 0) + 1; });
    const below = words.filter(x => x.lv !== D.level && K.w[x.w] && ['wait', 'learning'].includes(status(x.w))).length;
    const n = k => c[k] || 0;
    // more words to sort: this level first, then the levels above it (those only come into play if you mark them)
    const more = order.filter(x => status(x.w) === 'untouched' && !K.sorted[x.w]).map(x => x.w)
      .concat(words.filter(x => x.lv > D.level && !x.extra && status(x.w) === 'beyond' && !K.sorted[x.w]).map(x => x.w));
    // the word of the question on screen: "I don't want to learn it" (it is then not shown again; undo from its own menu)
    const qw = current && current.word && byWord[current.word] && !(K.w[current.word] && K.w[current.word].drop) ? current.word : null;
    const panel = el('div', { class: 'panel' },
      el('button', { class: 'plain', text: 'Close', onclick: () => { $('menu').hidden = true; } }),
      el('div', { class: 'vocabbar' },
        hsk ? el('button', { class: 'vlink', text: 'Back to practice', onclick: backFromVocab }) : hskLink(),
        el('button', { class: 'vlink', text: 'Models', onclick: () => { $('menu').hidden = true; showModels(); } }),
        el('button', { class: 'vlink', text: 'Chinese lesson vocab', onclick: () => { $('menu').hidden = true; showLessonVocab(); } }),
        el('button', { class: 'vlink', text: 'Chinese lesson vocab test', onclick: () => { $('menu').hidden = true; showVocab(true); } })),
      qw ? el('button', { class: 'plain', text: "I don't want to learn " + (current.hsk && (hsk.reverse || hsk.listening) && !current.done ? 'this word' : qw), onclick: () => {
        $('menu').hidden = true;
        log({ k: 'mark', w: qw, v: 'nowant', src: 'menu' });
        const asked = current && !current.done && current.word === qw;
        mark(qw, 'drop', 'menu');
        if (!asked) toast(qw + ': not shown again');
      } }) : null,
      el('h3', { text: 'What the app thinks, level ' + D.level + ' (' + targets.length + ' words)' }),
      el('div', { class: 'small counts' },
        [['marked trivially easy', n('easy')], ['known (typed right on two days)', n('known')], ['typed right today, to be asked again another day', n('resting')], ['in play', n('learning')], ['waiting to be taught', n('wait')],
          ['not looked at yet', n('untouched')], ['not shown', n('drop')]].map(x => el('div', { text: x[1] + '  ' + x[0] })),
        below ? el('div', { text: below + '  words of other levels in play (you marked, clicked or missed them)' }) : null,
        el('div', { class: 'muted', text: events.filter(e => e.k === 'ans').length + ' answers recorded' }),
        el('div', { class: 'muted', text: 'App version ' + RELEASE + (D.built ? ', words and sentences of ' + D.built : '') })),
      canSync() ? el('div', { class: 'small muted syncline', text: st.sync.err ? 'Sync is not working: ' + st.sync.err + '. It will try again by itself.'
        : st.sync.last ? 'Synced ' + new Date(st.sync.last).toLocaleString() + ' · ' + (st.sync.devices || 1) + (st.sync.devices > 1 ? ' devices' : ' device')
        : 'Not synced yet' }) : el('div', { class: 'small muted syncline', text: 'This copy does not sync (opened from the folder).' }),
      canSync() ? el('button', { class: 'plain', text: 'Sync now', onclick: () => { sync().then(openMenu); } }) : null,
      el('h3', { text: 'Devices' }),
      el('div', { class: 'small devices' }, [...new Set(events.map(e => e.dev || e.id.split('-')[0]))].map(d => el('div', {
        text: deviceLabel(d) + (d === st.dev ? ', this one' : '') + ': ' + events.filter(e => e.k === 'ans' && (e.dev || e.id.split('-')[0]) === d).length + ' answers' }))),
      el('button', { class: 'plain', text: 'Picture of the words in play (' + (n('learning') + n('wait') + below) + ')',
        onclick: () => { $('menu').hidden = true; showWords(); } }),
      more.length ? el('button', { class: 'plain', text: 'A list of ' + Math.min(SORT_BATCH, more.length) + ' more words to sort',
        onclick: () => { $('menu').hidden = true; showSort(more.slice(0, SORT_BATCH)); } }) : null,
      el('h3', { text: 'Data' }),
      el('button', { class: 'plain', text: 'Export everything recorded', onclick: exportData }),
      (window.HANYU && !window.HANYU.local) ? el('button', { class: 'plain', text: 'Forget the token on this device', onclick: () => {
        if (confirm('Remove the token and the downloaded words from this device? Your progress stays.')) window.HANYU.forget();
      } }) : null,
      // ("Reset all progress" was taken out on 21 October, at the learner's request.)
      el('h3', { text: 'Where the content comes from' }),
      el('div', { class: 'small muted', text: 'Words, pinyin and definitions: official 2012 HSK lists as published at hskhsk.com (levels 1 to ' + (D.dataLevel || D.level) + '; level ' + D.level + ' is the one being worked through). HSK vocab uses SUBTLEX-CH word counts (Cai and Brysbaert, 2010). Sentences: ' +
        D.stats.sentences + ', most from Tatoeba, written by self-declared native Mandarin speakers and limited to these words (CC BY 2.0 FR), ' + (D.stats.fromGrammarWiki || 0) +
        ' from the examples of the AllSet Learning Chinese Grammar Wiki, which is also where the pattern notes come from. Reading items: HSK 4 exam papers, with English by a model. ' +
        'The English on tiles and under words is picked automatically and can be the wrong sense.' }));
    $('menu').replaceChildren(panel);
    $('menu').hidden = false;
  }
  $('menuBtn').addEventListener('click', openMenu);
  // Newer words and sentences arrived while the app was open: load them at once if nothing has been answered yet in
  // this visit, otherwise offer it.
  const counterAtLoad = () => window.__counterAtLoad;
  // New words and sentences, or a new version, arrived while the app was open: they are loaded at the next "Next", never
  // in the middle of a question (before 15 October the question on screen was swapped for another a moment after opening).
  window.addEventListener('hanyu-newdata', () => { window.__reloadWanted = true; });
  $('menu').addEventListener('click', e => { if (e.target === $('menu')) $('menu').hidden = true; });

  document.body.classList.toggle('noglosses', !st.glosses);
  let idle = null;      // screens that can be refreshed when study history changes
  onMerged = () => { if (idle === 'done' || (idle === 'sort' && !sortTouched)) advance(); };
  function describeDevice() {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
      : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'unknown system';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
    const kind = /iPhone|Mobile/.test(ua) ? 'phone' : /iPad|Android/.test(ua) ? 'tablet' : 'computer';
    return { os, browser, kind, screen: screen.width + 'x' + screen.height, touch: navigator.maxTouchPoints > 0,
      installed: matchMedia('(display-mode: standalone)').matches, ua };
  }
  const deviceLabel = d => (devices[d] ? devices[d].os + ' ' + devices[d].kind + ' · ' + devices[d].browser : 'a device that has not described itself yet') + ' (' + d + ')';
  async function init() {
    await loadEvents();
    events.forEach(e => { if ((e.k === 'look' || e.k === 'mark') && e.w && !byWord[e.w]) addExtra(e.w, e.p ? { p: e.p, g: e.g } : extraInfo(e.w)); });
    rebuild();
    const fresh = !events.length;
    const info = describeDevice(), sig = [info.os, info.browser, info.kind, info.screen, info.installed].join('|');
    if (st.devSig !== sig) { log({ k: 'device', info }); st.devSig = sig; save(); }       // said once per device, and again if it changes
    if (canSync() && fresh) {       // a new device: fetch the history before showing anything
      screen('', el('p', { class: 'muted', text: 'Getting your history…' }));
      await Promise.race([sync(), new Promise(r => setTimeout(r, 8000))]);
    } else if (canSync()) setTimeout(sync, 1500);
    applyImports();
    if (atHsk()) openHsk();
    else advance();
  }
  window.__app = { state: () => st, picture: () => K, status, rebuild, advance, sync, events: () => events,
    modelClock: () => ({ at: hsk?.model?.at, opened: openedAt, dev: st.dev }),
    ping: () => log({ k: 'ping' }).id,      // for testing: an event that changes nothing
    pace, devices: () => devices, mark, imports: () => applyImports(),
    // for testing: exam reading items on or off; put one on screen
    vocab: () => showVocab(),
    ease: () => ease(),
    reading: on => { st.noReading = !on; follow = []; save(); }, follow: () => follow.map(f => ({ step: f.step, w: f.w || null, rid: f.item.id, span: f.span || null })), read: id => showReading(R.concat(FILM).find(x => x.id === id)),
    // for testing: put one particular question on screen
    show: o => { current = { word: o.word, type: o.type, part: TASK[o.type].part, reason: null, extra: false, check: false, sent: S[o.sid], sense: -1, started: Date.now(), done: false }; showTask(current); },
    current: () => current && { rid: current.item ? current.item.id : null, step: current.step || null, span: current.span || null, ws: current.ws || (current.parts ? current.parts.ws : null),
      film: current.film || null, fa: current.film ? current.item.a : null, multi: !!current.multi, tw: current.parts ? current.parts.tw : null, qa: current.parts ? current.parts.qs.map(q => [q.id, q.a]) : null, forecast: current.forecast, word: current.word, type: current.type, part: current.part, reason: current.reason, sid: current.sent ? current.sent.id : null, done: current.done },
    // for testing: move everything recorded n days into the past
    shiftDays: async n => { events.forEach(e => { e.t = new Date(new Date(e.t) - n * 86400000).toISOString(); }); await dbPut(events); st.retry = []; st.recent = []; save(); } };
  window.__app.ready = init().then(() => { window.__counterAtLoad = st.counter; window.__app.started = true; });
})();
