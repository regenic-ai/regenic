import {
  canonicalContextJson,
  bodyTextFromStored,
  CONTENT_PARTS_MEDIA_TYPE,
  hashCanonicalContext,
  hashContextArtifactInputs,
  isTextFilename,
  isTextMediaType,
  parseStoredContentParts,
  storedPartBytes,
  storedPartContentHash,
  threadProjectionGeneration,
  type BlobStore,
  type ContextSearchPart,
  type FencedBlobStore,
  type ContextArtifact,
  type ContextArtifactStore,
  type ContextAuthorityReader,
  type ContextAuthorityRead,
  type ContextLexicalDocument,
  type ContextLexicalIndex,
  type ContextProjector,
  type ContextProjectorRegistry,
  type ContextProjectionRunner,
  type EvidenceReference,
  type ContextSourceEvent,
  type StoredContentPart,
} from "@regenic/domain";
import { persistContextArtifact } from "./context-artifact-blob-writer";

export interface ContextProjectionRun {
  projector_id: string;
  projected_events: number;
  stored_artifacts: number;
  checkpoint_sequence: number;
}

type AuthorityEvent = ContextAuthorityRead["events"][number];

const PROJECTION_READ_PAGE = 400;
const LEXICAL_EVENT_LOOKUP = 200;

export class ContextProjectionCoordinator implements ContextProjectionRunner {
  private readonly projectionFresh = new Map<string, string>();

  constructor(
    private readonly authority: ContextAuthorityReader,
    private readonly artifacts: ContextArtifactStore,
    private readonly projectors: ContextProjectorRegistry,
    private readonly blobs?: FencedBlobStore,
    private readonly lexicalIndex?: ContextLexicalIndex,
  ) {}

  async project(orgId: string, generation: string): Promise<ContextProjectionRun[]> {
    requireProjectionNamespace(orgId, generation);
    const key = `${orgId}\0${generation}`;
    const before = await this.mutationStamp();
    if (before && this.projectionFresh.get(key) === before) {
      const unchanged = await this.unchangedProjection(orgId, generation);
      if (unchanged) return unchanged;
    }
    const paged = await this.loadProjectionRead(orgId);
    const after = await this.mutationStamp();
    const stable = !before || before === after;
    const read = stable
      ? paged
      : structuredClone(await this.authority.openContextRead(orgId));
    const runs = await this.projectRead(orgId, generation, read);
    if (stable && before) this.projectionFresh.set(key, before);
    return runs;
  }

  async projectThread(
    orgId: string,
    generation: string,
    threadId: string,
  ): Promise<ContextProjectionRun[]> {
    requireProjectionNamespace(orgId, generation);
    const scopedGeneration = threadProjectionGeneration(generation, threadId);
    const key = `${orgId}\0${scopedGeneration}`;
    const before = await this.threadRevisionEpoch(orgId, threadId);
    if (before && this.projectionFresh.get(key) === before) {
      const unchanged = await this.unchangedProjection(orgId, scopedGeneration);
      if (unchanged) return unchanged;
    }
    const paged = await this.loadProjectionRead(orgId, threadId);
    const after = await this.threadRevisionEpoch(orgId, threadId);
    const stable = !before || before === after;
    const read = stable
      ? paged
      : structuredClone(await this.authority.openContextReadForThread(orgId, threadId));
    const runs = await this.projectRead(orgId, scopedGeneration, read, orgId);
    if (stable && before) this.projectionFresh.set(key, before);
    return runs;
  }

