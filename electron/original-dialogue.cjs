// A script is data. Only explicit original-dialogue markers select source sound.
const crypto = require('node:crypto');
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
        (density >= 0.30 && res.maxRun >= 7 && recall >= 0.58)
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

  const slots = new Map();
  const insertedClips = [];
  const unmatched = [];
  let rowCursor = 0;
  let inserted = 0;
  let prevOrigEnd = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const next = parts.slice(i + 1).find(p => p.kind === 'narration');
    let slot = clips.length;
    if (next) {
      const ri = matchNarrationSlot(rows, rowCursor, next.text);
      if (ri < 0) {
        unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text });
        continue;
      }
      rowCursor = ri;
      slot = clips.findIndex(c => c.matchId === rows[ri].id);
      if (slot < 0) {
        unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text });
        continue;
      }
    }

    const slotNear = clips[Math.min(slot, clips.length - 1)]?.start || 0;
    const near = prevOrigEnd > 0 && (!slotNear || Math.abs(slotNear - prevOrigEnd) < 60) ? prevOrigEnd : slotNear;
    const hit = locateQuote(part.text, chars, near) || (aiHits instanceof Map ? aiHits.get(i) : null);
    if (!hit) {
      const prevNarration = parts.slice(0, i).reverse().find(p => p.kind === 'narration')?.text || '';
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, contextBefore: prevNarration, contextAfter: next?.text || '' });
      continue;
    }

    const { entry, hit: completed } = extendBoundedHit(part.text, hit, project.analysis.source.segments, project.source);
    if (!entry.source?.hasAudio) {
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text });
      continue;
    }
    let start = Math.max(entry.offset, Math.floor((completed.start - 0.08) * 30) / 30);
    let end = Math.min(Math.floor(entry.end * 30), Math.ceil((completed.end + 0.12) * 30)) / 30;

    // Prevent consecutive original-dialogue clips from replaying overlapping audio.
    let skipDuplicate = false;
    for (const prev of insertedClips) {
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
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text });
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
    insertedClips.push(clip);
    prevOrigEnd = Math.max(prevOrigEnd, end);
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
    const scored = [];
    for (let i = 0; i < segments.length; i++) {
      let end = i;
      while (end + 1 < segments.length && segments[end + 1].end - segments[i].start <= 18 && segments[end + 1].start - segments[end].end <= 3.5) {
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
    const prompt = [
      '你是影视对白定位助手。下面给出若干在解说文案中标为“原画”的人物对白，以及原片语音识别（ASR）候选时间段记录（格式：开始秒-结束秒|识别文字）。',
      '注意：ASR 常会在人物停顿处断句、出现口音/同音误词（例如“中国空军没有俘虏”断成“中国空军”和“我们也有服务”，或者外籍角色口音把“这才是真正的勇士，传我命令，厚葬这名空军”识别成“是尊敬的男人…这是我的命令 把这位余冠的人”），文案中的原画台词也可能做过轻微压缩或改写。',
      '重要要求：1）如果候选中有多处相似开头，必须核对整句及紧接台词语义与上下文（speaker/before/after），选出完整吻合的一处；2）若一句话中间有几秒停顿或后半句发生同音误识，startSec 与 endSec 必须覆盖到整句说完的最后一段结束时间，切忌只截前半句！',
      '请找出每条“原画”台词在原片 ASR 中对应的连续起止秒数（startSec, endSec）。如果候选中确实没有对应台词，请返回 startSec: null, endSec: null。',
      '严格只返回 JSON：{"matches":[{"id":0,"startSec":2433.8,"endSec":2440.2}]}，数量必须覆盖全部待查编号。',
      `待查原画对白：${JSON.stringify(items.map((item, id) => ({ id, speaker: item.speaker, quote: item.text, before: (item.contextBefore || '').slice(-80), after: (item.contextAfter || '').slice(0, 80) })))}`,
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

  let remaining = qNorm.length - 1 - res.matchedIndices[res.matchedIndices.length - 1];
  if (remaining < 3) return hit;

  let curStart = hit.start;
  let curEnd = Math.max(hit.end, matchedSegs[matchedSegs.length - 1].end);
  const lastIdx = segments.indexOf(matchedSegs[matchedSegs.length - 1]);
  if (lastIdx < 0) return hit;

  for (let nextIdx = lastIdx + 1; nextIdx < segments.length && remaining >= 2; nextIdx++) {
    const nextSeg = segments[nextIdx];
    const gap = nextSeg.start - curEnd;
    if (gap < -0.2 || gap > 2.4) break;
    const nextNorm = normalize(nextSeg.text);
    if (!nextNorm || nextNorm.length > remaining * 2 + 4) break;
    if (nextSeg.end - curStart > 16) break;
    curEnd = Math.min(duration, Math.max(curEnd, nextSeg.end));
    remaining -= nextNorm.length;
  }
  return { ...hit, start: curStart, end: curEnd };
}

async function resolveOriginalMap(project, chatFn, config, options = {}) {
  const result = new Map();
  if (!project?.source?.hasAudio || !project?.analysis?.source?.segments?.length) return result;
  const parts = parseScript(project.script?.text);
  const chars = sourceTimedChars(project);
  if (!chars.length) return result;
  const unmatched = [];
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const rawHit = locateQuote(part.text, chars, cursor);
    if (rawHit) {
      const { entry, hit } = extendBoundedHit(part.text, rawHit, project.analysis.source.segments, project.source);
      if (entry.source?.hasAudio) {
        result.set(i, hit);
        cursor = hit.end;
      }
    } else {
      const prevNarration = parts.slice(0, i).reverse().find(p => p.kind === 'narration')?.text || '';
      const nextNarration = parts.slice(i + 1).find(p => p.kind === 'narration')?.text || '';
      unmatched.push({ partIndex: i, speaker: part.speaker, text: part.text, contextBefore: prevNarration, contextAfter: nextNarration });
    }
  }
  if (unmatched.length && chatFn && config?.baseUrl && config?.model) {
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
  const intervals = [];
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.kind !== 'original') continue;
    const rawHit = locateQuote(part.text, chars, cursor) || (extraHits instanceof Map ? extraHits.get(i) : null);
    if (!rawHit) continue;
    const { entry, hit } = extendBoundedHit(part.text, rawHit, project.analysis.source.segments, project.source);
    cursor = hit.end;
    const start = Math.max(entry.offset, hit.start - 0.12);
    const end = Math.min(entry.end, hit.end + 0.12);
    if (end > start) intervals.push({ start, end, text: part.text });
  }
  return intervals;
}

module.exports = {
  parseScript,
  locateQuote,
  restoreDialogue,
  locateUnmatchedWithModel,
  restoreDialogueWithModel,
  resolveOriginalMap,
  collectReservedIntervals
};
