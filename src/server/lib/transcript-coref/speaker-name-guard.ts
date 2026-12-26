import {
  type CompiledAffixConfig,
  type LanguageAffixConfig,
  compileAffixConfig,
  compileCorefRelationTypes,
  compilePersonLabels,
  isCorefRelationType,
  isPersonLabel,
} from "./affix-config";
import {
  isHiraganaKey,
  isPartialNameMatch,
  normalizeName,
  toNameTokens,
  toReadingKey,
} from "./normalize-name";
import { sanitizeReading } from "./sanitize-mention";
import type {
  Mention,
  PlainTextGraph,
  ResolveMentionsOverrides,
  SpeakerNameConflict,
  SpeakerNameConflictVerdict,
  TranscriptSegment,
  TranscriptSpeaker,
} from "./schema";

const ALIAS_MARKERS: readonly RegExp[] = [
  /こと/u,
  /本名は/u,
  /ペンネームは/u,
  /愛称は/u,
  /と呼ばれて/u,
  /と呼んで/u,
  /\baka\b/iu,
  /also known as/iu,
  /nickname/iu,
  /pen[- ]?name/iu,
  /real name/iu,
];

export type SpeakerNameGuardSpeaker = {
  speakerId: string;
  displayName?: string;
  aliases: readonly string[];
  reading?: string;
  nameConfirmed?: boolean;
};

export type SpeakerNameGuardInput = {
  speakers: readonly SpeakerNameGuardSpeaker[];
  originalSpeakers?: readonly TranscriptSpeaker[];
  overrides?: ResolveMentionsOverrides;
  segments: readonly TranscriptSegment[];
  mentions?: readonly Mention[];
  plainTextGraph?: PlainTextGraph;
  estimatedReadings?: Readonly<Record<string, string | null>>;
  priorConflicts?: readonly SpeakerNameConflict[];
  affixConfig?: readonly LanguageAffixConfig[];
  honorificStrip?: "llm" | "config" | "both";
};

export type SpeakerNameClusterPreview = {
  speakerId: string;
  candidateNames: string[];
  clusters: string[][];
  confirmed: boolean;
};

type Candidate = {
  name: string;
  key: string;
  tokens: string[];
  readingKeys: Set<string>;
};

type ClusterState = {
  speaker: SpeakerNameGuardSpeaker;
  candidateNames: string[];
  clusters: string[][];
  confirmed: boolean;
  confirmSignals: string[];
};

/**
 * 話者ごとに表示名と別名を集め、同一人物の表記ゆれかどうかを判定する。
 * 再計算向け。LLM は呼ばない。3a で決まらない複数クラスタは保留する。
 */
export function evaluateSpeakerNameConflictsSync(input: SpeakerNameGuardInput): SpeakerNameConflict[] {
  const states = clusterSpeakers(input);
  const conflicts: SpeakerNameConflict[] = [];
  for (const state of states) {
    if (state.clusters.length < 2) continue;
    conflicts.push(decideWithoutLlm(state, input));
  }
  return conflicts.sort((a, b) => compareText(a.speakerId, b.speakerId));
}

/** 未確認でクラスタが 2 つ以上あり、3a でも同一人物と決まらない話者がいるか。 */
export function needsSpeakerNameDisambiguation(input: SpeakerNameGuardInput): boolean {
  const compiled = compileAffixConfig(input.affixConfig);
  const stripAffixes = (input.honorificStrip ?? "both") !== "llm";
  for (const state of clusterSpeakers(input)) {
    if (state.clusters.length < 2 || state.confirmed) continue;
    const context = analyzeSamePersonContext(state, input, compiled, stripAffixes);
    if (!context.merged) return true;
  }
  return false;
}

export function previewSpeakerNameClusters(input: SpeakerNameGuardInput): SpeakerNameClusterPreview[] {
  return clusterSpeakers(input).map((state) => ({
    speakerId: state.speaker.speakerId,
    candidateNames: state.candidateNames,
    clusters: state.clusters,
    confirmed: state.confirmed,
  }));
}

export function guardedSpeakerIds(conflicts: readonly SpeakerNameConflict[]): Set<string> {
  return new Set(conflicts.filter((item) => item.guarded).map((item) => item.speakerId));
}

export function applySpeakerNameGuard<T extends SpeakerNameGuardSpeaker>(
  speakers: readonly T[],
  conflicts: readonly SpeakerNameConflict[],
): T[] {
  const guarded = guardedSpeakerIds(conflicts);
  return speakers.map((speaker) => {
    if (!guarded.has(speaker.speakerId)) return speaker;
    return {
      ...speaker,
      displayName: speaker.speakerId,
      aliases: [],
      reading: undefined,
    };
  });
}

