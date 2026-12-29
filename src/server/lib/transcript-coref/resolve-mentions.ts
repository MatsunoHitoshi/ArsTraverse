import {
  type CompiledAffixConfig,
  compileAffixConfig,
  compileCorefRelationTypes,
  compilePersonLabels,
  isPersonLabel,
} from "./affix-config";
import { buildTranscriptGraph } from "./build-graph";
import {
  type NormalizedName,
  classifyPronoun,
  isHiraganaKey,
  isListedReferringExpression,
  isPartialNameMatch,
  isPluralPronoun,
  normalizeName,
  normalizePronounToken,
  readingEditDistance,
  toNameTokens,
  toReadingKey,
} from "./normalize-name";
import { sanitizeReading } from "./sanitize-mention";
import {
  evaluateSpeakerNameConflictsSync,
  guardedSpeakerIds,
  type SpeakerNameGuardSpeaker,
} from "./speaker-name-guard";
import type {
  EntityCandidate,
  HonorificStripMode,
  KnownEntity,
  Mention,
  MentionResolution,
  MentionResolutionMethod,
  MentionResolutionResult,
  ResolveMentionsInput,
  ResolveMentionsOverrides,
  ResolvedEntity,
  SpeakerNameConflict,
  TranscriptSegment,
  TranscriptSpeaker,
} from "./schema";
import { TRANSCRIPT_COREF_SCHEMA_VERSION } from "./schema";

const PERSON_LABEL = "Person";
const FALLBACK_ENTITY_LABEL = "Entity";
const SPEAKER_ENTITY_PREFIX = "entity:speaker:";

/** 一人称を話者に結ぶときの抽出器確信度の下限。未指定なら kind を信頼する。 */
export const SPEAKER_LINK_CONFIDENCE_THRESHOLD = 0.8;

export const RESOLUTION_CONFIDENCE = {
  manual: 1,
  exact: 0.95,
  affixStripped: 0.9,
  partialName: 0.75,
  speakerLink: 0.85,
  addresseeTwoParty: 0.8,
  addresseeVocative: 0.72,
  addresseePrevious: 0.55,
  ambiguous: 0.4,
  unresolved: 0,
} as const;

const ADDRESS_SEPARATOR = /^[\s、,，.。！!？?]*$/u;

export type MutableSpeaker = {
  speakerId: string;
  displayName?: string;
  aliases: string[];
  readings: string[];
  sourceSpeakerIds: string[];
  nameConfirmed?: boolean;
  role?: TranscriptSpeaker["role"];
};

type Anchor = {
  entityId: string;
  name: string;
  label: string;
  speakerId?: string;
  keys: Set<string>;
  tokens: Set<string>;
  readingKeys: Set<string>;
  reading: string | null;
};

type EntityBuilder = {
  entityId: string;
  name: string;
  label: string;
  aliases: Set<string>;
  speakerIds: string[];
  mentionIds: string[];
  displayCandidates: { name: string; rank: number }[];
  nameLocked: boolean;
  reading: string | null;
  /** 名前メンションのうち、この実体の名前か別名に一致したものの読み。 */
  nameReadings: string[];
};

type NameWork = {
  mention: Mention;
  form: NormalizedName;
  rank: number;
  affixStripped: boolean;
};

/**
 * 抽出結果・話者表・手動上書きだけからメンションを実体へ対応づける。
 * 入力は変更しない。同じ入力なら実体 ID と並びは同じになる。
 * 話者の修正は renames → splits → merges の順。分割は元の segment.speakerId を見る。
 */
