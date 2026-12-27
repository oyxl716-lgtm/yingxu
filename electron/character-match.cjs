const fsSync = require('node:fs');
const path = require('node:path');

const COMMON_SURNAME_FAMILY = /^([\u4e00-\u9fa5]{1,3})(?:她|他|的)?(?:爹|爸|父亲|母亲|娘|妈)$/;

function normalizeToken(s) {
  return String(s || '').trim().replace(/^[\s【\[（(]+|[\s】\]）)]+$/g, '');
}

function loadOverviewText(project, cacheDir) {
  const inline = project?.analysis?.sourceIndex?.overview;
  if (typeof inline === 'string' && inline.trim()) return inline;
  if (!cacheDir) return '';
  try {
    const files = fsSync.readdirSync(cacheDir)
      .filter(n => n.startsWith('writer-source-index-') && n.endsWith('.json'));
    let best = '';
    let bestMtime = 0;
    for (const f of files) {
      const full = path.join(cacheDir, f);
      const st = fsSync.statSync(full);
      if (st.mtimeMs <= bestMtime) continue;
      const data = JSON.parse(fsSync.readFileSync(full, 'utf8'));
      if (typeof data?.overview === 'string' && data.overview.trim()) {
        best = data.overview;
        bestMtime = st.mtimeMs;
      }
    }
    return best;
  } catch {
    return '';
  }
}