export function speakerIsNameConfirmed(
  speaker: SpeakerNameGuardSpeaker,
  overrides: ResolveMentionsOverrides | undefined,
): { confirmed: boolean; signals: string[] } {
  const signals: string[] = [];
  if (speaker.nameConfirmed === true) signals.push("name_confirmed");
  if (overrides?.speakerRenames && Object.hasOwn(overrides.speakerRenames, speaker.speakerId)) {
    signals.push("speaker_rename");
  }
  for (const split of overrides?.speakerSplits ?? []) {
    if (split.speakerId === speaker.speakerId) signals.push("speaker_split");
    if (split.parts.some((part) => part.speakerId === speaker.speakerId)) signals.push("speaker_split");
  }
  for (const merge of overrides?.speakerMerges ?? []) {
    if (merge.intoSpeakerId === speaker.speakerId) signals.push("speaker_merge");
    if (merge.fromSpeakerIds.includes(speaker.speakerId)) signals.push("speaker_merge");
  }
  return { confirmed: signals.length > 0, signals: unique(signals) };
}

function clusterSpeakers(input: SpeakerNameGuardInput): ClusterState[] {
  const compiled = compileAffixConfig(input.affixConfig);
  const stripAffixes = (input.honorificStrip ?? "both") !== "llm";
  const originalById = new Map((input.originalSpeakers ?? []).map((speaker) => [speaker.speakerId, speaker]));
  const states: ClusterState[] = [];
  for (const speaker of [...input.speakers].sort((a, b) => compareText(a.speakerId, b.speakerId))) {
    const original = originalById.get(speaker.speakerId);
    const merged: SpeakerNameGuardSpeaker = {
      ...speaker,
      nameConfirmed: speaker.nameConfirmed ?? original?.nameConfirmed,
    };
    const confirmation = speakerIsNameConfirmed(merged, input.overrides);
    const candidates = collectCandidates(merged, input, compiled, stripAffixes);
    states.push({
      speaker: merged,
      candidateNames: candidates.map((candidate) => candidate.name),
      clusters: clusterCandidates(candidates),
      confirmed: confirmation.confirmed,
      confirmSignals: confirmation.signals,
    });
  }
  return states;
}

function collectCandidates(
  speaker: SpeakerNameGuardSpeaker,
  input: SpeakerNameGuardInput,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): Candidate[] {
  const names: string[] = [];
  const push = (raw: string | undefined) => {
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length === 0 || trimmed === speaker.speakerId) return;
    if (names.includes(trimmed)) return;
    names.push(trimmed);
  };
  push(speaker.displayName);
  for (const alias of speaker.aliases) push(alias);

  return names.map((name) => {
    const form = normalizeName(name, compiled, { stripAffixes });
    return {
      name,
      key: form.key,
      tokens: form.tokens.length > 0 ? form.tokens : toNameTokens(form.display),
      readingKeys: readingKeysForName(name, speaker, input, compiled, stripAffixes),
    };
  });
}

function readingKeysForName(
  name: string,
  speaker: SpeakerNameGuardSpeaker,
  input: SpeakerNameGuardInput,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): Set<string> {
  const keys = new Set<string>();
  addReadingKey(keys, name, compiled, stripAffixes);
  const nameKey = normalizeName(name, compiled, { stripAffixes }).key;
  const displayKey = speaker.displayName
    ? normalizeName(speaker.displayName, compiled, { stripAffixes }).key
    : "";
  if (speaker.reading && (nameKey === displayKey || namesMatch(name, speaker.reading, compiled, stripAffixes))) {
    addReadingKey(keys, speaker.reading, compiled, stripAffixes);
  }
  for (const mention of input.mentions ?? []) {
    if (!mentionMatchesName(mention, name, compiled, stripAffixes)) continue;
    if (mention.reading) addReadingKey(keys, mention.reading, compiled, stripAffixes);
  }
  const graph = input.plainTextGraph;
  if (graph) {
    for (const node of graph.nodes) {
      if (!namesMatch(node.name, name, compiled, stripAffixes)) continue;
      const stored = typeof node.properties?.reading === "string" ? node.properties.reading : undefined;
      const estimated = input.estimatedReadings?.[node.name] ?? input.estimatedReadings?.[name];
      const reading = sanitizeReading(stored) ?? sanitizeReading(estimated ?? null);
      if (reading) addReadingKey(keys, reading, compiled, stripAffixes);
    }
  }
  const estimated = input.estimatedReadings?.[name];
  if (estimated) addReadingKey(keys, estimated, compiled, stripAffixes);
  return keys;
}