export function resolveMentions(input: ResolveMentionsInput): MentionResolutionResult {
  const honorificStrip = input.options?.honorificStrip ?? "both";
  const resolveSpeakerSelfReference = input.options?.resolveSpeakerSelfReference ?? true;
  const emitUnresolved = input.options?.emitUnresolved ?? true;
  const compiled = compileAffixConfig(input.options?.affixConfig ?? undefined);
  const personLabels = compilePersonLabels(input.options?.personLabels);
  const stripAffixes = honorificStrip !== "llm";
  const mentions = dedupeMentions(input.extraction.rawMentions);
  const { roster, segmentSpeaker, canonicalSpeakerId } = applySpeakerOverrides(
    input.speakers,
    input.segments,
    input.overrides,
  );
  const speakerNameConflicts = evaluateSpeakerNameConflictsSync({
    speakers: rosterAsGuardSpeakers(roster),
    originalSpeakers: input.speakers,
    overrides: input.overrides,
    segments: input.segments,
    mentions: mentions,
    plainTextGraph: input.plainTextGraph,
    priorConflicts: input.speakerNameConflicts,
    affixConfig: input.options?.affixConfig,
    honorificStrip,
  });
  applyGuardToRoster(roster, speakerNameConflicts);

  const segmentIndex = new Map<string, number>();
  const segmentById = new Map<string, TranscriptSegment>();
  input.segments.forEach((segment, index) => {
    if (segmentIndex.has(segment.segmentId)) return;
    segmentIndex.set(segment.segmentId, index);
    segmentById.set(segment.segmentId, segment);
  });

  const rankOf = new Map<string, number>();
  const ranked = [...mentions].sort((a, b) => compareMentions(a, b, segmentIndex));
  ranked.forEach((mention, index) => {
    rankOf.set(mention.mentionId, index);
  });

  const anchors = buildAnchors(
    roster,
    input.knownEntities ?? [],
    compiled,
    stripAffixes,
    personLabels,
  );
  const resolutions = new Map<string, MentionResolution>();
  const entities = new Map<string, EntityBuilder>();

  const prepare = (raw: string): NormalizedName => normalizeName(raw, compiled, { stripAffixes });

  const speakerName = (speaker: MutableSpeaker): string =>
    speaker.displayName ?? speaker.aliases[0] ?? speaker.speakerId;

  const ensureSpeakerEntity = (speaker: MutableSpeaker): EntityBuilder => {
    const entityId = speakerEntityId(speaker.speakerId);
    const existing = entities.get(entityId);
    if (existing) return existing;
    const builder: EntityBuilder = {
      entityId,
      name: speakerName(speaker),
      label: PERSON_LABEL,
      aliases: new Set(speaker.aliases.filter((alias) => alias !== speakerName(speaker))),
      speakerIds: [...speaker.sourceSpeakerIds],
      mentionIds: [],
      displayCandidates: [],
      nameLocked: true,
      reading: speaker.readings[0] ?? null,
      nameReadings: [],
    };
    entities.set(entityId, builder);
    return builder;
  };

  const ensureAnchorEntity = (anchor: Anchor): EntityBuilder => {
    const existing = entities.get(anchor.entityId);
    if (existing) return existing;
    if (anchor.speakerId) {
      const speaker = roster.get(anchor.speakerId);
      if (speaker) return ensureSpeakerEntity(speaker);
    }
    const builder: EntityBuilder = {
      entityId: anchor.entityId,
      name: anchor.name,
      label: anchor.label,
      aliases: new Set(),
      speakerIds: [],
      mentionIds: [],
      displayCandidates: [],
      nameLocked: true,
      reading: anchor.reading,
      nameReadings: [],
    };
    entities.set(anchor.entityId, builder);
    return builder;
  };

  const ensureNameEntity = (entityId: string, label: string): EntityBuilder => {
    const existing = entities.get(entityId);
    if (existing) return existing;
    const builder: EntityBuilder = {
      entityId,
      name: "",
      label,
      aliases: new Set(),
      speakerIds: [],
      mentionIds: [],
      displayCandidates: [],
      nameLocked: false,
      reading: null,
      nameReadings: [],
    };
    entities.set(entityId, builder);
    return builder;
  };

  const remember = (builder: EntityBuilder, mention: Mention, display: string, rank: number) => {
    builder.mentionIds.push(mention.mentionId);
    if (display.length > 0) builder.displayCandidates.push({ name: display, rank });
    const reading = readingForEntityName(builder, mention, compiled);
    if (reading) builder.nameReadings.push(reading);
  };

  const utteranceSpeakerId = (mention: Mention): string =>
    canonicalSpeakerId(segmentSpeaker.get(mention.segmentId) ?? mention.speakerId);

  applyManual();
  applyNames();
  applyReferringExpressions();
  applyFirstPerson();
  applySecondPerson();
  fillUnresolved();

  const entityList = [...entities.values()]
    .map((builder) => finalizeEntity(builder, rankOf))
    .filter((entity) => entity.mentionIds.length > 0)
    .sort(
      (a, b) =>
        minRank(a, rankOf) - minRank(b, rankOf) || compareText(a.entityId, b.entityId),
    );

  const mentionResolutions: Record<string, MentionResolution> = {};
  for (const mention of ranked) {
    const resolution = resolutions.get(mention.mentionId);
    if (!resolution) continue;
    mentionResolutions[mention.mentionId] = resolution;
  }

  const graph = buildTranscriptGraph({
    entities: entityList,
    mentionResolutions,
    rawRelations: input.extraction.rawRelations,
    emitUnresolved,
    corefRelationTypes: compileCorefRelationTypes(input.options?.corefRelationTypes),
  });
  const sameEntityWarning =
    graph.sameEntityRelationIds.length === 0
      ? undefined
      : {
          code: "same_entity_relation" as const,
          windowId: "",
          detail: `${graph.sameEntityRelationIds.length} relations joined the same entity and were dropped`,
          count: graph.sameEntityRelationIds.length,
          relationIds: graph.sameEntityRelationIds,
        };

  return {
    entities: entityList,
    mentionResolutions,
    graph: graph.graph,
    unresolvedRelations: graph.unresolvedRelations,
    ...(speakerNameConflicts.length > 0 ? { speakerNameConflicts } : {}),
    meta: {
      schemaVersion: TRANSCRIPT_COREF_SCHEMA_VERSION,
      ...(sameEntityWarning ? { warnings: [sameEntityWarning] } : {}),
    },
  };

  function applyManual() {
    const links = input.overrides?.mentionToEntity;
    if (!links) return;
    for (const mention of ranked) {
      if (!Object.hasOwn(links, mention.mentionId)) continue;
      const target = links[mention.mentionId];
      if (target === undefined) continue;
      if (target === null) {
        resolutions.set(mention.mentionId, {
          entityId: null,
          status: "unresolved",
          method: "manual",
          confidence: RESOLUTION_CONFIDENCE.manual,
          reason: "manual_unresolved",
        });
        continue;
      }
      const entityId = canonicalizeEntityId(target);
      const form = prepare(mentionSource(mention, honorificStrip));
      const builder = ensureManualEntity(entityId, mention, form);
      remember(builder, mention, form.display, rankOf.get(mention.mentionId) ?? 0);
      resolutions.set(mention.mentionId, {
        entityId: builder.entityId,
        status: "resolved",
        method: "manual",
        confidence: RESOLUTION_CONFIDENCE.manual,
        reason: "manual_link",
      });
    }
  }

  function ensureManualEntity(entityId: string, mention: Mention, form: NormalizedName): EntityBuilder {
    const existing = entities.get(entityId);
    if (existing) return existing;
    if (entityId.startsWith(SPEAKER_ENTITY_PREFIX)) {
      const speaker = roster.get(entityId.slice(SPEAKER_ENTITY_PREFIX.length));
      if (speaker) return ensureSpeakerEntity(speaker);
    }
    const anchor = anchors.find((item) => item.entityId === entityId);
    if (anchor) return ensureAnchorEntity(anchor);
    const label = mentionLabel(mention) ?? FALLBACK_ENTITY_LABEL;
    const builder = ensureNameEntity(entityId, label);
    builder.name = form.display.length > 0 ? form.display : mention.surface;
    return builder;
  }

  function canonicalizeEntityId(entityId: string): string {
    if (!entityId.startsWith(SPEAKER_ENTITY_PREFIX)) return entityId;
    const speakerId = canonicalSpeakerId(entityId.slice(SPEAKER_ENTITY_PREFIX.length));
    if (!roster.has(speakerId)) return entityId;
    return speakerEntityId(speakerId);
  }

  function applyNames() {
    const works: NameWork[] = [];
    for (const mention of ranked) {
      if (resolutions.has(mention.mentionId)) continue;
      if (!isNameTarget(mention, compiled)) continue;
      const form = prepare(mentionSource(mention, honorificStrip));
      const surfaceKey = normalizeName(mention.surface, compiled, { stripAffixes: false }).key;
      if (form.key.length === 0) {
        resolutions.set(mention.mentionId, unresolved("empty_name"));
        continue;
      }
      works.push({
        mention,
        form,
        rank: rankOf.get(mention.mentionId) ?? 0,
        affixStripped: form.key !== surfaceKey,
      });
    }

    const buckets = new Map<string, NameWork[]>();
    for (const work of works) {
      const label = mentionLabel(work.mention);
      const matched = matchAnchors(anchors, work.form.key, label);
      if (matched.anchors.length === 1) {
        const anchor = matched.anchors[0];
        if (!anchor) continue;
        linkAnchor(work, anchor, matched.partial);
        continue;
      }
      if (matched.anchors.length > 1) {
        resolutions.set(work.mention.mentionId, {
          entityId: null,
          status: "ambiguous",
          confidence: RESOLUTION_CONFIDENCE.ambiguous,
          reason: "ambiguous_name",
          candidates: toCandidates(matched.anchors),
        });
        continue;
      }
      const readingKey = mentionReadingKey(work.mention, compiled, stripAffixes);
      const byReading = matchReadingAnchors(anchors, readingKey, label);
      if (byReading.exact.length === 1) {
        const anchor = byReading.exact[0];
        if (!anchor) continue;
        linkAnchor(work, anchor, false);
        const resolution = resolutions.get(work.mention.mentionId);
        if (resolution) resolution.reason = "reading_match";
        continue;
      }
      if (byReading.exact.length > 1) {
        resolutions.set(work.mention.mentionId, {
          entityId: null,
          status: "ambiguous",
          confidence: RESOLUTION_CONFIDENCE.ambiguous,
          reason: "ambiguous_reading",
          candidates: toCandidates(byReading.exact),
        });
        continue;
      }
      if (byReading.near.length > 0) {
        resolutions.set(work.mention.mentionId, {
          entityId: null,
          status: "ambiguous",
          confidence: RESOLUTION_CONFIDENCE.ambiguous,
          reason: "reading_near",
          candidates: toCandidates(byReading.near),
        });
        continue;
      }
      const bucketKey = `${work.form.key}\u0000${label ?? ""}`;
      const bucket = buckets.get(bucketKey) ?? [];
      bucket.push(work);
      buckets.set(bucketKey, bucket);
    }

    const byKey = new Map<string, { label: string | undefined; items: NameWork[] }[]>();
    for (const [bucketKey, items] of buckets) {
      const separator = bucketKey.indexOf("\u0000");
      const key = bucketKey.slice(0, separator);
      const labelRaw = bucketKey.slice(separator + 1);
      const label = labelRaw.length > 0 ? labelRaw : undefined;
      const list = byKey.get(key) ?? [];
      list.push({ label, items });
      byKey.set(key, list);
    }

    for (const [key, groups] of byKey) {
      const labeled = groups
        .filter((group) => group.label !== undefined)
        .sort((a, b) => compareText(a.label ?? "", b.label ?? ""));
      const unlabeled = groups.find((group) => group.label === undefined);
      const labeledBuilders = labeled.map((group) => {
        const label = group.label ?? FALLBACK_ENTITY_LABEL;
        const builder = ensureNameEntity(nameEntityId(label, key), label);
        for (const work of group.items) linkBuilder(work, builder, false);
        sealName(builder);
        return builder;
      });
      if (!unlabeled) continue;
      if (labeledBuilders.length === 1) {
        const only = labeledBuilders[0];
        if (!only) continue;
        for (const work of unlabeled.items) linkBuilder(work, only, false);
        continue;
      }
      if (labeledBuilders.length > 1) {
        const candidates = toCandidates(
          labeledBuilders.map((builder) => ({
            entityId: builder.entityId,
            name: builder.name,
            label: builder.label,
            speakerId: undefined,
            keys: new Set<string>(),
            tokens: new Set<string>(),
            readingKeys: new Set<string>(),
            reading: null,
          })),
        );
        for (const work of unlabeled.items) {
          resolutions.set(work.mention.mentionId, {
            entityId: null,
            status: "ambiguous",
            confidence: RESOLUTION_CONFIDENCE.ambiguous,
            reason: "ambiguous_name",
            candidates,
          });
        }
        continue;
      }
      const builder = ensureNameEntity(nameEntityId(FALLBACK_ENTITY_LABEL, key), FALLBACK_ENTITY_LABEL);
      for (const work of unlabeled.items) linkBuilder(work, builder, false);
    }
  }

  function linkAnchor(work: NameWork, anchor: Anchor, partial: boolean) {
    const builder = ensureAnchorEntity(anchor);
    linkBuilder(work, builder, partial);
  }

  function linkBuilder(work: NameWork, builder: EntityBuilder, partial: boolean) {
    remember(builder, work.mention, work.form.display, work.rank);
    const scored = scoreNameMatch(partial, work.affixStripped);
    resolutions.set(work.mention.mentionId, {
      entityId: builder.entityId,
      status: "resolved",
      method: scored.method,
      confidence: scored.confidence,
      reason: scored.reason,
    });
  }

  function applyFirstPerson() {
    for (const mention of ranked) {
      if (resolutions.has(mention.mentionId)) continue;
      if (classifyPronoun(mention, compiled) !== "first") continue;
      const selfId = utteranceSpeakerId(mention);
      const candidate = speakerCandidate(selfId);
      if (isPluralPronoun(mention, "first", compiled)) {
        resolutions.set(mention.mentionId, unresolved("plural_first_person", candidate));
        continue;
      }
      if (!resolveSpeakerSelfReference) {
        resolutions.set(mention.mentionId, unresolved("self_reference_disabled", candidate));
        continue;
      }
      if (mention.reflexiveSuspected) {
        resolutions.set(mention.mentionId, unresolved("reflexive_suspected", candidate));
        continue;
      }
      if (isJibunMention(mention)) {
        resolutions.set(mention.mentionId, unresolved("reflexive_pronoun", candidate));
        continue;
      }
      if (
        mention.extractorConfidence !== undefined &&
        mention.extractorConfidence < SPEAKER_LINK_CONFIDENCE_THRESHOLD
      ) {
        resolutions.set(mention.mentionId, unresolved("low_extractor_confidence", candidate));
        continue;
      }
      const speaker = roster.get(selfId);
      if (!speaker) {
        resolutions.set(mention.mentionId, unresolved("unknown_speaker"));
        continue;
      }
      const builder = ensureSpeakerEntity(speaker);
      remember(builder, mention, "", rankOf.get(mention.mentionId) ?? 0);
      resolutions.set(mention.mentionId, {
        entityId: builder.entityId,
        status: "resolved",
        method: "speaker_link",
        confidence: mention.extractorConfidence ?? RESOLUTION_CONFIDENCE.speakerLink,
        reason: "speaker_first_person",
      });
    }
  }

  function applySecondPerson() {
    const rosterList = [...roster.values()];
    for (const mention of ranked) {
      if (resolutions.has(mention.mentionId)) continue;
      if (classifyPronoun(mention, compiled) !== "second") continue;
      const selfId = utteranceSpeakerId(mention);
      if (isPluralPronoun(mention, "second", compiled)) {
        resolutions.set(
          mention.mentionId,
          unresolved("plural_second_person", addresseeCandidates(selfId)),
        );
        continue;
      }
      if (rosterList.length === 2) {
        const others = rosterList.filter((speaker) => speaker.speakerId !== selfId);
        const other = others.length === 1 ? others[0] : undefined;
        if (other) {
          linkAddressee(
            mention,
            ensureSpeakerEntity(other).entityId,
            RESOLUTION_CONFIDENCE.addresseeTwoParty,
            "addressee_two_party",
          );
          continue;
        }
      }
      const vocative = findVocative(mention, selfId);
      if (vocative.kind === "entity") {
        const builder = ensureExistingOrSpeaker(vocative.entityId);
        if (builder) {
          linkAddressee(
            mention,
            builder.entityId,
            RESOLUTION_CONFIDENCE.addresseeVocative,
            "addressee_vocative",
          );
          continue;
        }
      }
      if (vocative.kind === "ambiguous") {
        resolutions.set(mention.mentionId, {
          entityId: null,
          status: "ambiguous",
          confidence: RESOLUTION_CONFIDENCE.ambiguous,
          reason: "ambiguous_addressee",
          candidates: vocative.candidates,
        });
        continue;
      }
      if (rosterList.length >= 3) {
        const previous = previousOtherSpeaker(mention.segmentId, selfId);
        if (previous) {
          linkAddressee(
            mention,
            ensureSpeakerEntity(previous).entityId,
            RESOLUTION_CONFIDENCE.addresseePrevious,
            "addressee_previous_speaker",
          );
          continue;
        }
      }
      resolutions.set(mention.mentionId, unresolved("addressee_unresolved"));
    }
  }

  function linkAddressee(
    mention: Mention,
    entityId: string,
    confidence: number,
    reason: string,
  ) {
    const builder = entities.get(entityId);
    if (!builder) {
      resolutions.set(mention.mentionId, unresolved("addressee_unresolved"));
      return;
    }
    remember(builder, mention, "", rankOf.get(mention.mentionId) ?? 0);
    resolutions.set(mention.mentionId, {
      entityId,
      status: "resolved",
      method: "addressee_inferred",
      confidence,
      reason,
    });
  }

  function ensureExistingOrSpeaker(entityId: string): EntityBuilder | undefined {
    const existing = entities.get(entityId);
    if (existing) return existing;
    if (!entityId.startsWith(SPEAKER_ENTITY_PREFIX)) return undefined;
    const speaker = roster.get(entityId.slice(SPEAKER_ENTITY_PREFIX.length));
    if (!speaker) return undefined;
    return ensureSpeakerEntity(speaker);
  }

  function findVocative(
    mention: Mention,
    selfId: string,
  ):
    | { kind: "entity"; entityId: string }
    | { kind: "ambiguous"; candidates: EntityCandidate[] }
    | { kind: "none" } {
    const segment = segmentById.get(mention.segmentId);
    if (!segment) return { kind: "none" };
    const adjacent = ranked
      .filter((other) => {
        if (other.mentionId === mention.mentionId) return false;
        if (other.segmentId !== mention.segmentId) return false;
        if (other.kind !== "name") return false;
        if (other.endOffset > mention.startOffset) return false;
        return isAdjacentAddress(segment.text, other.endOffset, mention.startOffset);
      })
      .sort((a, b) => b.endOffset - a.endOffset || compareText(a.mentionId, b.mentionId));
    const nearest = adjacent[0];
    if (nearest) {
      const resolution = resolutions.get(nearest.mentionId);
      if (
        resolution?.status === "resolved" &&
        resolution.entityId &&
        resolution.entityId !== speakerEntityId(selfId)
      ) {
        return { kind: "entity", entityId: resolution.entityId };
      }
      if (resolution?.status === "ambiguous") {
        return { kind: "ambiguous", candidates: resolution.candidates ?? [] };
      }
    }
    const before = segment.text.slice(0, mention.startOffset).normalize("NFKC");
    const scanned = scanAddressedSpeaker(before, selfId, compiled);
    if (scanned.kind === "one") return { kind: "entity", entityId: speakerEntityId(scanned.speakerId) };
    if (scanned.kind === "many") {
      return {
        kind: "ambiguous",
        candidates: scanned.speakerIds.map((speakerId) => {
          const speaker = roster.get(speakerId);
          return {
            entityId: speakerEntityId(speakerId),
            name: speaker ? speakerName(speaker) : speakerId,
            label: PERSON_LABEL,
          };
        }),
      };
    }
    return { kind: "none" };
  }

  function scanAddressedSpeaker(
    before: string,
    selfId: string,
    config: CompiledAffixConfig,
  ): { kind: "none" } | { kind: "one"; speakerId: string } | { kind: "many"; speakerIds: string[] } {
    if (before.length === 0) return { kind: "none" };
    let bestEnd = -1;
    let bestSpeakerId: string | undefined;
    const tied = new Set<string>();
    for (const speaker of roster.values()) {
      if (speaker.speakerId === selfId) continue;
      const names = [speaker.displayName, ...speaker.aliases].filter(
        (name): name is string => name !== undefined && name.length > 0,
      );
      for (const name of names) {
        for (const form of addressForms(name, config)) {
          const index = before.lastIndexOf(form);
          if (index < 0) continue;
          const end = index + form.length;
          if (!ADDRESS_SEPARATOR.test(before.slice(end))) continue;
          if (end > bestEnd) {
            bestEnd = end;
            bestSpeakerId = speaker.speakerId;
            tied.clear();
            tied.add(speaker.speakerId);
          } else if (end === bestEnd && speaker.speakerId !== bestSpeakerId) {
            tied.add(speaker.speakerId);
          }
        }
      }
    }
    if (bestSpeakerId === undefined) return { kind: "none" };
    if (tied.size > 1) return { kind: "many", speakerIds: [...tied].sort(compareText) };
    return { kind: "one", speakerId: bestSpeakerId };
  }

  function previousOtherSpeaker(segmentId: string, selfId: string): MutableSpeaker | undefined {
    const index = segmentIndex.get(segmentId);
    if (index === undefined) return undefined;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const segment = input.segments[cursor];
      if (!segment || segment.isContext) continue;
      const speakerId = canonicalSpeakerId(segmentSpeaker.get(segment.segmentId) ?? segment.speakerId);
      if (speakerId === selfId) continue;
      const speaker = roster.get(speakerId);
      if (speaker) return speaker;
    }
    return undefined;
  }

  function addresseeCandidates(selfId: string): EntityCandidate[] {
    return [...roster.values()]
      .filter((speaker) => speaker.speakerId !== selfId)
      .sort((a, b) => compareText(a.speakerId, b.speakerId))
      .map((speaker) => ({
        entityId: speakerEntityId(speaker.speakerId),
        name: speakerName(speaker),
        label: PERSON_LABEL,
      }));
  }

  function applyReferringExpressions() {
    for (const mention of ranked) {
      if (resolutions.has(mention.mentionId)) continue;
      if (mention.kind !== "pronoun_3rd" && mention.kind !== "deixis") continue;
      const normalized = mention.normalizedForm?.trim() ?? "";
      const surfaceKey = normalizeName(mention.surface, compiled, { stripAffixes: false }).key;
      const form = normalized.length > 0 ? prepare(normalized) : undefined;
      const sameAsSurface =
        form === undefined || form.key.length === 0 || form.key === surfaceKey;
      const listed =
        isListedReferringExpression(mention.surface, compiled) && sameAsSurface
          ? true
          : normalized.length > 0 && isListedReferringExpression(normalized, compiled);
      if (form === undefined || sameAsSurface || listed) {
        resolutions.set(mention.mentionId, unresolved("referring_unresolved"));
        continue;
      }
      const matches = matchExisting(form.key, mentionLabel(mention));
      if (matches.length === 1) {
        const only = matches[0];
        if (!only) continue;
        const builder = ensureAnchorEntity({
          entityId: only.entityId,
          name: only.name,
          label: only.label,
          keys: new Set([form.key]),
          tokens: new Set(form.tokens),
          readingKeys: new Set<string>(),
          reading: null,
          speakerId: only.entityId.startsWith(SPEAKER_ENTITY_PREFIX)
            ? only.entityId.slice(SPEAKER_ENTITY_PREFIX.length)
            : undefined,
        });
        remember(builder, mention, form.display, rankOf.get(mention.mentionId) ?? 0);
        resolutions.set(mention.mentionId, {
          entityId: builder.entityId,
          status: "resolved",
          method: "exact",
          confidence: RESOLUTION_CONFIDENCE.exact,
          reason: "existing_entity",
        });
        continue;
      }
      resolutions.set(
        mention.mentionId,
        unresolved("referring_unresolved", matches.length > 1 ? matches : undefined),
      );
    }
  }

  function matchExisting(key: string, label: string | undefined): EntityCandidate[] {
    const found = new Map<string, EntityCandidate>();
    for (const anchor of anchors) {
      if (!anchor.keys.has(key) || !labelCompatible(label, anchor.label)) continue;
      found.set(anchor.entityId, { entityId: anchor.entityId, name: anchor.name, label: anchor.label });
    }
    for (const builder of entities.values()) {
      if (found.has(builder.entityId) || !labelCompatible(label, builder.label)) continue;
      const fromId = nameKeyFromEntityId(builder.entityId);
      const fromName = builder.name.length > 0 ? prepare(builder.name).key : "";
      if (fromId !== key && fromName !== key) continue;
      found.set(builder.entityId, {
        entityId: builder.entityId,
        name: builder.name.length > 0 ? builder.name : key,
        label: builder.label,
      });
    }
    return [...found.values()].sort((a, b) => compareText(a.entityId, b.entityId));
  }

  function speakerCandidate(speakerId: string): EntityCandidate[] | undefined {
    const speaker = roster.get(speakerId);
    if (!speaker) return undefined;
    return [
      {
        entityId: speakerEntityId(speaker.speakerId),
        name: speakerName(speaker),
        label: PERSON_LABEL,
      },
    ];
  }

  function fillUnresolved() {
    for (const mention of ranked) {
      if (resolutions.has(mention.mentionId)) continue;
      resolutions.set(mention.mentionId, unresolved("unresolved_mention"));
    }
  }
}