function buildCharacterDirectory(project, scenes = [], cacheDir = null) {
  const aliasToId = new Map();
  const idToAliases = new Map();
  let nextId = 0;

  const ensureGroup = aliases => {
    const cleaned = aliases.map(normalizeToken).filter(a => a.length >= 2 && a.length <= 12);
    if (!cleaned.length) return null;
    let id = cleaned.map(a => aliasToId.get(a)).find(Boolean);
    if (!id) {
      id = `char_${nextId++}`;
      idToAliases.set(id, new Set());
    }
    const set = idToAliases.get(id);
    for (const a of cleaned) {
      aliasToId.set(a, id);
      set.add(a);
    }
    return id;
  };

  // Seed character aliases from writer-source-index character table (`**A（B / C）**：...`).
  const overview = loadOverviewText(project, cacheDir);
  if (overview) {
    for (const rawLine of overview.split(/\r?\n/)) {
      const line = rawLine.trim();
      const head = /^(?:\d+\.\s*)?\*{0,2}([^：:*\n（(]{2,12})(?:[（(]([^）)\n]{2,40})[）)])?\*{0,2}[：:]\s*(.*)$/.exec(line);
      if (!head) continue;
      const primary = normalizeToken(head[1]);
      if (/^(?:核心故事|真实场景|高能爆点|人物角色|阶段|总结)/.test(primary)) continue;
      const alts = head[2]
        ? head[2].split(/[/／、,，\s]+/).map(normalizeToken).filter(Boolean)
        : [];
      const id = ensureGroup([primary, ...alts]);
      if (!id) continue;

      // Capture simple family relations mentioned in bio: e.g., `王老凿：王牧的父亲`, `张石匠：...张老汉`
      const bio = head[3] || '';
      const parentMatch = /([^，,。；;的\s]{2,6})的(父亲|爹|母亲|娘|丈夫|妻子|媳妇|儿子|女儿)/.exec(bio);
      if (parentMatch) {
        const relChild = normalizeToken(parentMatch[1]);
        const role = parentMatch[2];
        if (role === '父亲' || role === '爹') {
          ensureGroup([primary, `${relChild}她爹`, `${relChild}他爹`, `${relChild}爹`, `${relChild}父亲`, `${relChild}的父亲`, ...alts]);
        } else if (role === '母亲' || role === '娘') {
          ensureGroup([primary, `${relChild}她娘`, `${relChild}他娘`, `${relChild}娘`, `${relChild}母亲`, `${relChild}的母亲`, ...alts]);
        }
      }
    }
  }

  // Merge aliases sharing a kinship stem (e.g., if `王牧` and `小环` are aliases, link `王牧她爹` <-> `小环她爹`).
  for (const [id, set] of [...idToAliases.entries()]) {
    const names = [...set];
    for (const n of names) {
      const fam = COMMON_SURNAME_FAMILY.exec(n);
      if (!fam) continue;
      const childId = aliasToId.get(fam[1]);
      if (!childId || childId === id || !idToAliases.has(childId)) continue;
      const suffix = n.endsWith('爹') || n.endsWith('父') || n.endsWith('父亲') ? ['她爹', '他爹', '爹', '父亲'] : ['她娘', '他娘', '娘', '母亲'];
      for (const childAlias of idToAliases.get(childId)) {
        for (const sf of suffix) {
          const derived = `${childAlias}${sf}`;
          aliasToId.set(derived, id);
          set.add(derived);
        }
      }
    }
  }

  // Register speakers parsed from `原画：` dialogue lines in script (e.g., `小环父亲`, `张石匠`, `婆婆`).
  const scriptSpeakers = new Set();
  for (const line of String(project?.script?.text || '').split(/\r?\n/)) {
    const m = /^([^\s：:，,。！？!?“"']{2,10})[：:]/.exec(line.trim());
    if (m && !/^(?:原画|原声|旁白|解说)$/.test(m[1])) scriptSpeakers.add(m[1]);
  }
  for (const sp of scriptSpeakers) {
    if (aliasToId.has(sp)) continue;
    const fam = COMMON_SURNAME_FAMILY.exec(sp);
    if (fam) {
      const childId = aliasToId.get(fam[1]);
      if (childId && idToAliases.has(childId)) {
        const suffix = /爹|爸|父/.test(sp) ? ['她爹', '他爹', '爹', '父亲'] : ['她娘', '他娘', '娘', '母亲'];
        const candidates = [];
        for (const ca of idToAliases.get(childId)) for (const sf of suffix) candidates.push(`${ca}${sf}`);
        const existingParent = candidates.map(c => aliasToId.get(c)).find(Boolean);
        if (existingParent) {
          ensureGroup([sp, ...idToAliases.get(existingParent)]);
          continue;
        }
      }
    }
    ensureGroup([sp]);
  }

  // Index frequent scene people tags so standalone minor characters still compare consistently.
  for (const sc of (scenes || [])) {
    for (const p of (sc?.people || [])) {
      const clean = normalizeToken(p);
      if (clean.length >= 2 && clean.length <= 10 && !aliasToId.has(clean)) {
        // Check common `X爹` / `X娘` prefix resolution before creating new standalone ID.
        const fam = COMMON_SURNAME_FAMILY.exec(clean);
        if (fam && aliasToId.has(fam[1])) {
          const cid = aliasToId.get(fam[1]);
          const suffix = /爹|爸|父/.test(clean) ? ['她爹', '他爹', '爹', '父亲'] : ['她娘', '他娘', '娘', '母亲'];
          let linked = null;
          for (const ca of idToAliases.get(cid)) {
            for (const sf of suffix) linked = linked || aliasToId.get(`${ca}${sf}`);
          }
          if (linked) {
            aliasToId.set(clean, linked);
            idToAliases.get(linked).add(clean);
            continue;
          }
        }
        ensureGroup([clean]);
      }
    }
  }

  const allAliases = [...aliasToId.keys()].sort((a, b) => b.length - a.length);
  return { aliasToId, idToAliases, allAliases };
}

function findMentionedCharacters(text, dir) {
  const src = String(text || '');
  if (!src || !dir?.allAliases?.length) return [];
  const hits = [];
  for (const alias of dir.allAliases) {
    let idx = src.indexOf(alias);
    while (idx >= 0) {
      // Avoid matching `小环` as standalone subject when followed directly by kinship like `小环她爹` / `小环父亲`.
      const tail = src.slice(idx + alias.length, idx + alias.length + 3);
      if (!/^(?:她爹|他爹|的爹|爹|父亲|她娘|他娘|的娘|娘|母亲)/.test(tail)) {
        const id = dir.aliasToId.get(alias);
        if (id && !hits.some(h => h.id === id)) hits.push({ id, alias, pos: idx });
      }
      idx = src.indexOf(alias, idx + alias.length);
    }
  }
  hits.sort((a, b) => a.pos - b.pos);
  return hits;
}

function sceneCharacters(scene, dir) {
  if (!scene || !dir) return new Set();
  const ids = new Set();
  for (const p of (scene.people || [])) {
    const id = dir.aliasToId.get(normalizeToken(p));
    if (id) ids.add(id);
  }
  if (!ids.size && scene.description) {
    for (const h of findMentionedCharacters(scene.description, dir)) ids.add(h.id);
  }
  return ids;
}

const THREAT_CUTAWAY_RE = /(?:遇上|遇到|遭遇|面对|防备|躲避|遭到|遇)(?:刺杀|暗杀|伏击|埋伏|狙击|偷袭|枪击|刺客|杀手)|(?:枪声|枪林弹雨|伏击|埋伏|狙击)/;
const SINGULAR_PRONOUN_RE = /(?:^|[，,；;\s]|在)[他她](?!们|俩|爹|娘|爸|妈|的)/;

function isThreatCutawayClause(text) {
  return THREAT_CUTAWAY_RE.test(String(text || ''));
}

function resolveScriptFallbackSubject(row, text, dir) {
  if (row?._prevSpeaker) {
    const sp = findMentionedCharacters(String(row._prevSpeaker), dir);
    if (sp.length) return [sp[0].id];
  }
  const script = String(row?.scriptText || '');
  const idx = script && text ? script.indexOf(text) : -1;
  if (idx > 0) {
    const priorText = script.slice(0, idx);
    const sentences = priorText.split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean);
    for (let s = sentences.length - 1; s >= 0; s--) {
      const m = findMentionedCharacters(sentences[s], dir);
      if (m.length) return [m[0].id];
    }
  }
  return [];
}

function extractClauseSubjects(rows, dir) {
  const result = new Array(rows.length).fill(null).map(() => []);
  if (!Array.isArray(rows) || !rows.length || !dir?.allAliases?.length) return result;
  let activeSubject = [];
  let paragraphLastSubject = [];
  let lastScriptText = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const text = String(row?.text || '').trim();
    const sameParagraph = Boolean(lastScriptText !== null && row?.scriptText === lastScriptText);
    const prev = i > 0 ? rows[i - 1] : null;
    const continuesSentence = Boolean(prev && sameParagraph && !/[。！？!?；;]$/.test(String(prev.text || '').trim()));
    if (!sameParagraph) {
      activeSubject = [];
      paragraphLastSubject = [];
      if (row?._prevSpeaker) {
        const sp = findMentionedCharacters(String(row._prevSpeaker), dir);
        if (sp.length) paragraphLastSubject = [sp[0].id];
      }
    } else if (!continuesSentence) {
      activeSubject = [];
    }
    lastScriptText = row?.scriptText ?? null;

    const mentions = findMentionedCharacters(text, dir);
    if (mentions.length) {
      // Prioritize the earliest named entity acting as clause subject; ignore object-only mentions after verbs like `给/把/让/劝/逼/替`.
      const primary = mentions[0];
      const prefix = text.slice(0, primary.pos);
      const isObjectOnly = /(?:给|把|替|帮|向|冲|对|和|与|跟|被|叫|让|不准|劝|逼|寻|接)$/.test(prefix);
      if (!isObjectOnly || !activeSubject.length) {
        activeSubject = [primary.id];
      }
      if (!isObjectOnly) paragraphLastSubject = [primary.id];
      result[i] = [...activeSubject];
    } else if (isThreatCutawayClause(text)) {
      // Clauses like `刚遇上刺杀` describe the external threat action and should allow adversary/action cutaways.
      result[i] = [];
    } else if (SINGULAR_PRONOUN_RE.test(text)) {
      const resolved = activeSubject.length
        ? activeSubject
        : (paragraphLastSubject.length ? paragraphLastSubject : resolveScriptFallbackSubject(row, text, dir));
      if (resolved.length) {
        activeSubject = [...resolved];
        paragraphLastSubject = [...resolved];
        result[i] = [...resolved];
      }
    } else if (!continuesSentence && row?._prevSpeaker && /^(?:说完|听完|话音|刚落)/.test(text)) {
      const resolved = resolveScriptFallbackSubject(row, text, dir);
      if (resolved.length) {
        activeSubject = [...resolved];
        paragraphLastSubject = [...resolved];
        result[i] = [...resolved];
      }
    } else if (continuesSentence && activeSubject.length) {
      result[i] = [...activeSubject];
    }
  }
  return result;
}

