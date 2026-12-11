import type { StudentCase } from '../types/domain.ts';

type Row = Record<string, unknown>;
const isRecord = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const keyed = (list: unknown[]): list is Array<Row & { id: string }> => list.every(v => isRecord(v) && typeof v.id === 'string');

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a,b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v,i) => sameValue(v,b[i]));
  if (isRecord(a) && isRecord(b)) return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b,key) && sameValue(a[key],b[key]));
  return false;
}

function mergeEdits(before: unknown, local: unknown, remote: unknown): unknown {
  if (sameValue(before,local)) return remote;
  if (Array.isArray(before) && Array.isArray(local) && Array.isArray(remote) && keyed(before) && keyed(local) && keyed(remote)) {
    const previous = new Map(before.map(v => [v.id,v]));
    const incoming = new Map(remote.map(v => [v.id,v]));
    const localIds = new Set(local.map(v => v.id));
    const added = remote.filter(v => !previous.has(v.id) && !localIds.has(v.id));
    // Preserve local ordering/deletion of existing items and keep newly issued remote items.
    const edited = local.filter(v => incoming.has(v.id) || !previous.has(v.id) || !sameValue(previous.get(v.id),v))
      .map(v => incoming.has(v.id) ? mergeEdits(previous.get(v.id),v,incoming.get(v.id)) : v);
    return [...added,...edited];
  }
  if (isRecord(before) && isRecord(local) && isRecord(remote)) {
    const merged = {...remote};
    for (const key of new Set([...Object.keys(before),...Object.keys(local)])) {
      if (Object.is(before[key],local[key])) continue;
      if (key in local) merged[key] = mergeEdits(before[key],local[key],remote[key]);
      else delete merged[key];
    }
    return merged;
  }
  return local;
}

export function mergeCaseEdits(before: StudentCase, local: StudentCase, remote: StudentCase): StudentCase {
  return mergeEdits(before,local,remote) as StudentCase;
}