export function speakerEntityId(speakerId: string): string {
  return `${SPEAKER_ENTITY_PREFIX}${speakerId}`;
}

export function knownEntityId(label: string, nameKey: string): string {
  return `entity:known:${label}:${nameKey}`;
}

export function nameEntityId(label: string, nameKey: string): string {
  return `entity:name:${label}:${nameKey}`;
}

/** 「自分」は再帰用法があり得るので、抽出フラグの有無にかかわらず話者へ自動確定しない。 */
function isJibunMention(mention: Mention): boolean {
  if (isJibunToken(mention.surface)) return true;
  const normalized = mention.normalizedForm?.trim();
  return normalized !== undefined && normalized.length > 0 && isJibunToken(normalized);
}

const JIBUN_PARTICLES = [
  "から",
  "まで",
  "より",
  "ので",
  "のに",
  "ても",
  "でも",
  "では",
  "には",
  "とは",
  "へは",
  "をも",
  "かも",
  "しか",
  "だけ",
  "ばかり",
  "くらい",
  "ぐらい",
  "ほど",
  "など",
  "なんか",
  "なんて",
  "って",
  "とか",
  "やら",
  "なり",
  "だの",
  "こそ",
  "さえ",
  "すら",
  "かな",
  "かね",
  "が",
  "の",
  "を",
  "に",
  "へ",
  "と",
  "で",
  "は",
  "も",
  "や",
  "か",
  "ね",
  "よ",
  "わ",
  "ぞ",
  "ぜ",
  "さ",
].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