  async syncLexicalIndex(
    orgId: string,
    generation: string,
    eventIds: string[] = [],
    threadId?: string,
  ): Promise<void> {
    requireProjectionNamespace(orgId, generation);
    requireProjectionEventIds(eventIds);
    if (threadId !== undefined && !threadId.trim()) {
      throw new Error("Context lexical projection thread id is required");
    }
    if (!this.lexicalIndex) {
      return;
    }
    const status = await this.lexicalIndex.getStatus(orgId);
    if (!status.available) {
      return;
    }
    const generationReady = status.generation === generation;
    if (eventIds.length > 0 && generationReady) {
      await this.upsertLexicalEvents(orgId, generation, eventIds);
      return;
    }
    if (eventIds.length > 0 && this.lexicalIndex.ensureGeneration) {
      await this.lexicalIndex.ensureGeneration({
        org_id: orgId,
        generation,
        watermark: "lexical:pending",
      });
      await this.upsertLexicalEvents(orgId, generation, eventIds);
      return;
    }
    if (eventIds.length > 0) {
      await this.rebuildLexicalIndex(orgId, generation);
      return;
    }
    const rebuildText = await this.lexicalIndex.needsTextRebuild?.(orgId) ?? false;
    if (generationReady && !rebuildText) {
      return;
    }
    await this.rebuildLexicalIndex(orgId, generation);
  }

  async lexicalMaintenanceIdle(orgId: string, generation: string): Promise<boolean> {
    requireProjectionNamespace(orgId, generation);
    if (!this.lexicalIndex) {
      return true;
    }
    const status = await this.lexicalIndex.getStatus(orgId);
    if (!status.available || status.generation === generation) {
      return status.available
        ? !(await this.lexicalIndex.needsTextRebuild?.(orgId) ?? false)
        : true;
    }
    return false;
  }

  private async upsertLexicalEvents(
    orgId: string,
    generation: string,
    eventIds: string[],
  ): Promise<void> {
    const read = await this.readLexicalEvents(orgId, eventIds);
    validateProjectionRead(read, orgId);
    const requested = new Set(eventIds);
    const sourceEvents = await toSourceEvents(
      read.events.filter((event) => requested.has(event.id)),
      this.blobs,
      { missingBlobs: "skip", indexFileText: true },
    );
    await synchronizeLexicalIndex(
      this.lexicalIndex,
      orgId,
      generation,
      read.read_epoch,
      sourceEvents,
      eventIds,
      false,
    );
  }

  private async rebuildLexicalIndex(orgId: string, generation: string): Promise<void> {
    const index = this.lexicalIndex;
    if (
      index?.ensureGeneration &&
      index.rebuildCursor &&
      index.noteRebuildCursor &&
      this.authority.openContextEventPage
    ) {
      await index.ensureGeneration({
        org_id: orgId,
        generation,
        watermark: "lexical:rebuild",
      });
      const after = await index.rebuildCursor(orgId);
      const page = await this.authority.openContextEventPage(orgId, {
        ...(after ? { after_event_id: after } : {}),
        limit: LEXICAL_REBUILD_PAGE,
      });
      if (page.events.some((event) => event.org_id !== orgId)) {
        throw new Error("Context projection authority read contains an Event from another organization");
      }
      const sourceEvents = await toSourceEvents(page.events, this.blobs, {
        missingBlobs: "skip",
        indexFileText: true,
      });
      const done = page.done || page.events.length === 0;
      const lastId = page.events.at(-1)?.id;
      if (!done && !lastId) {
        throw new Error("Context lexical rebuild page has no Event");
      }
      const watermark = done
        ? await lexicalReadEpoch(this.authority, orgId)
        : `lexical:${lastId}`;
      await index.upsertDocuments({
        org_id: orgId,
        generation,
        watermark,
        documents: sourceEvents.flatMap(toLexicalDocument),
      });
      await index.noteRebuildCursor(orgId, done ? null : lastId ?? null, done);
      return;
    }
    const read = structuredClone(await this.authority.openContextRead(orgId));
    validateProjectionRead(read, orgId);
    const sourceEvents = await toSourceEvents(read.events, this.blobs, {
      missingBlobs: "skip",
      indexFileText: true,
    });
    await synchronizeLexicalIndex(
      index,
      orgId,
      generation,
      read.read_epoch,
      sourceEvents,
      [],
      true,
    );
  }

