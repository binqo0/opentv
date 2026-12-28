import type JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { isSafeRelativeAssetPath } from '../../shared/asset-urls.ts';
import { connectedImageAssets } from '../../shared/canvas-inputs.ts';
import type { AssetRef, CanvasDocument, CanvasNode } from '../../shared/types.ts';
import { archiveFileTarget, isArchiveMetadata } from './archive-reader.ts';
import type { ProjectStore } from './store.ts';

function safeAssetPath(value: string) {
  return value.startsWith('assets/') && isSafeRelativeAssetPath(value);
}

async function hasLiteralFile(store: ProjectStore, projectId: string, value: string) {
  try {
    const exact = await store.resolveAssetAbsolutePath(projectId, value);
    if (!(await stat(exact)).isFile()) return false;
    // Windows may stat the shorter sibling even though the ZIP walk never sees this spelling.
    return !value.endsWith(' ') || (await readdir(path.dirname(exact))).includes(path.basename(value));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function resolvePaddedAsset(store: ProjectStore, projectId: string, value: string) {
  if (safeAssetPath(value) && await hasLiteralFile(store, projectId, value)) return value;
  const trimmed = value.trim();
  if (safeAssetPath(trimmed) && archiveFileTarget(trimmed)) return trimmed;
}

export type ArchiveAssetVisitor = <K extends string>(record: Partial<Record<K, unknown>>, key: K) => void;

export function collectSafePaths(paths: Set<string>): ArchiveAssetVisitor {
  return (record, key) => {
    const value = record[key];
    if (typeof value === 'string' && isSafeRelativeAssetPath(value)) paths.add(value);
  };
}

export function collectCanvasReferencedPaths(canvas: CanvasDocument, add: ArchiveAssetVisitor): void {
  for (const node of canvas.nodes) {
    const data = node.data;
    if (data.imageMask) add(data.imageMask, 'relativePath');
    for (const ref of [...(data.inputAssets ?? []), ...(data.outputAssets ?? [])]) {
      if (!ref.sourceProjectId) add(ref, 'relativePath');
    }
    if (data.stage3d) {
      add(data.stage3d, 'glbRelativePath');
      add(data.stage3d, 'backdropImagePath');
      for (const prop of data.stage3d.props ?? []) add(prop, 'glbRelativePath');
      for (const cam of data.stage3d.cameras ?? []) add(cam, 'lastCapturePath');
      for (const snap of data.stage3d.snapshots ?? []) add(snap, 'assetPath');
    }
    if (data.editorTimeline) {
      add(data.editorTimeline, 'lastRenderedAssetPath');
      for (const clip of data.editorTimeline.clips ?? []) {
        if (!clip.sourceProjectId) add(clip, 'assetPath');
      }
    }
  }
}

/** The input a run compares edit sources with: connected pictures in canvas order, then the node's own. */
function firstImageInput(canvas: CanvasDocument, node: CanvasNode): AssetRef | undefined {
  const edges = Array.isArray(canvas.edges) ? canvas.edges : [];
  const sources = new Set(edges.filter(edge => edge?.target === node.id).map(edge => edge.source));
  const connected = canvas.nodes.filter(({ id }) => sources.has(id)).flatMap(source => connectedImageAssets(source, 'image') ?? []);
  return [...connected, ...(node.data.inputAssets ?? [])].find(ref => ref.kind === 'image');
}

/**
 * Finds the mask and expansion sources that match their first input in the stored canvas. Call it before paths
 * are resolved, and the returned function afterwards, to point them at the path that input has in the archive.
 */
export function linkEditSources(stored: CanvasDocument, packaged: CanvasDocument, inlined: ReadonlyMap<string, { targetRelPath: string }>) {
  const updates = stored.nodes.flatMap((node, i) => {
    const { imageMask: mask, imageExpand: expand } = node.data;
    if (!mask && !expand) return [];
    const first = firstImageInput(stored, node);
    const { data } = packaged.nodes[i];
    const target = firstImageInput(packaged, packaged.nodes[i]);
    const expandMatches = expand?.source === first?.relativePath;
    const maskMatches = mask?.source === first?.relativePath && mask?.sourceProjectId === first?.sourceProjectId;
    return () => {
      if (expand && expandMatches && target) data.imageExpand = { ...expand, source: target.relativePath };
      if (!mask) return;
      const shared = inlined.get(`${mask.sourceProjectId}:${mask.source}`)?.targetRelPath;
      // Archives drop the owner. Without it, an unpackaged source could match a local file with the same path.
      const unmatched = mask.sourceProjectId && mask.sourceProjectId !== stored.projectId ? '' : mask.source;
      const source = maskMatches && target && !target.sourceProjectId ? target.relativePath : shared ?? unmatched;
      data.imageMask = { ...mask, source, sourceProjectId: undefined, route: '' };
    };
  });
  return () => { for (const update of updates) update(); };
}

export function lightweightAssets(store: ProjectStore, projectId: string) {
  const targets = new Map<string, string>();
  const deferred = new Map<string, Array<(path: string) => void>>();
  const add: ArchiveAssetVisitor = (record, key) => {
    const value = record[key];
    if (typeof value !== 'string') return;
    if (value === value.trim()) {
      if (!safeAssetPath(value)) return;
      targets.set(value, value);
      if (!value.endsWith('.') && !isArchiveMetadata(value)) return;
    }
    const fields = deferred.get(value) ?? [];
    fields.push(path => { record[key] = path; });
    deferred.set(value, fields);
  };

  async function resolve(inlined: Iterable<{ targetRelPath: string }>) {
    // Shared paths are already ZIP destinations, never local files to look up.
    const shared = new Map(Array.from(inlined, file => [file.targetRelPath, file]));
    const sources = new Map<string, string>();
    for (const value of deferred.keys()) {
      const source = shared.has(value) || targets.has(value)
        ? value : await resolvePaddedAsset(store, projectId, value);
      if (!source) continue;
      targets.set(source, source);
      sources.set(value, source);
    }

    // Decide after resolving every spelling, so a lone legacy trailing dot survives.
    for (const source of new Set(sources.values())) {
      const name = archiveFileTarget(source);
      if (!name) continue;
      const alias = name !== source && targets.has(name);
      if (!alias && !isArchiveMetadata(source)) continue;
      const dir = path.posix.dirname(source).split('/').filter(part => !isArchiveMetadata(part)).join('/');
      const dest = `${dir}/${randomUUID()}${path.posix.extname(name)}`;
      targets.set(source, dest);
      const file = shared.get(source);
      if (file) file.targetRelPath = dest;
    }
    for (const [value, source] of sources) {
      const dest = targets.get(source)!;
      if (dest !== value) for (const update of deferred.get(value)!) update(dest);
    }
    return targets;
  }
  return { add, resolve };
}

export const compression = { compression: 'DEFLATE', compressionOptions: { level: 6 } } as const;

export function compressedStream(zip: JSZip, progress: (percent: number) => void) {
  let last = 0;
  return zip.generateNodeStream({ ...compression, streamFiles: true }, ({ percent }) => {
    const step = Math.min(95, Math.floor(percent / 5) * 5);
    if (step > last) {
      last = step;
      progress(step);
    }
  });
}