/**
 * 「自分」「自分自身」と、その後ろに助詞だけが続く形。
 * 「自分勝手」「自分史」のような複合名詞は含めない。
 */
function isJibunToken(raw: string): boolean {
  const token = normalizePronounToken(raw);
  if (token === "自分") return true;
  if (!token.startsWith("自分")) return false;
  let rest = token.slice("自分".length);
  if (rest.startsWith("自身")) rest = rest.slice("自身".length);
  if (rest.length === 0) return true;
  return consumeJibunTail(rest);
}

function consumeJibunTail(rest: string): boolean {
  let index = 0;
  while (index < rest.length) {
    if (rest.startsWith("の中", index)) {
      index += "の中".length;
      continue;
    }
    if (rest.startsWith("のなか", index)) {
      index += "のなか".length;
      continue;
    }
    const particle = JIBUN_PARTICLES.find((item) => rest.startsWith(item, index));
    if (!particle) return false;
    index += particle.length;
  }
  return true;
}

function unresolved(reason: string, candidates?: EntityCandidate[]): MentionResolution {
  return {
    entityId: null,
    status: "unresolved",
    confidence: RESOLUTION_CONFIDENCE.unresolved,
    reason,
    ...(candidates && candidates.length > 0 ? { candidates } : {}),
  };
}