  private async projectRead(
    orgId: string,
    generation: string,
    read: ContextAuthorityRead,
    validateOrgId = orgId,
  ): Promise<ContextProjectionRun[]> {
    validateProjectionRead(read, validateOrgId);
    const evidence = read.events.map(toEvidence);
    const sourceEvents = await toSourceEvents(read.events, this.blobs);
    const eventsByEvidence = new Map(
      read.events.map((event) => [canonicalContextJson(toEvidence(event)), event]),
    );
    const sequence = read.events.length;
    const runs: ContextProjectionRun[] = [];

    for (const projector of this.projectors.list()) {
      const previous = await this.artifacts.getCheckpoint(orgId, projector.id, generation);
      if (previous && previous.algorithm_version !== projector.algorithm_version) {
        throw new Error("Projection algorithm changed; rebuild in a new generation");
      }
      if (previous && previous.sequence > sequence) {
        throw new Error("Projection checkpoint exceeds the authority read");
      }
      if (previous?.sequence === sequence && previous.watermark === read.read_epoch) {
        runs.push({
          projector_id: projector.id,
          projected_events: 0,
          stored_artifacts: 0,
          checkpoint_sequence: sequence,
        });
        continue;
      }
      const proposals = await projector.project({
        org_id: orgId,
        generation,
        read_epoch: read.read_epoch,
        recorded_at: read.recorded_at,
        evidence: structuredClone(evidence),
        source_events: structuredClone(sourceEvents),
        lifecycle_heads: structuredClone(read.lifecycle_heads),
        ...(previous ? { previous_checkpoint: structuredClone(previous) } : {}),
      });
      let storedArtifacts = 0;
      for (const proposal of proposals) {
        const artifact = validateProposal(
          proposal,
          projector,
          orgId,
          generation,
          read.recorded_at,
          eventsByEvidence,
        );
        const existing = await this.artifacts.getArtifact(orgId, artifact.id);
        if (existing) {
          if (canonicalContextJson({ ...existing, status: artifact.status, recorded_at: artifact.recorded_at })
            !== canonicalContextJson(artifact)) {
            throw new Error("Cannot replace immutable context artifact");
          }
          continue;
        }
        await persistContextArtifact(artifact, this.artifacts, this.blobs);
        storedArtifacts += 1;
      }
      await this.artifacts.putCheckpoint({
        org_id: orgId,
        projector_id: projector.id,
        algorithm_version: projector.algorithm_version,
        generation,
        sequence,
        watermark: read.read_epoch,
        updated_at: read.recorded_at,
      });
      runs.push({
        projector_id: projector.id,
        projected_events: evidence.length,
        stored_artifacts: storedArtifacts,
        checkpoint_sequence: sequence,
      });
    }
    return runs;
  }

  private async mutationStamp(): Promise<string | undefined> {
    if (!this.authority.openContextMutationStamp) return undefined;
    const stamp = await this.authority.openContextMutationStamp();
    return typeof stamp === "string" && stamp.trim() ? stamp : undefined;
  }

  private async threadRevisionEpoch(orgId: string, threadId: string): Promise<string | undefined> {
    if (!this.authority.openThreadRevisionEpoch) return undefined;
    const epoch = await this.authority.openThreadRevisionEpoch(orgId, threadId);
    return typeof epoch === "string" && epoch.trim() ? epoch : undefined;
  }

  private async unchangedProjection(
    orgId: string,
    generation: string,
  ): Promise<ContextProjectionRun[] | undefined> {
    const runs: ContextProjectionRun[] = [];
    for (const projector of this.projectors.list()) {
      const previous = await this.artifacts.getCheckpoint(orgId, projector.id, generation);
      if (!previous || previous.algorithm_version !== projector.algorithm_version) return undefined;
      runs.push({
        projector_id: projector.id,
        projected_events: 0,
        stored_artifacts: 0,
        checkpoint_sequence: previous.sequence,
      });
    }
    return runs;
  }