function intervalSubjectCoverage(start, end, subjectIds, scenes, dir) {
  if (!Array.isArray(subjectIds) || !subjectIds.length || !Array.isArray(scenes) || !scenes.length || !(end > start)) {
    return { subjectRatio: 1, wrongSingleRatio: 0, coveredDur: end - start };
  }
  const targetSet = new Set(subjectIds);
  const dur = end - start;
  let subjectDur = 0;
  let wrongSingleDur = 0;
  let totalOverlap = 0;

  for (const sc of scenes) {
    const ov = Math.min(end, sc.end) - Math.max(start, sc.start);
    if (ov <= 0.02) continue;
    totalOverlap += ov;
    const chars = sceneCharacters(sc, dir);
    if (!chars.size) {
      subjectDur += ov * 0.5;
      continue;
    }
    const hasTarget = [...chars].some(id => targetSet.has(id));
    if (hasTarget) subjectDur += ov;
    else wrongSingleDur += ov;
  }

  const denom = Math.max(dur, totalOverlap, 0.05);
  return {
    subjectRatio: subjectDur / denom,
    wrongSingleRatio: wrongSingleDur / denom,
    coveredDur: totalOverlap
  };
}

function findSceneAt(start, scenes) {
  if (!Array.isArray(scenes) || !scenes.length) return -1;
  const exact = scenes.findIndex(sc => start >= sc.start - 1e-4 && start < sc.end - 1e-4);
  if (exact >= 0) return exact;
  return scenes.findIndex(sc => start >= sc.start - 0.05 && start < sc.end);
}