function isNameTarget(mention: Mention, compiled: CompiledAffixConfig): boolean {
  if (mention.kind === "pronoun_3rd" || mention.kind === "deixis") return false;
  const pronoun = classifyPronoun(mention, compiled);
  if (pronoun === "first" || pronoun === "second") return false;
  if (mention.kind === "name") return true;
  return mention.normalizedForm !== undefined && mention.normalizedForm.trim() !== "";
}

function nameKeyFromEntityId(entityId: string): string | null {
  const prefix = "entity:name:";
  if (!entityId.startsWith(prefix)) return null;
  const rest = entityId.slice(prefix.length);
  const separator = rest.indexOf(":");
  if (separator < 0) return null;
  return rest.slice(separator + 1);
}

function mentionLabel(mention: Mention): string | undefined {
  const label = mention.label?.trim();
  return label ? label : undefined;
}

function matchAnchors(
  anchors: readonly Anchor[],
  key: string,
  label: string | undefined,
): { anchors: Anchor[]; partial: boolean } {
  const exact = anchors.filter((anchor) => anchor.keys.has(key) && labelCompatible(label, anchor.label));
  if (exact.length > 0) return { anchors: dedupeAnchors(exact), partial: false };
  const partial = anchors.filter((anchor) => {
    if (!labelCompatible(label, anchor.label)) return false;
    for (const anchorKey of anchor.keys) {
      if (isPartialNameMatch(key, anchorKey, [...anchor.tokens])) return true;
    }
    return false;
  });
  return { anchors: dedupeAnchors(partial), partial: true };
}

