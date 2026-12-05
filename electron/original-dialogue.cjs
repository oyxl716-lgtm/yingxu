// A script is data. Only explicit original-dialogue markers select source sound.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engine = require('./engine.cjs');
const { normalize, timedCharacters } = require('./narration.cjs');
const { requestJson, integer } = require('./model-json.cjs');
const { resolveVirtualTime } = require('./multi-source.cjs');

function extendBoundedHit(text, rawHit, allSegments, source) {
  const entry = resolveVirtualTime(source, rawHit.start);
  const segs = source?._virtualSources?.length
    ? allSegments.filter(s => s.end > entry.offset - 0.01 && s.start < entry.end + 0.01)
    : allSegments;
  const completed = extendIncompletePrefixHit(text, rawHit, segs, entry.end);
  return {
    entry,
    hit: {
      ...completed,
      start: Math.max(entry.offset, completed.start),
      end: Math.min(entry.end, completed.end)
    }
  };
}

const NON_DIALOGUE_SPEAKERS = /^(?:旁白|解说|解说词|画外音|文案|注|备注|提示)$/;

function parseScript(text) {
  const parts = [];
  let original = false;
  let expectingFirstLine = false;
  for (const raw of String(text || '').split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const wrappedMarker = /^[【\[（(]\s*(?:原画|原声|原片对白|原片原声)\s*[：:]\s*(.+?)\s*[】\]）)]$/.exec(line);
    const marker = wrappedMarker
      ? [line, wrappedMarker[1]]
      : /^(?:[【\[（(](?:原画|原声|原片对白|原片原声)[】\]）)]\s*[:：]?|(?:原画|原声|原片对白|原片原声)\s*(?:[:：]|$))\s*(.*)$/.exec(line);
    if (marker) {
      original = true;
      expectingFirstLine = !marker[1];
      if (!marker[1]) continue;
    }
    const value = (marker ? marker[1] : line).trim();
    const quote = /^(?:([^：:，,。！？!?、；;“「"'『\s][^：:，,。！？!?、；;“「"'『]{0,15})[：:]\s*)?(?:[“「『](.*)[”」』]|"(.*)"|'(.*)')\s*$/.exec(value);
    if (original && quote) {
      const speaker = (quote[1] || '').trim();
      if (!NON_DIALOGUE_SPEAKERS.test(speaker)) {
        const spoken = (quote[2] ?? quote[3] ?? quote[4] ?? '').trim();
        if (spoken) {
          parts.push({ kind: 'original', speaker, text: spoken });
          expectingFirstLine = false;
          continue;
        }
      }
    }
    const speakerLine = original
      ? /^([^：:，,。！？!?、；;“「"'『\s][^：:，,。！？!?、；;“「"'『]{0,15})[：:]\s*(.+)$/.exec(value)
      : null;
    if (original && speakerLine && !NON_DIALOGUE_SPEAKERS.test(speakerLine[1].trim())) {
      parts.push({ kind: 'original', speaker: speakerLine[1].trim(), text: speakerLine[2].trim() });
      expectingFirstLine = false;
      continue;
    }
    if (original && (marker || expectingFirstLine) && !/^旁白[：:]|^解说[：:]/.test(value)) {
      parts.push({ kind: 'original', speaker: '', text: value });
      expectingFirstLine = false;
      continue;
    }
    original = false;
    expectingFirstLine = false;
    parts.push({ kind: 'narration', text: value });
  }
  return parts;
}

function splitClauses(text) {
  return String(text || '')
    .split(/[。！？!?；;，,]+/)
    .map(s => normalize(s))
    .filter(s => s.length >= 4);
}

function lcsStats(q, a) {
  const n = q.length, m = a.length;
  if (!n || !m || n * m > 2000000) return null;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (q[i - 1] === a[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
      else dp[i][j] = dp[i - 1][j] >= dp[i][j - 1] ? dp[i - 1][j] : dp[i][j - 1];
    }
  }
  const len = dp[n][m];
  if (!len) return { len: 0, maxRun: 0, matchedIndices: [] };
  const matchedIndices = [];
  let i = n, j = m;
  while (i > 0 && j > 0) {
    if (q[i - 1] === a[j - 1]) {
      matchedIndices.push(j - 1);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  matchedIndices.reverse();
  let maxRun = 0;
  const runRow = new Uint16Array(m + 1);
  for (let r = 1; r <= n; r++) {
    for (let c = m; c >= 1; c--) {
      if (q[r - 1] === a[c - 1]) {
        runRow[c] = runRow[c - 1] + 1;
        if (runRow[c] > maxRun) maxRun = runRow[c];
      } else {
        runRow[c] = 0;
      }
    }
  }
  return { len, maxRun, matchedIndices };
}

function locateQuote(text, chars, near = 0) {
  const query = normalize(text), n = query.length;
  if (n < 3 || n > 500 || !Array.isArray(chars) || !chars.length) return null;
  if (n === 3 && !(near > 0)) return null;

  // Group timed characters by continuous utterance segments without crossing >2.5s gaps.
  const segs = [];
  let cur = null;
  for (const ch of chars) {
    if (!cur || ch.start - cur.chars[cur.chars.length - 1].end > 2.5 || ch.segmentStart !== cur.segmentStart) {
      cur = { start: ch.start, end: ch.end, segmentStart: ch.segmentStart, segmentEnd: ch.segmentEnd, chars: [ch] };
      segs.push(cur);
    } else {
      cur.end = ch.end;
      cur.chars.push(ch);
    }
  }

  const qClauses = splitClauses(text);
  const maxGap = n >= 10 ? 6.5 : 2.5;
  const maxSpan = n >= 10 ? Math.max(28, n * 1.1) : Math.max(28, n * 0.85);
  const hits = [];
  for (let i = 0; i < segs.length; i++) {
    const winChars = [];
    for (let j = i; j < segs.length && j < i + 16; j++) {
      if (j > i && segs[j].start - segs[j - 1].end > maxGap) break;
      if (segs[j].end - segs[i].start > maxSpan) break;
      winChars.push(...segs[j].chars);
      if (winChars.length < Math.min(4, n) || winChars.length > n * 3.5) continue;

      const a = winChars.map(c => c.text).join('');
      const res = lcsStats(query, a);
      if (!res || !res.matchedIndices.length) continue;

      const recall = res.len / n;
      const spanStart = res.matchedIndices[0];
      const spanEnd = res.matchedIndices[res.matchedIndices.length - 1];
      const spanLen = spanEnd - spanStart + 1;
      const density = res.len / spanLen;

      let clauseMatch = false;
      if (qClauses.length >= 2 && res.len >= 12 && density >= 0.45) {
        for (const cl of qClauses) {
          if (cl.length < 7) continue;
          const cr = lcsStats(cl, a);
          if (cr && cr.len / cl.length >= 0.70 && cr.maxRun >= 4) {
            clauseMatch = true;
            break;
          }
        }
      }

      const shortMatch = n === 3
        ? (res.maxRun === 3 && Math.abs(segs[i].start - near) <= 180)
        : (n < 8 && recall >= 0.85 && res.maxRun >= Math.min(n, 4) && density >= 0.75);
      const fullMatch = n >= 8 && recall >= 0.56 && (
        (density >= 0.42 && (res.maxRun >= 5 || (res.maxRun >= 4 && recall >= 0.68))) ||
        (density >= 0.30 && res.maxRun >= 7 && recall >= 0.58) ||
        (n >= 12 && recall >= 0.72 && density >= 0.60 && res.maxRun >= 3)
      );
      if (!shortMatch && !fullMatch && !clauseMatch) continue;

      const firstChar = winChars[spanStart], lastChar = winChars[spanEnd];
      if (!firstChar || !lastChar) continue;
      let start = firstChar.tokenStart ?? firstChar.start;
      let end = lastChar.tokenEnd ?? lastChar.end;
      if (firstChar.segmentStart !== undefined && start - firstChar.segmentStart < 0.3) start = firstChar.segmentStart;
      if (lastChar.segmentEnd !== undefined && lastChar.segmentEnd - end < 0.5) end = lastChar.segmentEnd;
      const score = recall * 0.7 + density * 0.2 + Math.min(1, res.maxRun / 10) * 0.1;
      hits.push({ start, end, score });
    }
  }
  const rankHit=h=>{
    if(!(near>0))return h.score;
    const forwardBonus=h.start>=near-12?0.04:-0.04;
    const distPenalty=Math.min(0.03,Math.abs(h.start-near)/15000);
    return h.score+forwardBonus-distPenalty;
  };
  hits.sort((a,b)=>rankHit(b)-rankHit(a)||Math.abs(a.start-near)-Math.abs(b.start-near));
  return hits[0] || null;
}

function matchNarrationSlot(rows, rowCursor, nextText) {
  const key = normalize(nextText);
  if (!key) return -1;
  const exact = rows.findIndex((r, j) => {
    if (j < rowCursor) return false;
    const rs = normalize(r.scriptText), rt = normalize(r.text);
    return rs === key || (rs.length >= 4 && key.includes(rs)) || (rt.length >= 4 && (key.startsWith(rt) || key.includes(rt)));
  });
  if (exact >= 0) return exact;
  let best = -1, bestScore = 0;
  for (let j = rowCursor; j < rows.length; j++) {
    const rt = normalize(rows[j].text);
    if (rt.length < 4) continue;
    const ratio = sharedCharCount(rt, key) / rt.length;
    if (ratio >= 0.72 && ratio > bestScore) {
      bestScore = ratio;
      best = j;
    }
  }
  return best;
}

function sourceTimedChars(project) {
  return project.analysis.source.segments.flatMap(segment =>
    timedCharacters({ duration: project.source.duration, segments: [segment] })
      .map(c => ({ ...c, segmentStart: segment.start, segmentEnd: segment.end }))
  );
}

function restoreDialogue(project, aiHits = null) {
  const parts = parseScript(project.script?.text);
  const quotes = parts.filter(p => p.kind === 'original');
  if (!quotes.length) return { project, inserted: 0, skipped: 0, reason: '文案中没有“原画：”后的人物引号对白。' };
  if (!project.source?.hasAudio) throw new Error('原片没有声音，无法补回人物对白。');
  if (!project.analysis?.source?.segments?.length || !project.matches?.length) {
    throw new Error('请先识别原片对白，并生成画面时间线。');
  }

  const clips = project.clips.filter(c => c.audioRole !== 'original');
  const rows = project.matches;
  const chars = sourceTimedChars(project);
  const firstNarrationIdx = parts.findIndex(p => p.kind === 'narration');

  const slots = new Map();
  const insertedClips = [];
  const unmatched = [];
  let rowCursor = 0;
  let inserted = 0;
  let hookOrigEnd = 0;
  let prevOrigEnd = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const isHook = firstNarrationIdx > 0 && i < firstNarrationIdx;
    const next = parts.slice(i + 1).find(p => p.kind === 'narration');
    let slot = clips.length;
    if (next) {
      const ri = matchNarrationSlot(rows, rowCursor, next.text);
      if (ri < 0) {
        unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, isHook });
        continue;
      }
      rowCursor = ri;
      slot = clips.findIndex(c => c.matchId === rows[ri].id);
      if (slot < 0) {
        unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, isHook });
        continue;
      }
    }

    const slotNear = clips[Math.min(slot, clips.length - 1)]?.start || 0;
    const near = isHook
      ? hookOrigEnd
      : (prevOrigEnd > 0 && (!slotNear || Math.abs(slotNear - prevOrigEnd) < 60) ? prevOrigEnd : slotNear);
    const localHit = locateQuote(part.text, chars, near);
    const aiHit = aiHits instanceof Map ? aiHits.get(i) : null;
    const hit = localHit || aiHit;
    if (!hit) {
      const prevNarration = parts.slice(0, i).reverse().find(p => p.kind === 'narration')?.text || '';
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, contextBefore: prevNarration, contextAfter: next?.text || '', slot, isHook });
      continue;
    }

    const skipAsrTrim = Boolean(!localHit && aiHit?.skipAsrExtend);
    const { entry, hit: completed } = skipAsrTrim
      ? { entry: resolveVirtualTime(project.source, hit.start), hit }
      : extendBoundedHit(part.text, hit, project.analysis.source.segments, project.source);
    if (!entry.source?.hasAudio) {
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, slot, isHook });
      continue;
    }
    let start = Math.max(entry.offset, Math.floor((completed.start - 0.08) * 30) / 30);
    let end = Math.min(Math.floor(entry.end * 30), Math.ceil((completed.end + 0.12) * 30)) / 30;

    // Prevent consecutive original-dialogue clips from replaying overlapping audio,
    // but allow a body story scene to replay a dramatic line teased in the opening hook.
    let skipDuplicate = false;
    for (const prev of insertedClips) {
      if (prev.isHook && !isHook && slot > prev.slot) continue;
      if (Math.min(prev.end, end) - Math.max(prev.start, start) <= 0.15) continue;
      if (start >= prev.start + 0.6 && start < prev.end) {
        if (end <= prev.end + 0.25) {
          // Previous clip swallowed into this line's start: trim previous clip tail cleanly at this clip's start.
          prev.end = start;
        } else {
          // Partial tail overlap: either trim previous tail (if long) or advance this start cleanly.
          if (start - prev.start >= 1.2 && prev.end - start <= 1.8) prev.end = start;
          else start = prev.end;
        }
      } else if (start < prev.start + 0.6 && end > prev.end + 0.45) {
        start = prev.end;
      } else if (start < prev.end && end <= prev.end + 0.25) {
        skipDuplicate = true;
        break;
      }
    }
    if (skipDuplicate) {
      inserted++;
      continue;
    }
    if (end - start < 0.25) {
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, slot, isHook });
      continue;
    }

    const clip = {
      id: crypto.randomUUID(),
      start,
      end,
      label: `原画 · ${part.speaker ? part.speaker + '：' : ''}${part.text}`.slice(0, 100),
      audioRole: 'original'
    };
    if (!slots.has(slot)) slots.set(slot, []);
    slots.get(slot).push(clip);
    insertedClips.push({ clip, get start() { return clip.start; }, get end() { return clip.end; }, set end(v) { clip.end = v; }, slot, isHook });
    if (isHook) hookOrigEnd = Math.max(hookOrigEnd, end);
    else prevOrigEnd = Math.max(prevOrigEnd, end);
    inserted++;
  }

  const result = [];
  for (let i = 0; i <= clips.length; i++) {
    result.push(...(slots.get(i) || []));
    if (clips[i]) result.push(clips[i]);
  }
  if (result.length > 500) throw new Error('补回对白后超过 500 个镜头，请缩短文案。');

  const dialogueReport = { requested: quotes.length, inserted, skipped: unmatched.length };
  if (!inserted) {
    return {
      project: { ...project, dialogueReport },
      inserted: 0,
      skipped: unmatched.length,
      unmatched,
      reason: '未找到可靠的原片对白对应，保留现有时间线。'
    };
  }
  return {
    project: { ...project, clips: result, dialogueReport, settings: { ...project.settings, audio: 'story' } },
    inserted,
    skipped: unmatched.length,
    unmatched
  };
}