function mentionMatchesName(
  mention: Mention,
  name: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): boolean {
  return (
    namesMatch(mention.surface, name, compiled, stripAffixes) ||
    (mention.normalizedForm !== undefined && namesMatch(mention.normalizedForm, name, compiled, stripAffixes))
  );
}

function namesMatch(
  left: string,
  right: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): boolean {
  const a = normalizeName(left, compiled, { stripAffixes });
  const b = normalizeName(right, compiled, { stripAffixes });
  if (a.key.length >= 2 && a.key === b.key) return true;
  if (a.key.length >= 2 && b.key.length >= 2) {
    if (isPartialNameMatch(a.key, b.key, b.tokens) || isPartialNameMatch(b.key, a.key, a.tokens)) return true;
  }
  const leftReading = readingKeyOf(left, compiled, stripAffixes);
  const rightReading = readingKeyOf(right, compiled, stripAffixes);
  return leftReading !== null && leftReading === rightReading;
}

function clusterCandidates(candidates: readonly Candidate[]): string[][] {
  if (candidates.length === 0) return [];
  const parent = candidates.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      const next = parent[current];
      if (next === undefined) break;
      parent[current] = parent[next] ?? next;
      current = next;
    }
    return current;
  };
  const union = (left: number, right: number) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const left = candidates[i];
      const right = candidates[j];
      if (!left || !right) continue;
      if (candidatesEquivalent(left, right)) union(i, j);
    }
  }
  const groups = new Map<number, string[]>();
  candidates.forEach((candidate, index) => {
    const root = find(index);
    const list = groups.get(root) ?? [];
    list.push(candidate.name);
    groups.set(root, list);
  });
  return [...groups.values()]
    .map((names) => [...names].sort(compareText))
    .sort((a, b) => compareText(a[0] ?? "", b[0] ?? ""));
}

function candidatesEquivalent(left: Candidate, right: Candidate): boolean {
  if (left.key.length >= 2 && left.key === right.key) return true;
  if (left.key.length >= 2 && right.key.length >= 2) {
    if (isPartialNameMatch(left.key, right.key, right.tokens)) return true;
    if (isPartialNameMatch(right.key, left.key, left.tokens)) return true;
  }
  for (const key of left.readingKeys) {
    if (right.readingKeys.has(key)) return true;
  }
  return false;
}

function decideWithoutLlm(state: ClusterState, input: SpeakerNameGuardInput): SpeakerNameConflict {
  if (state.confirmed) {
    return conflictFrom(state, {
      status: "confirmed",
      guarded: false,
      stage: "confirmed",
      verdict: "same_person",
      signals: state.confirmSignals,
      segmentIds: [],
    });
  }
  const compiled = compileAffixConfig(input.affixConfig);
  const stripAffixes = (input.honorificStrip ?? "both") !== "llm";
  const context = analyzeSamePersonContext(state, input, compiled, stripAffixes);
  if (context.merged) {
    return conflictFrom(state, {
      status: "merged_by_context",
      guarded: false,
      stage: "context",
      verdict: "same_person",
      signals: context.signals,
      segmentIds: context.segmentIds,
    });
  }
  const prior = input.priorConflicts?.find((item) => item.speakerId === state.speaker.speakerId);
  if (prior?.status === "merged_by_context" && prior.guarded === false) {
    return conflictFrom(state, {
      status: "merged_by_context",
      guarded: false,
      stage: prior.basis.stage === "llm" ? "llm" : "context",
      verdict: "same_person",
      signals: unique(["prior_decision", ...prior.basis.signals]),
      segmentIds: prior.basis.segmentIds,
    });
  }
  return conflictFrom(state, {
    status: "held",
    guarded: true,
    stage: "hold",
    verdict: "unknown",
    signals: context.signals.length > 0 ? context.signals : ["insufficient_context"],
    segmentIds: context.segmentIds,
  });
}