  private async loadProjectionRead(orgId: string, threadId?: string): Promise<ContextAuthorityRead> {
    const eventsPage = this.authority.openContextEventPage;
    const headsPage = this.authority.openContextLifecycleHeadPage;
    if (!eventsPage || !headsPage) {
      const read = threadId
        ? await this.authority.openContextReadForThread(orgId, threadId)
        : await this.authority.openContextRead(orgId);
      return structuredClone(read);
    }
    const events: ContextAuthorityRead["events"] = [];
    let afterEventId: string | undefined;
    for (;;) {
      const page = await eventsPage.call(this.authority, orgId, {
        limit: PROJECTION_READ_PAGE,
        ...(threadId ? { thread_id: threadId } : {}),
        ...(afterEventId ? { after_event_id: afterEventId } : {}),
      });
      if (page.events.some((event) => event.org_id !== orgId)) {
        throw new Error("Context projection authority read contains an Event from another organization");
      }
      events.push(...page.events);
      if (page.done || page.events.length === 0) break;
      const last = page.events[page.events.length - 1];
      if (!last || last.id === afterEventId) break;
      afterEventId = last.id;
    }
    const lifecycleHeads: ContextAuthorityRead["lifecycle_heads"] = [];
    let afterSource: string | undefined;
    let afterExternalId: string | undefined;
    for (;;) {
      const page = await headsPage.call(this.authority, orgId, {
        limit: PROJECTION_READ_PAGE,
        ...(threadId ? { thread_id: threadId } : {}),
        ...(afterSource && afterExternalId
          ? { after_source: afterSource, after_external_id: afterExternalId }
          : {}),
      });
      lifecycleHeads.push(...page.heads);
      if (page.done || page.heads.length === 0) break;
      const last = page.heads[page.heads.length - 1];
      if (!last || (last.source === afterSource && last.external_id === afterExternalId)) break;
      afterSource = last.source;
      afterExternalId = last.external_id;
    }
    return {
      read_epoch: `authority:${hashCanonicalContext({
        org_id: orgId,
        events,
        lifecycle_heads: lifecycleHeads,
      })}`,
      recorded_at: new Date().toISOString(),
      events,
      lifecycle_heads: lifecycleHeads,
    };
  }

  private async readLexicalEvents(
    orgId: string,
    eventIds: string[],
  ): Promise<ContextAuthorityRead> {
    if (!this.authority.readEventsByIds) {
      return structuredClone(await this.authority.openContextRead(orgId, {
        anchors: eventIds.map((id) => ({ kind: "event", id })),
      }));
    }
    const events: ContextAuthorityRead["events"] = [];
    for (let offset = 0; offset < eventIds.length; offset += LEXICAL_EVENT_LOOKUP) {
      events.push(...await this.authority.readEventsByIds(
        orgId,
        eventIds.slice(offset, offset + LEXICAL_EVENT_LOOKUP),
      ));
    }
    return {
      read_epoch: `events:${hashCanonicalContext([...eventIds].sort())}`,
      recorded_at: new Date().toISOString(),
      events,
      lifecycle_heads: [],
    };
  }
}

function toEvidence(event: AuthorityEvent): EvidenceReference {
  return {
    event_id: event.id,
    source: event.source,
    external_id: event.external_id,
    operation: event.operation,
    occurred_at: event.occurred_at,
    ...(event.content_hash ? { content_hash: event.content_hash } : {}),
  };
}

function validateProposal(
  proposal: ContextArtifact,
  projector: ContextProjector,
  orgId: string,
  generation: string,
  recordedAt: string,
  eventsByEvidence: ReadonlyMap<string, AuthorityEvent>,
): ContextArtifact {
  if (
    proposal.org_id !== orgId ||
    proposal.generation !== generation ||
    proposal.algorithm_version !== projector.algorithm_version ||
    !projector.capabilities().artifact_kinds.includes(proposal.kind) ||
    proposal.status !== "proposed" && proposal.status !== "needs_clarify" ||
    proposal.input_refs.length === 0 ||
    proposal.recorded_at !== recordedAt ||
    proposal.input_hash !== hashContextArtifactInputs(proposal) ||
    proposal.attrs !== undefined && proposal.body_hash !== hashCanonicalContext(proposal.attrs)
  ) {
    throw new Error("Projector returned an invalid context artifact proposal");
  }
  const requiredScopes = new Set<string>();
  for (const reference of proposal.input_refs) {
    const event = eventsByEvidence.get(canonicalContextJson(reference));
    if (!event?.required_scope_ids?.length) {
      throw new Error("Projector proposal references evidence outside the authority read");
    }
    for (const scope of event.required_scope_ids) {
      requiredScopes.add(scope);
    }
  }
  const expectedScopes = [...requiredScopes].sort();
  if (canonicalContextJson([...proposal.required_scope_ids].sort()) !== canonicalContextJson(expectedScopes)) {
    throw new Error("Projector proposal cannot widen or narrow evidence scopes");
  }
  return structuredClone(proposal);
}