function labelCompatible(mentionLabelValue: string | undefined, anchorLabel: string): boolean {
  if (!mentionLabelValue) return true;
  return mentionLabelValue === anchorLabel;
}

function dedupeAnchors(anchors: readonly Anchor[]): Anchor[] {
  const seen = new Set<string>();
  const result: Anchor[] = [];
  for (const anchor of anchors) {
    if (seen.has(anchor.entityId)) continue;
    seen.add(anchor.entityId);
    result.push(anchor);
  }
  return result;
}

function toCandidates(anchors: readonly Anchor[]): EntityCandidate[] {
  return [...anchors]
    .sort((a, b) => compareText(a.entityId, b.entityId))
    .map((anchor) => ({
      entityId: anchor.entityId,
      name: anchor.name,
      label: anchor.label,
    }));
}

function buildAnchors(
  roster: ReadonlyMap<string, MutableSpeaker>,
  knownEntities: readonly KnownEntity[],
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
  personLabels: ReadonlySet<string>,
): Anchor[] {
  const anchors: Anchor[] = [];
  const speakers = [...roster.values()].sort((a, b) => compareText(a.speakerId, b.speakerId));
  for (const speaker of speakers) {
    const keys = new Set<string>();
    const tokens = new Set<string>();
    const readingKeys = new Set<string>();
    const names = [speaker.displayName, ...speaker.aliases].filter(
      (name): name is string => name !== undefined && name.trim().length > 0,
    );
    let display = speaker.displayName;
    for (const name of names) {
      addMatchForms(keys, tokens, name, compiled, stripAffixes);
      addReadingKey(readingKeys, name, compiled, stripAffixes);
      const form = normalizeName(name, compiled, { stripAffixes });
      if (!display && form.display.length > 0) display = form.display;
    }
    for (const reading of speaker.readings) {
      addMatchForms(keys, tokens, reading, compiled, stripAffixes);
      addReadingKey(readingKeys, reading, compiled, stripAffixes);
    }
    anchors.push({
      entityId: speakerEntityId(speaker.speakerId),
      name: display ?? speaker.speakerId,
      label: PERSON_LABEL,
      speakerId: speaker.speakerId,
      keys,
      tokens,
      readingKeys,
      reading: speaker.readings[0] ?? null,
    });
  }
  const keysBySpeaker = new Map(anchors.map((anchor) => [anchor.speakerId, anchor.keys]));
  const readingsBySpeaker = new Map(anchors.map((anchor) => [anchor.speakerId, anchor.readingKeys]));
  for (const known of knownEntities) {
    const form = normalizeName(known.name, compiled, { stripAffixes });
    if (form.key.length === 0) continue;
    const keys = new Set<string>();
    const tokens = new Set<string>();
    const readingKeys = new Set<string>();
    addMatchForms(keys, tokens, known.name, compiled, stripAffixes);
    addReadingKey(readingKeys, known.name, compiled, stripAffixes);
    if (known.reading) {
      addMatchForms(keys, tokens, known.reading, compiled, stripAffixes);
      addReadingKey(readingKeys, known.reading, compiled, stripAffixes);
    }
    if (isPersonLabel(known.label, personLabels)) {
      const matches = speakers.filter((speaker) => {
        const speakerKeys = keysBySpeaker.get(speaker.speakerId);
        const speakerReadings = readingsBySpeaker.get(speaker.speakerId);
        if (speakerKeys) {
          for (const key of keys) {
            if (speakerKeys.has(key)) return true;
          }
        }
        if (speakerReadings) {
          for (const key of readingKeys) {
            if (speakerReadings.has(key)) return true;
          }
        }
        return false;
      });
      if (matches.length === 1) continue;
    }
    anchors.push({
      entityId: knownEntityId(known.label, form.key),
      name: form.display.length > 0 ? form.display : known.name,
      label: known.label,
      keys,
      tokens,
      readingKeys,
      reading: known.reading ?? null,
    });
  }
  return anchors;
}

function addReadingKey(
  keys: Set<string>,
  raw: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): void {
  const key = toReadingKey(raw, compiled, { stripAffixes });
  if (key.length < 2 || !isHiraganaKey(key)) return;
  keys.add(key);
}

const NEAR_READING_DISTANCE = 1;
const NEAR_READING_MIN_LENGTH = 3;

function mentionReadingKey(
  mention: Mention,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): string | null {
  if (mention.reading) {
    const key = toReadingKey(mention.reading, compiled, { stripAffixes });
    if (key.length >= 2 && isHiraganaKey(key)) return key;
  }
  const trimmed = mention.normalizedForm?.trim();
  const source = trimmed !== undefined && trimmed.length > 0 ? trimmed : mention.surface;
  const key = toReadingKey(source, compiled, { stripAffixes });
  if (key.length >= 2 && isHiraganaKey(key)) return key;
  return null;
}

function matchReadingAnchors(
  anchors: readonly Anchor[],
  readingKey: string | null,
  label: string | undefined,
): { exact: Anchor[]; near: Anchor[] } {
  if (!readingKey) return { exact: [], near: [] };
  const exact = dedupeAnchors(
    anchors.filter((anchor) => anchor.readingKeys.has(readingKey) && labelCompatible(label, anchor.label)),
  );
  if (exact.length > 0) return { exact, near: [] };
  if (readingKey.length < NEAR_READING_MIN_LENGTH) return { exact: [], near: [] };
  const near = dedupeAnchors(
    anchors.filter((anchor) => {
      if (!labelCompatible(label, anchor.label)) return false;
      for (const key of anchor.readingKeys) {
        if (key.length < NEAR_READING_MIN_LENGTH || key === readingKey) continue;
        if (readingEditDistance(readingKey, key) <= NEAR_READING_DISTANCE) return true;
      }
      return false;
    }),
  );
  return { exact: [], near };
}