export function analyzeSamePersonContext(
  state: Pick<ClusterState, "speaker" | "clusters">,
  input: SpeakerNameGuardInput,
  compiled: CompiledAffixConfig = compileAffixConfig(input.affixConfig),
  stripAffixes: boolean = (input.honorificStrip ?? "both") !== "llm",
): { merged: boolean; signals: string[]; segmentIds: string[] } {
  const parent = state.clusters.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      const next = parent[current];
      if (next === undefined) break;
      parent[current] = parent[next] ?? next;
      current = next;
    }
    return current;
  };
  const union = (left: number, right: number) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  const signals: string[] = [];
  const segmentIds: string[] = [];

  for (const segment of input.segments) {
    if (segment.speakerId !== state.speaker.speakerId) continue;
    if (!ALIAS_MARKERS.some((marker) => marker.test(segment.text))) continue;
    const hit = clustersMentioned(segment.text, state.clusters, compiled, stripAffixes);
    if (hit.length < 2) continue;
    for (let i = 1; i < hit.length; i += 1) {
      const first = hit[0];
      const next = hit[i];
      if (first === undefined || next === undefined) continue;
      union(first, next);
    }
    signals.push("alias_phrasing");
    if (!segmentIds.includes(segment.segmentId)) segmentIds.push(segment.segmentId);
  }

  const graph = input.plainTextGraph;
  if (graph) {
    const personLabels = compilePersonLabels();
    const corefTypes = compileCorefRelationTypes();
    const nodeCluster = new Map<string, number>();
    for (const node of graph.nodes) {
      const label = node.label ?? node.type;
      if (label && !isPersonLabel(label, personLabels)) continue;
      const index = clusterIndexForName(node.name, state.clusters, compiled, stripAffixes);
      if (index === undefined) continue;
      nodeCluster.set(node.id, index);
    }
    for (const relation of graph.relationships) {
      if (!isCorefRelationType(relation.type, corefTypes)) continue;
      const left = nodeCluster.get(relation.sourceId);
      const right = nodeCluster.get(relation.targetId);
      if (left === undefined || right === undefined || left === right) continue;
      union(left, right);
      signals.push("plaintext_identity_relation");
    }
  }

  const roots = new Set(state.clusters.map((_, index) => find(index)));
  return {
    merged: roots.size <= 1,
    signals: unique(signals),
    segmentIds,
  };
}

export function conflictFrom(
  state: {
    speaker: Pick<SpeakerNameGuardSpeaker, "speakerId">;
    candidateNames: string[];
    clusters: string[][];
  },
  decision: {
    status: SpeakerNameConflict["status"];
    guarded: boolean;
    stage: SpeakerNameConflict["basis"]["stage"];
    verdict: SpeakerNameConflictVerdict;
    signals: string[];
    segmentIds: string[];
  },
): SpeakerNameConflict {
  return {
    speakerId: state.speaker.speakerId,
    entityId: `entity:speaker:${state.speaker.speakerId}`,
    candidateNames: state.candidateNames,
    clusters: state.clusters,
    status: decision.status,
    guarded: decision.guarded,
    basis: {
      stage: decision.stage,
      verdict: decision.verdict,
      signals: decision.signals,
      segmentIds: decision.segmentIds,
    },
  };
}

export function clusterStateForSpeaker(
  input: SpeakerNameGuardInput,
  speakerId: string,
): ClusterState | undefined {
  return clusterSpeakers(input).find((state) => state.speaker.speakerId === speakerId);
}

export function speakersNeedingLlm(input: SpeakerNameGuardInput): ClusterState[] {
  const compiled = compileAffixConfig(input.affixConfig);
  const stripAffixes = (input.honorificStrip ?? "both") !== "llm";
  return clusterSpeakers(input).filter((state) => {
    if (state.clusters.length < 2 || state.confirmed) return false;
    return !analyzeSamePersonContext(state, input, compiled, stripAffixes).merged;
  });
}

function clustersMentioned(
  text: string,
  clusters: readonly (readonly string[])[],
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): number[] {
  const hits: number[] = [];
  clusters.forEach((cluster, index) => {
    if (cluster.some((name) => textMentionsName(text, name, compiled, stripAffixes))) hits.push(index);
  });
  return hits;
}

function clusterIndexForName(
  name: string,
  clusters: readonly (readonly string[])[],
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): number | undefined {
  const index = clusters.findIndex((cluster) =>
    cluster.some((candidate) => namesMatch(name, candidate, compiled, stripAffixes)),
  );
  return index >= 0 ? index : undefined;
}

function textMentionsName(
  text: string,
  name: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): boolean {
  const haystack = text.normalize("NFKC");
  const needle = name.normalize("NFKC").trim();
  if (needle.length >= 2 && haystack.includes(needle)) return true;
  const stripped = normalizeName(name, compiled, { stripAffixes }).display;
  return stripped.length >= 2 && haystack.includes(stripped);
}

function addReadingKey(
  keys: Set<string>,
  raw: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): void {
  const key = readingKeyOf(raw, compiled, stripAffixes);
  if (key) keys.add(key);
}

function readingKeyOf(raw: string, compiled: CompiledAffixConfig, stripAffixes: boolean): string | null {
  if (raw.trim().length === 0) return null;
  const key = toReadingKey(raw, compiled, { stripAffixes });
  if (key.length < 2 || !isHiraganaKey(key)) return null;
  return key;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