async function toSourceEvents(
  events: AuthorityEvent[],
  blobs?: BlobStore,
  options: { missingBlobs?: "error" | "skip"; indexFileText?: boolean } = {},
): Promise<ContextSourceEvent[]> {
  const hashes = [...new Set(events.flatMap((event) =>
    event.operation !== "tombstone" && event.content_hash ? [event.content_hash] : [],
  ))];
  const bodies = blobs ? await blobs.getMany(hashes) : new Map<string, Uint8Array>();
  if (
    blobs &&
    options.missingBlobs !== "skip" &&
    hashes.some((hash) => !bodies.has(hash))
  ) {
    throw new Error("Context projection authority Event references a missing Blob");
  }
  const attachmentBlobs = options.indexFileText && blobs
    ? await blobs.getMany(textAttachmentHashes(events, bodies))
    : new Map<string, Uint8Array>();
  return events.map((event) => {
    const bytes = event.content_hash ? bodies.get(event.content_hash) : undefined;
    const text = bytes && event.content_media_type
      ? bodyTextFromStored(bytes, event.content_media_type)
      : undefined;
    const searchParts = options.indexFileText && bytes && event.content_media_type
      ? fileSearchParts(bytes, event.content_media_type, attachmentBlobs)
      : [];
    return {
      event: {
        ...toEvidence(event),
        org_id: event.org_id,
        ingested_at: event.ingested_at,
        ...(event.parent_event_id ? { parent_event_id: event.parent_event_id } : {}),
      },
      ...(event.thread_id ? { thread_id: event.thread_id } : {}),
      ...(event.actor_id ? { actor_id: event.actor_id } : {}),
      required_scope_ids: [...(event.required_scope_ids ?? [])],
      ...(text === undefined ? {} : { text }),
      ...(searchParts.length ? { search_parts: searchParts } : {}),
    };
  });
}

function textAttachmentHashes(
  events: readonly AuthorityEvent[],
  bodies: ReadonlyMap<string, Uint8Array>,
): string[] {
  const hashes = new Set<string>();
  for (const event of events) {
    const bytes = event.content_hash ? bodies.get(event.content_hash) : undefined;
    if (!bytes || event.content_media_type !== CONTENT_PARTS_MEDIA_TYPE) continue;
    for (const part of parseStoredContentParts(bytes) ?? []) {
      if (part.role !== "attachment" || !isIndexableAttachmentText(part)) continue;
      const hash = storedPartContentHash(part);
      if (hash) hashes.add(hash);
    }
  }
  return [...hashes];
}

function fileSearchParts(
  bytes: Uint8Array,
  mediaType: string,
  attachmentBlobs: ReadonlyMap<string, Uint8Array>,
): ContextSearchPart[] {
  if (mediaType !== CONTENT_PARTS_MEDIA_TYPE) return [];
  const parts: ContextSearchPart[] = [];
  for (const [partIndex, part] of (parseStoredContentParts(bytes) ?? []).entries()) {
    if (part.role !== "attachment") continue;
    const text = attachmentIndexText(part, attachmentBlobs);
    if (!part.source_filename && text === undefined) continue;
    parts.push({
      part_index: partIndex,
      media_type: part.media_type ?? "application/octet-stream",
      ...(part.source_filename ? { filename: part.source_filename } : {}),
      ...(text === undefined ? {} : { text }),
    });
  }
  return parts;
}

function isIndexableAttachmentText(part: StoredContentPart): boolean {
  return isTextMediaType(part.media_type ?? "") || isTextFilename(part.source_filename);
}

