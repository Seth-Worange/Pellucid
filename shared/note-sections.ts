import { mapOutsideFences } from './markdown-utils.ts';
import type { NoteChange } from './protocol.ts';

export function splitNoteTitle(body: string) {
  const match = /^(?:[ \t]*\r?\n)* {0,3}#[ \t]+([^\r\n]+)(?:\r?\n(?:[ \t]*\r?\n)*)?/.exec(body);
  const title = match?.[1]?.replace(/[ \t]+#+[ \t]*$/, '').trim();
  return match && title ? { title, prefix: match[0], content: body.slice(match[0].length) }
    : { title: '', prefix: '', content: body };
}

// Additional headings in generated prose are sections of the same note.
export function noteSectionHeadings(body: string) {
  return mapOutsideFences(body, prose => prose.replace(/^ {0,3}#(?=[ \t])/gm, line => line + '#'));
}

// Strip generated evidence markers while retaining Markdown links, code and image placeholders.
export function cleanNoteReferences(text: string, known?: ReadonlySet<string>, onReference?: (id: string) => void) {
  return mapOutsideFences(text, prose => prose.replace(/(`[^`\n]*`)|[ \t]*\[(?:[EW]\d+)(?:\s*[,，、]\s*[EW]\d+)*\](?![(:\[])/g,
    (match, code: string | undefined) => {
      if (code) return code;
      const ids = match.match(/[EW]\d+/g) ?? [];
      if (known && !ids.every(id => known.has(id))) return match;
      ids.forEach(id => onReference?.(id));
      return '';
    }));
}

// Models vary the spelling of an evidence tag. Only normalize model output,
// never a handwritten draft. Keep links, equations and literal identifiers intact.
export function cleanGeneratedNote(text: string, onReference?: (id: string) => void) {
  const marker = /(\x60[^\x60\n]*\x60|\$\$[^]*?\$\$|\$[^$\n]+\$|\{\{image:[EW]\d+\}\}|!?\[[^\]\n]*\]\([^\n)]*\)|https?:\/\/\S+)|[ \t]*(?:[【\[（(［]\s*(?:(?:来源|原文|证据|参考|引用|source)\s*[:：]?\s*)?[EW]\d+(?:[\s,，、;；–—-]+[EW]\d+)*\s*[】\]）)］](?!\(|:|\[[^EW])|(?:来源|证据|引用)\s*[:：]\s*[EW]\d+(?:[ \t,，、]+[EW]\d+)*|(?<![a-z0-9_])[EW]\d+(?:[ \t,，、]+[EW]\d+)*(?=[。！？；，,;!?]|[ \t]*$))/gim;
  return mapOutsideFences(text, prose => prose.replace(marker, (match, literal: string | undefined, offset: number) => {
    if (literal) return literal;
    // Expert names (MoE), dimensions, etc. can look like trailing evidence IDs.
    if (/^[EW]\d/i.test(match.trimStart()) &&
        /(?:专家|expert|变量|参数|权重|维生素|节点|通道|型号|编号|等级|错误码|单元格|[=+*/])\s*$/i.test(prose.slice(Math.max(0, offset - 24), offset))) return match;
    for (const id of match.match(/[EW]\d+/gi) ?? []) onReference?.(id.toUpperCase());
    return '';
  }));
}

// Keep intact lines as context. Bound the comparison for very large pasted sections.
export function noteDiff(before: string, after: string) {
  const old = before.match(/[^\n]+\n?|\n/g) ?? [];
  const next = after.match(/[^\n]+\n?|\n/g) ?? [];
  const runs: { kind: 'same' | 'added' | 'removed'; text: string }[] = [];
  function push(kind: typeof runs[number]['kind'], text: string) {
    if (!text) return;
    const last = runs.at(-1);
    if (last?.kind === kind) last.text += text;
    else runs.push({ kind, text });
  }
  let i = 0, j = 0, endOld = old.length, endNext = next.length;
  while (i < endOld && j < endNext && old[i] === next[j]) { push('same', old[i++]!); j++; }
  while (endOld > i && endNext > j && old[endOld - 1] === next[endNext - 1]) { endOld--; endNext--; }
  const width = endNext - j + 1, startOld = i, startNext = j;
  if ((endOld - i + 1) * width <= 250_000) {
    const lengths = new Uint32Array((endOld - i + 1) * width);
    const index = (a: number, b: number) => (a - startOld) * width + b - startNext;
    for (let a = endOld - 1; a >= i; a--) {
      for (let b = endNext - 1; b >= j; b--) {
        const n = index(a, b);
        lengths[n] = old[a] === next[b] ? 1 + lengths[n + width + 1]! : Math.max(lengths[n + width]!, lengths[n + 1]!);
      }
    }
    while (i < endOld && j < endNext) {
      const n = index(i, j);
      if (old[i] === next[j]) { push('same', old[i++]!); j++; }
      else if (lengths[n + width]! >= lengths[n + 1]!) push('removed', old[i++]!);
      else push('added', next[j++]!);
    }
  }
  push('removed', old.slice(i, endOld).join(''));
  push('added', next.slice(j, endNext).join(''));
  push('same', next.slice(endNext).join(''));
  return runs;
}

// Offsets let us replace one section without normalizing whitespace anywhere else.
export function noteSections(body: string) {
  const starts = [{ heading: '', start: 0 }];
  let fence = '';
  for (const line of body.matchAll(/^.*$/gm)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line[0]);
    if (marker) {
      if (!fence && !(marker[1]!.startsWith('`') && marker[2]!.includes('`'))) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
    } else if (!fence && /^#{1,2}\s+/.test(line[0])) {
      starts.push({ heading: line[0].replace(/^#+\s+/, '').trim(), start: line.index });
    }
  }
  return starts.map(({ heading, start }, i) => {
    const text = body.slice(start, starts[i + 1]?.start).replace(/(?:\r?\n)+$/, '');
    return { heading, start, text };
  }).filter(s => s.text.trim());
}

export function noteChanges(body: string, generated: string, owned: string[], completePrevious = false): NoteChange[] {
  const current = noteSections(body);
  const proposed = noteSections(generated);
  const baseline = owned.flatMap(noteSections);
  const changes: NoteChange[] = proposed.flatMap(({ heading, text: after }, index) => {
    if (proposed.filter(s => s.heading === heading).length !== 1) return [];
    const matches = current.filter(s => s.heading === heading);
    const before = matches[0]?.text ?? '';
    const prior = baseline.find(s => s.heading === heading);
    if (matches.length > 1 || before === after || (prior && !before)) return [];
    const protectedText = !!before && (!prior || prior.text !== before);
    const following = before ? undefined : proposed.slice(index + 1).find(s => current.some(c => c.heading === s.heading));
    return [{ heading, before, after, ...(protectedText ? { protected: true } : {}), ...(following ? { insertBefore: following.heading } : {}) }];
  });
  if (completePrevious && proposed.length) {
    for (const part of current) {
      if (owned.includes(part.text) && !proposed.some(s => s.heading === part.heading)) changes.push({ heading: part.heading, before: part.text, after: '' });
    }
  }
  return changes;
}

// Replacing personal text and removing a section always require individual approval.
// A title can stand alone only when the proposal has no body changes.
export function hasNoteSelection(changes: NoteChange[] | undefined, skipped: Set<string>) {
  if (!changes) return true;
  const body=changes.filter(change=>!change.isTitle);
  return body.length ? body.some(change=>!skipped.has(change.heading)) : changes.length>0;
}

export function defaultOmissions(changes: NoteChange[] = []) {
  return new Set(changes.filter(c => !c.isTitle && (c.protected || !c.after)).map(c => c.heading));
}

export function mergeNoteChanges(body: string, changes: NoteChange[], owned: string[], approved: string[] = []) {
  const appliedHeadings = new Set<string>();
  for (const { heading, before, after, insertBefore, protected: protectedText } of changes) {
    const current = noteSections(body);
    const matches = current.filter(s => s.heading === heading);
    if (!after && !approved.includes(heading)) continue;
    if (before) {
      const match = matches[0];
      if (!match || matches.length !== 1 || match.text !== before) continue;
      if (protectedText ? !approved.includes(heading) : !owned.includes(before)) continue;
      body = body.slice(0, match.start) + after + body.slice(match.start + before.length);
      owned = owned.filter(text => text !== before);
    } else {
      if (matches.length || owned.some(text => noteSections(text)[0]?.heading === heading)) continue;
      const following = insertBefore !== undefined ? current.find(s => s.heading === insertBefore) : undefined;
      if (following) body = body.slice(0, following.start) + after + '\n\n' + body.slice(following.start);
      else body += (body ? '\n\n' : '') + after;
    }
    if (after && !protectedText) owned = [...owned, after];
    appliedHeadings.add(heading);
  }
  return { body, owned, applied: appliedHeadings.size, appliedHeadings };
}

// Used only when someone has edited the published page. Match intact sections exactly.
export function reconcilePublishedNote(previous: string, local: string, remote: string) {
  const original = noteSections(previous);
  const next = noteSections(local);
  let result = remote;
  const retained = new Set(original.map(s => s.heading).filter(h => next.some(s => s.heading === h)));
  if (original.filter(s => retained.has(s.heading)).map(s => s.heading).join('\n') !== next.filter(s => retained.has(s.heading)).map(s => s.heading).join('\n')) {
    return { conflict: '章节顺序' } as const;
  }
  if (new Set(original.map(s => s.heading)).size !== original.length ||
      new Set(next.map(s => s.heading)).size !== next.length) return { conflict: '重复的小标题' } as const;
  for (const old of original) {
    const change = next.find(s => s.heading === old.heading);
    if (change?.text === old.text) continue;
    const matches = noteSections(result).filter(s => s.heading === old.heading);
    const here = matches[0];
    if (!here || matches.length !== 1 || here.text !== old.text) return { conflict: old.heading || '开篇' } as const;
    result = result.slice(0, here.start) + (change?.text ?? '') + result.slice(here.start + here.text.length);
  }
  for (const added of next.filter(s => !original.some(old => old.heading === s.heading))) {
    if (noteSections(result).some(s => s.heading === added.heading)) return { conflict: added.heading || '开篇' } as const;
    result += (result ? '\n\n' : '') + added.text;
  }
  return { body: result } as const;
}