function snapToTargetCharacterShotStart(start, maxEnd, subjectIds, scenes, dir) {
  if (!Array.isArray(scenes) || !scenes.length || !Array.isArray(subjectIds) || !subjectIds.length) return start;
  const targetSet = new Set(subjectIds);
  const hasTarget = sc => {
    const chars = sceneCharacters(sc, dir);
    return [...chars].some(id => targetSet.has(id));
  };
  const idx = findSceneAt(start, scenes);
  if (idx >= 0 && hasTarget(scenes[idx])) return start;
  for (let k = Math.max(0, idx); k < scenes.length; k++) {
    const sc = scenes[k];
    if (sc.start - start > 0.25) break;
    if (sc.start >= start - 0.05 && sc.end > start + 0.25 && sc.end <= maxEnd + 30 && hasTarget(sc)) {
      return Math.max(start, sc.start);
    }
  }
  return start;
}

function usableSubjectSpan(start, maxEnd, subjectIds, scenes, dir) {
  if (!Array.isArray(scenes) || !scenes.length) return maxEnd;
  let idx = findSceneAt(start, scenes);
  if (idx < 0) return maxEnd;
  const hasSubj = Array.isArray(subjectIds) && subjectIds.length > 0;
  const targetSet = new Set(subjectIds || []);
  const shotHasTarget = sc => {
    if (!hasSubj) return true;
    const chars = sceneCharacters(sc, dir);
    if (!chars.size) return false;
    return [...chars].some(id => targetSet.has(id));
  };
  if (hasSubj && !shotHasTarget(scenes[idx])) {
    const nextIdx = idx + 1;
    if (nextIdx < scenes.length && scenes[nextIdx].start - start <= 0.18 && shotHasTarget(scenes[nextIdx])) {
      idx = nextIdx;
    } else {
      return start;
    }
  }
  let cleanEnd = scenes[idx].end;
  for (let k = idx + 1; k < scenes.length && cleanEnd < maxEnd; k++) {
    const next = scenes[k];
    if (next.start - cleanEnd > 0.2) break;
    if (hasSubj && !shotHasTarget(next)) break;
    cleanEnd = next.end;
  }
  return Math.min(maxEnd, cleanEnd);
}

module.exports = {
  buildCharacterDirectory,
  findMentionedCharacters,
  sceneCharacters,
  isThreatCutawayClause,
  extractClauseSubjects,
  intervalSubjectCoverage,
  snapToTargetCharacterShotStart,
  usableSubjectSpan
};