function addMatchForms(
  keys: Set<string>,
  tokens: Set<string>,
  raw: string,
  compiled: CompiledAffixConfig,
  stripAffixes: boolean,
): void {
  const form = normalizeName(raw, compiled, { stripAffixes });
  if (form.key.length === 0) return;
  keys.add(form.key);
  for (const token of form.tokens) tokens.add(token);
}

function sealName(builder: EntityBuilder) {
  if (builder.nameLocked) return;
  const chosen = chooseDisplay(builder.displayCandidates);
  if (chosen.length > 0) builder.name = chosen;
}

function chooseDisplay(candidates: readonly { name: string; rank: number }[]): string {
  const first = candidates[0];
  if (!first) return "";
  let best = first;
  for (const candidate of candidates) {
    if (candidate.name.length > best.name.length) {
      best = candidate;
      continue;
    }
    if (candidate.name.length < best.name.length) continue;
    if (candidate.rank < best.rank) {
      best = candidate;
      continue;
    }
    if (candidate.rank > best.rank) continue;
    if (candidate.name < best.name) best = candidate;
  }
  return best.name;
}

function finalizeEntity(builder: EntityBuilder, rankOf: ReadonlyMap<string, number>): ResolvedEntity {
  sealName(builder);
  const aliases = new Set<string>();
  for (const alias of builder.aliases) {
    if (alias !== builder.name && alias.length > 0) aliases.add(alias);
  }
  for (const candidate of builder.displayCandidates) {
    if (candidate.name.length > 0 && candidate.name !== builder.name) aliases.add(candidate.name);
  }
  const mentionIds = [...builder.mentionIds].sort(
    (a, b) => (rankOf.get(a) ?? 0) - (rankOf.get(b) ?? 0) || compareText(a, b),
  );
  return {
    entityId: builder.entityId,
    name: builder.name,
    label: builder.label,
    aliases: [...aliases].sort(compareText),
    speakerIds: orderSpeakerIds(builder.speakerIds),
    mentionIds,
    reading: builder.reading ?? consensusReading(builder.nameReadings),
  };
}

function readingForEntityName(
  builder: EntityBuilder,
  mention: Mention,
  compiled: CompiledAffixConfig,
): string | null {
  if (mention.kind !== "name") return null;
  const reading = sanitizeReading(mention.reading);
  if (!reading) return null;
  const mentionKeys = nameKeysOf([mention.surface, mention.normalizedForm ?? ""], compiled);
  if (mentionKeys.length === 0) return null;
  const labels = [builder.name, ...builder.aliases];
  if (!builder.nameLocked && labels.every((label) => label.trim().length === 0)) return reading;
  const entityKeys = new Set(nameKeysOf(labels, compiled));
  const entityTokens = new Set(
    labels.flatMap((label) => toNameTokens(normalizeName(label, compiled).display)),
  );
  const matches = mentionKeys.some((key) => entityKeys.has(key) || entityTokens.has(key));
  return matches ? reading : null;
}

function nameKeysOf(values: readonly string[], compiled: CompiledAffixConfig): string[] {
  return values
    .map((value) => normalizeName(value, compiled).key)
    .filter((key) => key.length >= 2);
}

function consensusReading(readings: readonly string[]): string | null {
  const folded = new Map<string, string>();
  for (const reading of readings) {
    const key = toReadingKey(reading);
    if (key.length >= 2 && isHiraganaKey(key)) folded.set(key, reading);
  }
  if (folded.size !== 1) return null;
  return [...folded.values()][0] ?? null;
}

function orderSpeakerIds(ids: readonly string[]): string[] {
  const first = ids[0];
  const unique = uniqueStrings(ids);
  if (first === undefined) return unique.sort(compareText);
  const rest = unique.filter((id) => id !== first).sort(compareText);
  return unique.includes(first) ? [first, ...rest] : rest;
}

function minRank(
  entity: { mentionIds: readonly string[] },
  rankOf: ReadonlyMap<string, number>,
): number {
  let best = Number.MAX_SAFE_INTEGER;
  for (const mentionId of entity.mentionIds) {
    const rank = rankOf.get(mentionId);
    if (rank !== undefined && rank < best) best = rank;
  }
  return best;
}

function dedupeMentions(mentions: readonly Mention[]): Mention[] {
  const seen = new Set<string>();
  const result: Mention[] = [];
  for (const mention of mentions) {
    if (seen.has(mention.mentionId)) continue;
    seen.add(mention.mentionId);
    result.push(mention);
  }
  return result;
}