function attachmentIndexText(
  part: StoredContentPart,
  blobs: ReadonlyMap<string, Uint8Array>,
): string | undefined {
  if (typeof part.text === "string" && part.text.trim()) return part.text;
  if (!isIndexableAttachmentText(part)) return undefined;
  const hash = storedPartContentHash(part);
  const bytes = (hash ? blobs.get(hash) : undefined) ?? storedPartBytes(part);
  if (!bytes?.length) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function requireProjectionNamespace(orgId: string, generation: string): void {
  if (!orgId.trim() || !generation.trim()) {
    throw new Error("Context projection organization and generation are required");
  }
}

function requireProjectionEventIds(eventIds: string[]): void {
  if (
    !Array.isArray(eventIds) ||
    eventIds.some((eventId) => typeof eventId !== "string" || !eventId.trim()) ||
    new Set(eventIds).size !== eventIds.length
  ) {
    throw new Error("Context projection Event IDs are invalid");
  }
}

function validateProjectionRead(read: ContextAuthorityRead, orgId: string): void {
  if (
    typeof read.read_epoch !== "string" ||
    !read.read_epoch.trim() ||
    typeof read.recorded_at !== "string" ||
    Number.isNaN(Date.parse(read.recorded_at))
  ) {
    throw new Error("Context projection authority returned an invalid read boundary");
  }
  if (read.events.some((event) => event.org_id !== orgId)) {
    throw new Error("Context projection authority read contains an Event from another organization");
  }
}

const LEXICAL_DOCUMENT_CHARACTERS = 200_000;
const LEXICAL_REBUILD_PAGE = 200;

async function lexicalReadEpoch(
  authority: ContextAuthorityReader,
  orgId: string,
): Promise<string> {
  if (authority.openContextMutationStamp) {
    const stamp = await authority.openContextMutationStamp();
    if (typeof stamp === "string" && stamp.trim()) return `stamp:${stamp}`;
  }
  if (authority.openContextReadEpoch) {
    return authority.openContextReadEpoch(orgId);
  }
  return (await authority.openContextRead(orgId)).read_epoch;
}

async function synchronizeLexicalIndex(
  index: ContextLexicalIndex | undefined,
  orgId: string,
  generation: string,
  watermark: string,
  events: ContextSourceEvent[],
  eventIds: string[],
  forceReplace = false,
): Promise<void> {
  if (!index) {
    return;
  }
  const status = await index.getStatus(orgId);
  if (!status.available) {
    return;
  }
  const documents = events.flatMap(toLexicalDocument);
  if (forceReplace || !status.generation || status.generation !== generation) {
    await index.replaceOrganization({ org_id: orgId, generation, watermark, documents });
    return;
  }
  if (eventIds.length === 0) {
    return;
  }
  const requested = new Set(eventIds);
  const known = new Set(events.map((source) => source.event.event_id));
  if (eventIds.some((eventId) => !known.has(eventId))) {
    throw new Error("Context projection job references an Event outside the authority read");
  }
  await index.upsertDocuments({
    org_id: orgId,
    generation,
    watermark,
    documents: documents.filter((document) => requested.has(document.event_id)),
  });
}

function toLexicalDocument(source: ContextSourceEvent): ContextLexicalDocument[] {
  const text = lexicalDocumentText(source);
  if (
    source.event.operation === "tombstone" ||
    !source.event.content_hash ||
    !text ||
    !source.thread_id ||
    !source.actor_id ||
    source.required_scope_ids.length === 0
  ) {
    return [];
  }
  return [{
    event_id: source.event.event_id,
    content_hash: source.event.content_hash,
    text,
  }];
}

function lexicalDocumentText(source: ContextSourceEvent): string {
  const body = source.text ?? "";
  const filenames = (source.search_parts ?? [])
    .flatMap((part) => part.filename ? [part.filename] : [])
    .join("\n");
  const attachments = (source.search_parts ?? [])
    .flatMap((part) => part.text ? [part.text] : [])
    .join("\n");
  const full = [body, filenames, attachments].filter((value) => value.trim()).join("\n");
  if (full.length <= LEXICAL_DOCUMENT_CHARACTERS) return full;
  const names = [body, filenames].filter((value) => value.trim()).join("\n");
  if (names.length <= LEXICAL_DOCUMENT_CHARACTERS) return names;
  return body.slice(0, LEXICAL_DOCUMENT_CHARACTERS);
}