const STOP_CHARS = new Set('的了是在我有和也就这那把啊吗呢吧着被让给对从向');

function contentChars(text) {
  return [...normalize(text)].filter(ch => !STOP_CHARS.has(ch));
}

function sharedCharCount(a, b, contentOnly = false) {
  const counts = new Map();
  const listA = contentOnly ? contentChars(a) : [...normalize(a)];
  const listB = contentOnly ? contentChars(b) : [...normalize(b)];
  for (const ch of listA) counts.set(ch, (counts.get(ch) || 0) + 1);
  let shared = 0;
  for (const ch of listB) {
    const n = counts.get(ch) || 0;
    if (n > 0) {
      shared++;
      counts.set(ch, n - 1);
    }
  }
  return shared;
}

function sharedBigrams(a, b) {
  const na = normalize(a), nb = normalize(b);
  const setA = new Set();
  for (let i = 0; i <= na.length - 2; i++) setA.add(na.slice(i, i + 2));
  let hits = 0;
  const seen = new Set();
  for (let i = 0; i <= nb.length - 2; i++) {
    const g = nb.slice(i, i + 2);
    if (setA.has(g) && !seen.has(g)) { seen.add(g); hits++; }
  }
  return hits;
}

function selectRelevantSegments(segments, items) {
  // Build ~18s overlapping windows over segments to retrieve top candidate regions per unmatched quote.
  const charFreq = new Map();
  for (const s of segments) {
    for (const ch of new Set(contentChars(s.text))) charFreq.set(ch, (charFreq.get(ch) || 0) + 1);
  }
  const picked = new Set();
  for (const item of items) {
    const query = `${item.text} ${item.speaker || ''}`;
    const qChars = [...new Set(contentChars(query))];
    const ctx = `${item.contextBefore || ''} ${item.contextAfter || ''}`;
    const hint = item.windowHint;
    const hasHint = hint && Number.isFinite(hint.minSec) && Number.isFinite(hint.maxSec) && hint.maxSec > hint.minSec;
    let inWindow = [];
    if (hasHint) {
      for (let i = 0; i < segments.length; i++) {
        if (segments[i].end >= hint.minSec - 15 && segments[i].start <= hint.maxSec + 15) inWindow.push(i);
      }
    }
    const candidateIndices = inWindow.length ? inWindow : segments.map((_, idx) => idx);
    const inSet = inWindow.length ? new Set(inWindow) : null;
    const scored = [];
    for (const i of candidateIndices) {
      let end = i;
      while (end + 1 < segments.length && segments[end + 1].end - segments[i].start <= 18 && segments[end + 1].start - segments[end].end <= 3.5) {
        if (inSet && !inSet.has(end + 1)) break;
        end++;
      }
      const joined = segments.slice(i, end + 1).map(s => s.text).join('');
      const wSet = new Set(contentChars(joined));
      let idfScore = 0;
      for (const ch of qChars) if (wSet.has(ch)) idfScore += Math.log1p(segments.length / (1 + (charFreq.get(ch) || 0)));
      const bg = sharedBigrams(query, joined);
      const qShared = sharedCharCount(query, joined, true);
      const cShared = sharedCharCount(ctx, joined, true);
      const score = idfScore + bg * 4 + Math.min(4, cShared) * 0.5;
      if (qShared >= 2 || bg >= 1 || (normalize(item.text).length <= 6 && cShared >= 3)) scored.push({ i, end, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const chosen = [];
    for (const w of scored) {
      if (chosen.every(c => Math.abs(segments[c.i].start - segments[w.i].start) >= 12)) {
        chosen.push(w);
        for (let k = Math.max(0, w.i - 2); k <= Math.min(segments.length - 1, w.end + 2); k++) picked.add(k);
        if (chosen.length >= 10) break;
      }
    }
  }
  const indices = [...picked].sort((a, b) => a - b);
  return indices.length ? indices.map(idx => segments[idx]) : segments;
}

async function locateUnmatchedWithModel(project, unmatchedItems, chatFn, config, { signal } = {}) {
  const hits = new Map();
  const segments = project.analysis?.source?.segments || [];
  if (!unmatchedItems?.length || !segments.length || !config?.baseUrl || !config?.model) return hits;

  const items = unmatchedItems.filter(item => Number.isInteger(item.partIndex));
  if (!items.length) return hits;

  const focused = selectRelevantSegments(segments, items);
  const lines = focused.map(s => `${s.start.toFixed(1)}-${s.end.toFixed(1)}|${s.text}`);
  const chunks = [];
  let bucket = [];
  let size = 0;
  for (const line of lines) {
    if (bucket.length && size + line.length > 26000) {
      chunks.push(bucket);
      bucket = [];
      size = 0;
    }
    bucket.push(line);
    size += line.length + 1;
  }
  if (bucket.length) chunks.push(bucket);

  const candidatesByItem = new Map();
  for (const chunk of chunks) {
    signal?.throwIfAborted();
    const payloadItems = items.map((item, id) => {
      const entry = {
        id,
        speaker: item.speaker,
        quote: item.text,
        before: (item.contextBefore || '').slice(-80),
        after: (item.contextAfter || '').slice(0, 80)
      };
      if (item.windowHint && Number.isFinite(item.windowHint.minSec) && Number.isFinite(item.windowHint.maxSec)) {
        entry.timeRangeSec = [Math.round(item.windowHint.minSec), Math.round(item.windowHint.maxSec)];
      }
      return entry;
    });
    const prompt = [
      '你是影视对白定位助手。下面给出若干在解说文案中标为“原画”的人物对白，以及原片语音识别（ASR）候选时间段记录（格式：开始秒-结束秒|识别文字）。',
      '注意：ASR 常会在人物停顿处断句、出现口音/同音误词（例如“中国空军没有俘虏”断成“中国空军”和“我们也有服务”，或者外籍角色口音把“这才是真正的勇士，传我命令，厚葬这名空军”识别成“是尊敬的男人…这是我的命令 把这位余冠的人”），文案中的原画台词也可能做过轻微压缩或改写。',
      '重要要求：1）如果待查项带有 timeRangeSec（前后剧情时间窗），对应台词必须出现在该时间范围附近，严禁跨场去几十分钟外的其它场次凑局部相似词；2）如果候选中有多处相似开头，必须核对整句及紧接台词语义与上下文（speaker/before/after），选出完整吻合的一处；3）若一句话中间有几秒停顿或后半句发生同音误识，startSec 与 endSec 必须覆盖到整句说完的最后一段结束时间，切忌只截前半句！',
      '请找出每条“原画”台词在原片 ASR 中对应的连续起止秒数（startSec, endSec）。如果候选中确实没有对应台词，请返回 startSec: null, endSec: null。',
      '严格只返回 JSON：{"matches":[{"id":0,"startSec":2433.8,"endSec":2440.2}]}，数量必须覆盖全部待查编号。',
      `待查原画对白：${JSON.stringify(payloadItems)}`,
      `原片 ASR 候选分段：\n${chunk.join('\n')}`
    ].join('\n');

    const value = await requestJson(chatFn, config, [{ role: 'user', content: prompt }], {
      signal,
      maxTokens: 2000,
      label: '补检原画对白定位',
      validate: res => (Array.isArray(res?.matches) ? res : undefined)
    });

    for (const record of value.matches) {
      const id = integer(record?.id);
      if (id < 0 || id >= items.length || record?.startSec === null || record?.endSec === null) continue;
      const startSec = Number(record.startSec), endSec = Number(record.endSec);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec || endSec - startSec > 40) continue;
      const hint = items[id].windowHint;
      if (hint && Number.isFinite(hint.minSec) && Number.isFinite(hint.maxSec) && hint.maxSec > hint.minSec) {
        if (endSec < hint.minSec - 20 || startSec > hint.maxSec + 20) continue;
      }
      let matchedSegs = segments.filter(s => Math.min(s.end, endSec) - Math.max(s.start, startSec) > 0.15);
      if (!matchedSegs.length) matchedSegs = segments.filter(s => s.end > startSec - 0.15 && s.start < endSec + 0.15);
      while (matchedSegs.length > 1 && sharedCharCount(items[id].text, matchedSegs[0].text, true) === 0) matchedSegs = matchedSegs.slice(1);
      while (matchedSegs.length > 1 && sharedCharCount(items[id].text, matchedSegs[matchedSegs.length - 1].text, true) === 0) matchedSegs = matchedSegs.slice(0, -1);
      if (!matchedSegs.length) continue;
      const span = matchedSegs[matchedSegs.length - 1].end - matchedSegs[0].start;
      if (!Number.isFinite(span) || span <= 0 || span > 40) continue;
      let brokenGap = false;
      for (let k = 1; k < matchedSegs.length; k++) {
        if (matchedSegs[k].start - matchedSegs[k - 1].end > 6.5) {
          brokenGap = true;
          break;
        }
      }
      if (brokenGap) continue;
      const joined = matchedSegs.map(s => s.text).join('');
      const minShared = contentChars(items[id].text).length <= 4 ? 1 : 2;
      const shared = sharedCharCount(items[id].text, joined, true);
      if (shared < minShared) continue;
      const prev = candidatesByItem.get(id);
      if (!prev || shared > prev.shared) {
        candidatesByItem.set(id, {
          shared,
          start: matchedSegs[0].start,
          end: matchedSegs[matchedSegs.length - 1].end
        });
      }
    }
  }

  for (const [id, match] of candidatesByItem) {
    hits.set(items[id].partIndex, { start: match.start, end: match.end });
  }
  return hits;
}

async function restoreDialogueWithModel(project, chatFn, config, options = {}) {
  const local = restoreDialogue(project);
  if (!local.unmatched?.length || !config?.baseUrl || !config?.model) return local;
  const aiHits = await locateUnmatchedWithModel(project, local.unmatched, chatFn, config, options);
  if (!aiHits.size) return local;
  return restoreDialogue(project, aiHits);
}

function extendIncompletePrefixHit(quoteText, hit, segments, duration = Infinity) {
  if (!hit || !Array.isArray(segments) || !segments.length) return hit;
  const qNorm = normalize(quoteText);
  if (qNorm.length < 6) return hit;
  const matchedSegs = segments.filter(s => s.end > hit.start - 0.25 && s.start < hit.end + 0.25);
  if (!matchedSegs.length) return hit;
  const joined = normalize(matchedSegs.map(s => s.text).join(''));
  if (joined.length < 3) return hit;
  const res = lcsStats(joined, qNorm);
  if (!res || !res.matchedIndices.length || res.len / joined.length < 0.65) return hit;

  let curStart = hit.start;
  let curEnd = Math.max(hit.end, matchedSegs[matchedSegs.length - 1].end);
  const firstIdx = segments.indexOf(matchedSegs[0]);
  const lastIdx = segments.indexOf(matchedSegs[matchedSegs.length - 1]);

  let prefixRem = res.matchedIndices[0];
  if (firstIdx > 0 && prefixRem >= 3) {
    const prefixSlice = qNorm.slice(0, prefixRem + 2);
    for (let prevIdx = firstIdx - 1; prevIdx >= 0 && prefixRem >= 2; prevIdx--) {
      const prevSeg = segments[prevIdx];
      const gap = curStart - prevSeg.end;
      if (gap < -0.2 || gap > 2.4) break;
      const prevNorm = normalize(prevSeg.text);
      if (!prevNorm || prevNorm.length > prefixRem * 2 + 4) break;
      if (curEnd - prevSeg.start > 18) break;
      const overlap = sharedCharCount(prefixSlice, prevNorm, true);
      if (overlap < 1 && !(gap <= 0.35 && prevNorm.length <= prefixRem + 2)) break;
      curStart = Math.max(0, Math.min(curStart, prevSeg.start));
      prefixRem -= prevNorm.length;
    }
  }

  let remaining = qNorm.length - 1 - res.matchedIndices[res.matchedIndices.length - 1];
  if (lastIdx >= 0 && remaining >= 3) {
    for (let nextIdx = lastIdx + 1; nextIdx < segments.length && remaining >= 2; nextIdx++) {
      const nextSeg = segments[nextIdx];
      const gap = nextSeg.start - curEnd;
      if (gap < -0.2 || gap > 2.4) break;
      const nextNorm = normalize(nextSeg.text);
      if (!nextNorm || nextNorm.length > remaining * 2 + 4) break;
      if (nextSeg.end - curStart > 18) break;
      curEnd = Math.min(duration, Math.max(curEnd, nextSeg.end));
      remaining -= nextNorm.length;
    }
  }
  return { ...hit, start: curStart, end: curEnd };
}

function attachBodyWindowHints(parts, unmatched, hitsMap, duration) {
  const firstNarrationIdx = parts.findIndex(p => p.kind === 'narration');
  const isHookIdx = idx => firstNarrationIdx > 0 && idx < firstNarrationIdx;
  const maxDur = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  for (const item of unmatched) {
    if (isHookIdx(item.partIndex)) continue;
    let prevHit = null, nextHit = null;
    for (let j = item.partIndex - 1; j >= 0; j--) {
      if (isHookIdx(j) || !hitsMap.has(j)) continue;
      prevHit = hitsMap.get(j);
      break;
    }
    for (let j = item.partIndex + 1; j < parts.length; j++) {
      if (isHookIdx(j) || !hitsMap.has(j)) continue;
      nextHit = hitsMap.get(j);
      break;
    }
    if (!prevHit && !nextHit) continue;
    const minSec = prevHit ? Math.max(0, prevHit.end - 8) : 0;
    const maxSec = nextHit ? Math.min(maxDur, nextHit.start + 8) : maxDur;
    if (Number.isFinite(maxSec) && maxSec > minSec + 2) {
      item.windowHint = { minSec, maxSec };
    }
  }
}

async function resolveOriginalMap(project, chatFn, config, options = {}) {
  const result = new Map();
  if (!project?.source?.hasAudio || !project?.analysis?.source?.segments?.length) return result;
  const parts = parseScript(project.script?.text);
  const chars = sourceTimedChars(project);
  if (!chars.length) return result;
  const firstNarrationIdx = parts.findIndex(p => p.kind === 'narration');
  const unmatched = [];
  let hookCursor = 0;
  let bodyCursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const isHook = firstNarrationIdx > 0 && i < firstNarrationIdx;
    const rawHit = locateQuote(part.text, chars, isHook ? hookCursor : bodyCursor);
    if (rawHit) {
      const { entry, hit } = extendBoundedHit(part.text, rawHit, project.analysis.source.segments, project.source);
      if (entry.source?.hasAudio) {
        result.set(i, hit);
        if (isHook) hookCursor = hit.end;
        else bodyCursor = hit.end;
      }
    } else {
      const prevNarration = parts.slice(0, i).reverse().find(p => p.kind === 'narration')?.text || '';
      const nextNarration = parts.slice(i + 1).find(p => p.kind === 'narration')?.text || '';
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, contextBefore: prevNarration, contextAfter: nextNarration, isHook });
    }
  }
  if (unmatched.length && chatFn && config?.baseUrl && config?.model) {
    attachBodyWindowHints(parts, unmatched, result, project.source?.duration);
    const aiHits = await locateUnmatchedWithModel(project, unmatched, chatFn, config, options);
    for (const [partIndex, rawHit] of aiHits) {
      const part = parts[partIndex];
      const { hit } = extendBoundedHit(part?.text || '', rawHit, project.analysis.source.segments, project.source);
      result.set(partIndex, hit);
    }
  }
  return result;
}