export function applySpeakerOverrides(
  speakers: readonly TranscriptSpeaker[],
  segments: readonly TranscriptSegment[],
  overrides: ResolveMentionsOverrides | undefined,
): {
  roster: Map<string, MutableSpeaker>;
  segmentSpeaker: Map<string, string>;
  canonicalSpeakerId: (speakerId: string) => string;
} {
  const roster = new Map<string, MutableSpeaker>();
  for (const speaker of speakers) {
    if (roster.has(speaker.speakerId)) continue;
    roster.set(speaker.speakerId, {
      speakerId: speaker.speakerId,
      displayName: cleanName(speaker.displayName),
      aliases: uniqueStrings(speaker.aliases ?? []),
      readings: uniqueStrings(speaker.reading ? [speaker.reading] : []),
      sourceSpeakerIds: [speaker.speakerId],
      nameConfirmed: speaker.nameConfirmed,
      role: speaker.role,
    });
  }

  const renames = Object.entries(overrides?.speakerRenames ?? {}).sort((a, b) =>
    compareText(a[0], b[0]),
  );
  for (const [speakerId, rename] of renames) {
    const target = roster.get(speakerId);
    if (!target) continue;
    if (rename.displayName !== undefined) target.displayName = cleanName(rename.displayName);
    if (rename.aliases !== undefined) target.aliases = uniqueStrings(rename.aliases);
  }

  const originalSpeaker = new Map<string, string>();
  const segmentSpeaker = new Map<string, string>();
  for (const segment of segments) {
    if (originalSpeaker.has(segment.segmentId)) continue;
    originalSpeaker.set(segment.segmentId, segment.speakerId);
    segmentSpeaker.set(segment.segmentId, segment.speakerId);
  }

  const splitAway = new Set<string>();
  for (const split of overrides?.speakerSplits ?? []) {
    if (!roster.has(split.speakerId)) continue;
    const claimed = new Set<string>();
    let listedAsPart = false;
    for (const part of split.parts) {
      if (part.speakerId === split.speakerId) listedAsPart = true;
      const existing = roster.get(part.speakerId);
      if (!existing) {
        roster.set(part.speakerId, {
          speakerId: part.speakerId,
          displayName: cleanName(part.displayName),
          aliases: uniqueStrings(part.aliases ?? []),
          readings: [],
          sourceSpeakerIds: [part.speakerId],
        });
      } else {
        if (part.displayName !== undefined) existing.displayName = cleanName(part.displayName);
        if (part.aliases !== undefined) existing.aliases = uniqueStrings(part.aliases);
      }
      for (const segmentId of part.segmentIds) {
        if (claimed.has(segmentId)) continue;
        if (originalSpeaker.get(segmentId) !== split.speakerId) continue;
        segmentSpeaker.set(segmentId, part.speakerId);
        claimed.add(segmentId);
      }
    }
    if (!listedAsPart) splitAway.add(split.speakerId);
  }
  for (const speakerId of splitAway) {
    const used = [...segmentSpeaker.values()].some((id) => id === speakerId);
    if (!used) roster.delete(speakerId);
  }

  const mergedInto = new Map<string, string>();
  const canonicalSpeakerId = (speakerId: string): string => {
    let current = speakerId;
    const seen = new Set<string>();
    while (mergedInto.has(current) && !seen.has(current)) {
      seen.add(current);
      const next = mergedInto.get(current);
      if (next === undefined) break;
      current = next;
    }
    return current;
  };

  for (const merge of overrides?.speakerMerges ?? []) {
    const intoId = canonicalSpeakerId(merge.intoSpeakerId);
    const into = roster.get(intoId);
    if (!into) continue;
    for (const fromIdRaw of merge.fromSpeakerIds) {
      const fromId = canonicalSpeakerId(fromIdRaw);
      if (fromId === intoId) continue;
      const from = roster.get(fromId);
      if (!from) continue;
      into.aliases = uniqueStrings([
        ...into.aliases,
        ...(from.displayName ? [from.displayName] : []),
        ...from.aliases,
      ]);
      into.readings = uniqueStrings([...into.readings, ...from.readings]);
      into.sourceSpeakerIds = uniqueStrings([
        into.speakerId,
        ...into.sourceSpeakerIds,
        ...from.sourceSpeakerIds,
      ]);
      mergedInto.set(fromId, intoId);
      roster.delete(fromId);
    }
  }

  for (const [segmentId, speakerId] of [...segmentSpeaker.entries()]) {
    segmentSpeaker.set(segmentId, canonicalSpeakerId(speakerId));
  }

  return { roster, segmentSpeaker, canonicalSpeakerId };
}

export function speakersAfterOverrides(
  speakers: readonly TranscriptSpeaker[],
  segments: readonly TranscriptSegment[],
  overrides: ResolveMentionsOverrides | undefined,
): TranscriptSpeaker[] {
  const { roster } = applySpeakerOverrides(speakers, segments, overrides);
  return [...roster.values()]
    .sort((a, b) => compareText(a.speakerId, b.speakerId))
    .map((speaker) => ({
      speakerId: speaker.speakerId,
      ...(speaker.displayName !== undefined ? { displayName: speaker.displayName } : {}),
      aliases: [...speaker.aliases],
      ...(speaker.readings[0] ? { reading: speaker.readings[0] } : {}),
      ...(speaker.role !== undefined ? { role: speaker.role } : {}),
      ...(speaker.nameConfirmed !== undefined ? { nameConfirmed: speaker.nameConfirmed } : {}),
    }));
}

function rosterAsGuardSpeakers(roster: ReadonlyMap<string, MutableSpeaker>): SpeakerNameGuardSpeaker[] {
  return [...roster.values()].map((speaker) => ({
    speakerId: speaker.speakerId,
    displayName: speaker.displayName,
    aliases: speaker.aliases,
    reading: speaker.readings[0],
    nameConfirmed: speaker.nameConfirmed,
  }));
}

function applyGuardToRoster(
  roster: Map<string, MutableSpeaker>,
  conflicts: readonly SpeakerNameConflict[],
): void {
  const guarded = guardedSpeakerIds(conflicts);
  for (const speaker of roster.values()) {
    if (!guarded.has(speaker.speakerId)) continue;
    speaker.displayName = speaker.speakerId;
    speaker.aliases = [];
    speaker.readings = [];
  }
}

function addressForms(name: string, compiled: CompiledAffixConfig): string[] {
  const nfkc = name.normalize("NFKC").trim();
  const stripped = normalizeName(name, compiled).display;
  const forms = new Set<string>();
  if (nfkc.length >= 2) forms.add(nfkc);
  if (stripped.length >= 2) forms.add(stripped);
  const base = stripped.length > 0 ? stripped : nfkc;
  if (base.length > 0) {
    for (const suffix of compiled.suffixes) forms.add(`${base}${suffix}`);
  }
  return [...forms].filter((form) => form.length >= 2);
}

function isAdjacentAddress(text: string, nameEnd: number, pronounStart: number): boolean {
  if (nameEnd > pronounStart || nameEnd < 0) return false;
  return ADDRESS_SEPARATOR.test(text.slice(nameEnd, pronounStart));
}

function compareMentions(
  a: Mention,
  b: Mention,
  segmentIndex: ReadonlyMap<string, number>,
): number {
  const segmentOrder =
    (segmentIndex.get(a.segmentId) ?? Number.MAX_SAFE_INTEGER) -
    (segmentIndex.get(b.segmentId) ?? Number.MAX_SAFE_INTEGER);
  if (segmentOrder !== 0) return segmentOrder;
  if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
  return compareText(a.mentionId, b.mentionId);
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function cleanName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function mentionSource(mention: Mention, honorificStrip: HonorificStripMode): string {
  if (honorificStrip === "config") return mention.surface;
  const normalized = mention.normalizedForm?.trim();
  if (normalized) return normalized;
  return mention.surface;
}

function scoreNameMatch(
  partial: boolean,
  affixStripped: boolean,
): { method: MentionResolutionMethod; confidence: number; reason: string } {
  if (partial) {
    return {
      method: "affix_stripped",
      confidence: RESOLUTION_CONFIDENCE.partialName,
      reason: "unique_partial_name",
    };
  }
  if (affixStripped) {
    return {
      method: "affix_stripped",
      confidence: RESOLUTION_CONFIDENCE.affixStripped,
      reason: "affix_stripped_name",
    };
  }
  return {
    method: "exact",
    confidence: RESOLUTION_CONFIDENCE.exact,
    reason: "exact_name",
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}