function collectReservedIntervals(project, extraHits = null) {
  if (!project?.source?.hasAudio || !project?.analysis?.source?.segments?.length) return [];
  const chars = sourceTimedChars(project);
  if (!chars.length) return [];
  const parts = parseScript(project.script?.text);
  const firstNarrationIdx = parts.findIndex(p => p.kind === 'narration');
  const intervals = [];
  let hookCursor = 0;
  let bodyCursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const isHook = firstNarrationIdx > 0 && i < firstNarrationIdx;
    const rawHit = locateQuote(part.text, chars, isHook ? hookCursor : bodyCursor) || (extraHits instanceof Map ? extraHits.get(i) : null);
    if (!rawHit) continue;
    const { entry, hit } = extendBoundedHit(part.text, rawHit, project.analysis.source.segments, project.source);
    if (isHook) hookCursor = hit.end;
    else bodyCursor = hit.end;
    const start = Math.max(entry.offset, hit.start - 0.12);
    const end = Math.min(entry.end, hit.end + 0.12);
    if (end > start) intervals.push({ start, end, text: part.text });
  }
  return intervals;
}

function computeTimelineWindows(project, parts, unmatched, mergedHits) {
  const nonOrigClips = (project.clips || []).filter(c => c.audioRole !== 'original');
  const chars = sourceTimedChars(project);
  const firstNarrationIdx = parts.findIndex(p => p.kind === 'narration');
  const isHookIdx = idx => firstNarrationIdx > 0 && idx < firstNarrationIdx;
  const knownHits = new Map(mergedHits instanceof Map ? mergedHits : []);
  let hookCursor = 0, bodyCursor = 0;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].kind !== 'original' || knownHits.has(i)) continue;
    const isHook = isHookIdx(i);
    const rawHit = locateQuote(parts[i].text, chars, isHook ? hookCursor : bodyCursor);
    if (rawHit) {
      knownHits.set(i, rawHit);
      if (isHook) hookCursor = rawHit.end;
      else bodyCursor = rawHit.end;
    }
  }
  const duration = Number(project.source?.duration) || 0;
  const result = [];
  for (const item of unmatched) {
    if (isHookIdx(item.partIndex)) {
      result.push({ ...item, windows: [] });
      continue;
    }
    let prevOrig = null, prevOrigPartIdx = -1, nextOrig = null;
    for (let j = item.partIndex - 1; j >= 0; j--) {
      if (!isHookIdx(j) && knownHits.has(j)) { prevOrig = knownHits.get(j); prevOrigPartIdx = j; break; }
    }
    for (let j = item.partIndex + 1; j < parts.length; j++) {
      if (!isHookIdx(j) && knownHits.has(j)) { nextOrig = knownHits.get(j); break; }
    }
    const lowOrig = prevOrig ? Math.max(0, prevOrig.end - 2) : 0;
    const highOrig = nextOrig ? Math.min(duration, nextOrig.start + 2) : duration;

    const slot = Number.isInteger(item.slot) ? item.slot : nonOrigClips.length;
    const findAnchor = (from, step) => {
      for (let k = from; k >= 0 && k < nonOrigClips.length && Math.abs(k - from) <= 3; k += step) {
        if (!nonOrigClips[k]?.weak) return nonOrigClips[k];
      }
      return nonOrigClips[from] || null;
    };
    const prevClip = slot > 0 ? findAnchor(slot - 1, -1) : null;
    const nextClip = slot < nonOrigClips.length ? findAnchor(slot, 1) : null;
    const anchors = [prevClip?.start, prevClip?.end, nextClip?.start, nextClip?.end]
      .filter(t => Number.isFinite(t) && t >= lowOrig - 20 && t <= highOrig + 20);

    let winStart = lowOrig, winEnd = highOrig;
    if (prevOrig && item.partIndex - prevOrigPartIdx <= 2) {
      // Consecutive/adjacent line in the same conversation right after prevOrig.
      winStart = lowOrig;
      winEnd = Math.min(highOrig, lowOrig + 60);
    } else if (anchors.length) {
      const aMin = Math.min(...anchors), aMax = Math.max(...anchors);
      if (aMax - aMin <= 240) {
        winStart = prevOrig && aMin - lowOrig <= 125 ? lowOrig : Math.max(lowOrig, aMin - 55);
        winEnd = nextOrig && highOrig - aMax <= 125 ? highOrig : Math.min(highOrig, aMax + 45);
      } else if (nextClip && Number.isFinite(nextClip.start) && nextClip.start >= lowOrig && nextClip.start <= highOrig) {
        winStart = Math.max(lowOrig, nextClip.start - 110);
        winEnd = Math.min(highOrig, (nextClip.end || nextClip.start) + 30);
      }
    } else if (winEnd - winStart > 180) {
      if (nextOrig) winStart = Math.max(lowOrig, nextOrig.start - 150);
      else if (prevOrig) winEnd = Math.min(highOrig, prevOrig.end + 150);
    }

    const entry = resolveVirtualTime(project.source, (winStart + winEnd) / 2);
    winStart = Math.max(entry.offset, winStart);
    winEnd = Math.min(entry.end, winEnd);
    const windows = [];
    if (winEnd - winStart >= 1.5 && entry.source?.hasAudio) {
      if (winEnd - winStart <= 155) {
        windows.push({ start: winStart, end: winEnd, entry });
      } else {
        const firstEnd = Math.min(winEnd, winStart + 145);
        const secondStart = Math.max(winStart, winEnd - 145);
        windows.push({ start: winStart, end: firstEnd, entry });
        if (secondStart > winStart + 15) windows.push({ start: secondStart, end: winEnd, entry });
      }
    }
    result.push({
      ...item,
      windowHint: windows.length ? { minSec: Math.min(...windows.map(w => w.start)), maxSec: Math.max(...windows.map(w => w.end)) } : item.windowHint,
      windows
    });
  }
  return result;
}

function clusterMediaRequests(windowedItems) {
  const flat = [];
  for (const item of windowedItems) {
    for (const w of (item.windows || [])) flat.push({ item, win: w });
  }
  flat.sort((a, b) => a.win.entry.index - b.win.entry.index || a.win.start - b.win.start);
  const clusters = [];
  for (const entry of flat) {
    const last = clusters.at(-1);
    const sameSource = last && last.entry.index === entry.win.entry.index;
    const mergedStart = last ? Math.min(last.start, entry.win.start) : entry.win.start;
    const mergedEnd = last ? Math.max(last.end, entry.win.end) : entry.win.end;
    if (sameSource && entry.win.start <= last.end + 25 && mergedEnd - mergedStart <= 155) {
      last.start = mergedStart;
      last.end = mergedEnd;
      if (!last.items.some(it => it.partIndex === entry.item.partIndex)) last.items.push(entry.item);
    } else {
      clusters.push({ start: entry.win.start, end: entry.win.end, entry: entry.win.entry, items: [entry.item] });
    }
  }
  return clusters;
}

async function extractAudioVideoWindow({ sourcePath, localStart, durationSec, globalBaseSec, outFile, ffmpeg, signal, runImpl = engine.run }) {
  const fontCandidates = ['C:/Windows/Fonts/consola.ttf', 'C:/Windows/Fonts/arial.ttf'];
  const foundFont = fontCandidates.find(p => fsSync.existsSync(p));
  const fontOpt = foundFont ? `fontfile='${foundFont.replace(/:/g, '\\:')}':` : '';
  const vf = `fps=2,scale=480:-2,drawtext=${fontOpt}text='%{eif\\:t+${Math.floor(globalBaseSec)}\\:d}s':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=4`;
  await runImpl(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(localStart.toFixed(3)),
    '-i', sourcePath,
    '-t', String(durationSec.toFixed(3)),
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac', '1', '-b:a', '64k',
    '-movflags', '+faststart',
    outFile
  ], { timeout: Math.max(60000, Math.ceil(durationSec * 1500)), signal });
}

async function recoverDialogueFromMedia(project, windowedItems, chatFn, config, { cacheDir, ffmpeg, signal, onProgress, probeImpl, runImpl } = {}) {
  const hits = new Map();
  if (!config?.baseUrl || !config?.model || !ffmpeg || !chatFn) return hits;
  const videoChunks = require('./video-chunks.cjs');
  const clusters = clusterMediaRequests(windowedItems);
  if (!clusters.length) return hits;

  const probe = probeImpl || (opts => videoChunks.probeInlineVideoSupport(opts));
  if (!(await probe({ config, ffmpeg, cacheDir, signal, chatImpl: chatFn }))) return hits;

  const segments = project.analysis?.source?.segments || [];
  for (let ci = 0; ci < clusters.length; ci++) {
    signal?.throwIfAborted();
    const cluster = clusters[ci];
    const pending = cluster.items.filter(it => !hits.has(it.partIndex));
    if (!pending.length) continue;

    const srcEntry = cluster.entry;
    const localStart = Math.max(0, Math.floor(cluster.start - srcEntry.offset));
    const localEnd = Math.min(srcEntry.source?.duration || (srcEntry.end - srcEntry.offset), Math.ceil(cluster.end - srcEntry.offset));
    const durationSec = localEnd - localStart;
    if (durationSec < 1 || !await videoChunks.isRealSourceFile(srcEntry.source)) continue;

    const globalStart = srcEntry.offset + localStart;
    const globalEnd = srcEntry.offset + localEnd;
    const cacheKey = crypto.createHash('sha1').update(JSON.stringify([
      srcEntry.source.path, srcEntry.source.size, globalStart, globalEnd, config.baseUrl, config.model,
      pending.map(p => [p.partIndex, p.speaker, p.text])
    ])).digest('hex');
    const cacheFile = cacheDir ? path.join(cacheDir, `dialogue-av-v1-${cacheKey}.json`) : null;

    let cachedMatches = null;
    if (cacheFile) {
      try {
        const saved = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
        if (Array.isArray(saved?.matches)) cachedMatches = saved.matches;
      } catch {}
    }

    if (!cachedMatches) {
      onProgress?.({ progress: 0.89 + 0.02 * ((ci + 1) / clusters.length), label: `正在听取原声与字幕补检对白（${ci + 1}/${clusters.length} 段）` });
      const tmpMp4 = path.join(os.tmpdir(), `yx-dlg-${Date.now()}-${Math.random().toString(16).slice(2)}.mp4`);
      try {
        await extractAudioVideoWindow({
          sourcePath: srcEntry.source.path,
          localStart,
          durationSec,
          globalBaseSec: globalStart,
          outFile: tmpMp4,
          ffmpeg,
          signal,
          runImpl
        });
        const b64 = (await fs.readFile(tmpMp4)).toString('base64');
        const asrHint = segments
          .filter(s => s.end >= globalStart - 2 && s.start <= globalEnd + 2)
          .map(s => `${s.start.toFixed(1)}-${s.end.toFixed(1)}|${s.text}`)
          .join('\n');
        const queryItems = pending.map((it, id) => ({
          id,
          speaker: it.speaker,
          quote: it.text,
          before: (it.contextBefore || '').slice(-60),
          after: (it.contextAfter || '').slice(0, 60)
        }));
        const prompt = [
          `这是一段截取自原片的带原声音轨视频（时间范围为 ${Math.round(globalStart)} 秒到 ${Math.round(globalEnd)} 秒，画面左上角白底/黑底秒数水印即全局源片秒数）。`,
          '本地语音识别此前漏掉或认歪了以下解说文案里标为“原画”的人物对白（例如哭喊、方言、重叠对白或外语专有名词）。',
          '请你务必【仔细听视频里的真实人物原声】并结合【画面底部硬字幕与角色口型】，精确定位每条对白实际说话的起止秒数（必须按左上角水印对应的全局源片秒数返回）。',
          '注意：文案中的原画台词可能带有轻微转写偏差或压缩；只要在该片段原声与字幕中明确听/看到对应人物说出了实质同义或同一句原话，就给出该句从开口到说完的起止秒数；如果这一小段里确实无人说出对应台词，请返回 startSec: null, endSec: null。',
          '严格只返回 JSON：{"matches":[{"id":0,"startSec":410.5,"endSec":414.2}]}',
          `待查原画对白：${JSON.stringify(queryItems)}`,
          asrHint ? `这段区间内的残缺 ASR 参考（仅供辅助，可能有错漏字）：\n${asrHint}` : ''
        ].filter(Boolean).join('\n');

        const value = await requestJson(chatFn, config, [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:video/mp4;base64,${b64}` } }
          ]
        }], {
          signal,
          maxTokens: 1500,
          label: '音画联合精听补检原画对白',
          validate: res => (Array.isArray(res?.matches) ? res : undefined)
        });
        cachedMatches = value.matches;
        if (cacheFile) {
          await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
          const tmp = `${cacheFile}.tmp`;
          await fs.writeFile(tmp, JSON.stringify({ matches: cachedMatches }), 'utf8').catch(() => {});
          await fs.rename(tmp, cacheFile).catch(() => {});
        }
      } finally {
        await fs.rm(tmpMp4, { force: true }).catch(() => {});
      }
    }

    for (const record of (cachedMatches || [])) {
      const id = integer(record?.id);
      if (id < 0 || id >= pending.length || record?.startSec === null || record?.endSec === null) continue;
      const startSec = Number(record.startSec), endSec = Number(record.endSec);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
      if (endSec - startSec < 0.3 || endSec - startSec > 35) continue;
      if (startSec < globalStart - 1.5 || endSec > globalEnd + 1.5) continue;
      const start = Math.max(srcEntry.offset, startSec);
      const end = Math.min(srcEntry.end, endSec);
      if (end > start + 0.25) {
        hits.set(pending[id].partIndex, { start, end, skipAsrExtend: true });
      }
    }
  }
  return hits;
}

async function recoverDialogueAfterTimeline(project, initialHits, chatFn, config, options = {}) {
  const mergedHits = new Map(initialHits instanceof Map ? initialHits : []);
  let current = restoreDialogue(project, mergedHits);
  if (!current.unmatched?.length || !config?.baseUrl || !config?.model || !chatFn) {
    return current;
  }

  const parts = parseScript(project.script?.text);
  const windowed = computeTimelineWindows(project, parts, current.unmatched, mergedHits);

  // Pass 1: tighten ASR-based lookup using post-timeline narration brackets (especially if initialHits lacked timeline bounds).
  const retryItems = !initialHits?.size ? windowed : windowed.filter(w => w.windowHint && w.windowHint.maxSec - w.windowHint.minSec <= 320);
  if (retryItems.length && project.analysis?.source?.segments?.length) {
    const asrRetry = await locateUnmatchedWithModel(project, retryItems, chatFn, config, options);
    if (asrRetry.size) {
      for (const [partIndex, hit] of asrRetry) mergedHits.set(partIndex, hit);
      current = restoreDialogue(project, mergedHits);
    }
  }

  // Pass 2: if quotes are STILL missing (ASR missed shouting/dialect/foreign names), listen & read subtitles from compact AV clips.
  if (current.unmatched?.length) {
    const stillWindowed = computeTimelineWindows(project, parts, current.unmatched, mergedHits);
    const avHits = await recoverDialogueFromMedia(project, stillWindowed, chatFn, config, options);
    if (avHits.size) {
      for (const [partIndex, hit] of avHits) mergedHits.set(partIndex, hit);
      current = restoreDialogue(project, mergedHits);
    }
  }

  return current;
}

module.exports = {
  parseScript,
  locateQuote,
  restoreDialogue,
  locateUnmatchedWithModel,
  restoreDialogueWithModel,
  resolveOriginalMap,
  collectReservedIntervals,
  computeTimelineWindows,
  recoverDialogueFromMedia,
  recoverDialogueAfterTimeline
};
