import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import { makeValidPng } from './fixtures/media.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { resolveEditInputs } from '../server/workflows/image-inputs.ts';
import type { AssetRef, CanvasNodeData } from '../shared/types.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'References' });
  return { store, project, canvas };
}

const entity = (refAssetPath: string) => ({
  id: 'hero', kind: 'character' as const, name: 'Hero', description: '', visualPrompt: '', refAssetPath,
});

for (const [name, prefix, suffix, literal, sibling] of [
  ['surrounding padding', '  ', '  ', false, false],
  ['trailing ASCII padding', '', ' ', false, false],
  ['trailing Unicode padding', '', '\u3000', false, false],
  ['literal non-breaking space', '', '\u00a0', true, false],
  ['literal ideographic space with a shorter sibling', '', '\u3000', true, true],
] as const) {
  test(`lightweight references round-trip with ${name}`, async t => {
    const { store, project, canvas } = await fixture(t);
    const expected = new Map<string, Buffer>();
    async function image(label: string) {
      const base = `assets/${label}.png`;
      const relativePath = literal ? base + suffix : base;
      const png = makeValidPng(expected.size * 60, 128, 0);
      expected.set(relativePath, png);
      await writeFile(path.join(project.rootDir, relativePath), png);
      if (sibling) await writeFile(path.join(project.rootDir, base), makeValidPng(0, 0, 255));
      const item = {
        id: label, name: label, kind: 'image' as const, relativePath, createdAt: project.createdAt,
        projectId: project.id, projectName: project.name, source: 'local' as const,
      };
      await store.updateAssetIndex(project, index => {
        index[relativePath] = item;
        if (sibling) index[base] = { ...item, id: label + '-other', relativePath: base };
      });
      return { ...item, relativePath: prefix + base + suffix };
    }
    await store.updateProject(project.id, {
      coverAssetPath: (await image('cover')).relativePath,
      entities: [entity((await image('entity')).relativePath)],
    });
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: [await image('canvas')] },
    }] });
    const story = 'interactive/story.json';
    await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
    await writeFile(path.join(project.rootDir, story), JSON.stringify({
      startNodeId: 'start', nodes: [{ id: 'start', media: { assetPath: (await image('interactive')).relativePath } }],
    }));

    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const zip = await JSZip.loadAsync(buffer);
    const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
    const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
    assert.deepEqual(Object.keys(index).filter(key => key.startsWith('assets/')).sort(), [...expected.keys()].sort());
    assert.equal(zip.file(/\/assets\//).length, expected.size);
    const imported = await importProjectZip(store, buffer);
    const importedStory = JSON.parse(await readFile(path.join(imported.project.rootDir, story), 'utf8'));
    const paths = [
      imported.project.coverAssetPath, imported.project.entities?.[0].refAssetPath,
      imported.canvas.nodes[0].data.outputAssets?.[0].relativePath, importedStory.nodes[0].media.assetPath,
    ];
    assert.deepEqual(paths, [...expected.keys()]);
    for (const rel of paths) {
      assert.equal(index[rel].relativePath, rel);
      assert.deepEqual(await zip.file(root + rel)?.async('nodebuffer'), expected.get(rel));
      const file = await store.resolveAssetAbsolutePath(imported.project.id, rel);
      assert.deepEqual(await readFile(file), expected.get(rel));
    }
  });
}

test('a successful trailing-space lookup still requires the literal directory entry', async t => {
  const { store, project } = await fixture(t);
  const rel = 'assets/cover.png';
  await writeFile(path.join(project.rootDir, rel), 'cover');
  await store.updateProject(project.id, { coverAssetPath: rel + ' ' });
  // Simulate a Windows lookup accepting the padded spelling for the shorter file.
  const resolve = store.resolveAssetAbsolutePath.bind(store);
  t.mock.method(store, 'resolveAssetAbsolutePath', (id: string, value: string) => resolve(id, value.trimEnd()));
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(await zip.file(/\/cover\.png$/)[0].async('string'), 'cover');
});

for (const suffix of ['\u3000', ' ']) {
  test('lightweight shared media preserves ' + (suffix === ' ' ? 'a padded source' : 'a literal ideographic space'), async t => {
    const { store, project, canvas } = await fixture(t);
    const { project: source } = await store.createProject({ name: 'Source' });
    const base = 'assets/hero.png';
    const relativePath = base + suffix;
    const expected = suffix === ' ' ? base : relativePath;
    const png = makeValidPng(255, 0, 0);
    if (expected !== base) await writeFile(path.join(source.rootDir, base), makeValidPng(0, 0, 255));
    await writeFile(path.join(source.rootDir, expected), png);
    const ref = {
      id: 'hero', name: 'Hero', kind: 'image' as const, createdAt: source.createdAt,
      relativePath, sourceProjectId: source.id,
    };
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'edit', type: 'editor', position: { x: 0, y: 0 },
      data: {
        label: 'Edit', nodeType: 'editor', status: 'completed', outputAssets: [ref],
        inputAssets: [{ ...ref, relativePath: suffix === ' ' ? ' ' + relativePath : relativePath }],
        editorTimeline: {
          aspectRatio: '16:9', fps: 24, resolution: '720p', subtitles: [],
          clips: [{
            id: 'shot', label: 'Shot', track: 'video', kind: 'image', assetPath: relativePath,
            sourceProjectId: source.id, startSec: 0, durationSec: 2,
          }],
        },
      },
    }] });

    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    await rm(source.rootDir, { recursive: true });
    const zip = await JSZip.loadAsync(buffer);
    const files = zip.file(/\/assets\/shared\//);
    assert.equal(files.length, 1);
    const rel = files[0].name.slice(files[0].name.indexOf('assets/shared/'));
    assert.equal(path.basename(rel), path.basename(expected));
    assert.deepEqual(await files[0].async('nodebuffer'), png);
    const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
    assert.deepEqual(Object.keys(index).filter(key => key.startsWith('assets/')), [rel]);
    assert.equal(index[rel].relativePath, rel);
    const imported = await importProjectZip(store, buffer);
    const data = imported.canvas.nodes[0].data;
    for (const asset of [data.inputAssets![0], data.outputAssets![0], data.editorTimeline!.clips[0]]) {
      assert.equal(asset.sourceProjectId, undefined);
      assert.equal('assetPath' in asset ? asset.assetPath : asset.relativePath, rel);
    }
    assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(imported.project.id, rel)), png);
  });
}

for (const shared of [false, true]) {
  for (const names of [['hero.', 'hero'], ['desktop.ini', '__MACOSX/p.png', 'ok.png']]) {
    test(`lightweight ${shared ? 'shared' : 'local'} media survives two exports: ${names.join(', ')}`, async t => {
      const { store, project, canvas } = await fixture(t);
      const source = shared ? (await store.createProject({ name: 'Source' })).project : project;
      const images = names.map((_, i) => makeValidPng(80 * i, 64, 0));
      const refs = [];
      for (const [i, name] of names.entries()) {
        const relativePath = 'assets/' + name;
        const file = path.join(source.rootDir, relativePath);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, images[i]);
        const item = {
          id: String(i), name, kind: 'image' as const, relativePath, createdAt: source.createdAt,
          projectId: source.id, projectName: source.name, source: 'local' as const,
        };
        await store.updateAssetIndex(source, index => { index[relativePath] = item; });
        refs.push({ ...item, sourceProjectId: shared ? source.id : undefined,
          relativePath: i === names.length - 1 ? relativePath : ' ' + relativePath + ' ' });
      }
      await store.updateCanvas(project.id, canvas.id, { nodes: [{
        id: 'image', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: refs },
      }] });

      let current = project;
      for (let round = 0; round < 2; round++) {
        const { buffer } = await exportProjectZip(store, current.id, { mode: 'lightweight' });
        if (shared && !round) await rm(source.rootDir, { recursive: true });
        await rm(current.rootDir, { recursive: true });
        const zip = await JSZip.loadAsync(buffer);
        const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
        const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
        const imported = await importProjectZip(store, buffer);
        const saved = imported.canvas.nodes[0].data.outputAssets!;
        assert.equal(saved.length, names.length);
        assert.equal(zip.file(/\/assets\//).length, names.length);
        for (const [i, ref] of saved.entries()) {
          const rel = ref.relativePath;
          assert.equal(ref.sourceProjectId, undefined);
          assert.equal(index[rel].relativePath, rel);
          assert.deepEqual(await zip.file(root + rel)?.async('nodebuffer'), images[i]);
          assert.deepEqual(await readFile(path.join(imported.project.rootDir, rel)), images[i]);
        }
        current = imported.project;
      }
    });
  }
}

for (const filename of ['12:34.png', 'old..', 'legacy.']) {
  test('lightweight fallback follows archive filename rules for ' + filename, { skip: process.platform === 'win32' }, async t => {
    const { store, project, canvas } = await fixture(t);
    const relativePath = 'assets/' + filename;
    const padded = ' ' + relativePath + ' ';
    const valid = 'assets/ok.png';
    const png = makeValidPng(0, 255, 0);
    const { project: source } = await store.createProject({ name: 'Source' });
    await writeFile(path.join(source.rootDir, relativePath), png);
    await writeFile(path.join(project.rootDir, valid), png);
    await writeFile(path.join(project.rootDir, relativePath), png);
    const item = {
      id: 'image', name: filename, kind: 'image' as const, relativePath, createdAt: project.createdAt,
      projectId: project.id, source: 'local' as const,
    };
    await store.updateAssetIndex(project, index => { index[relativePath] = item; });
    await store.updateProject(project.id, { coverAssetPath: padded, entities: [entity(padded)] });
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'completed',
        inputAssets: [{ ...item, relativePath: padded }],
        outputAssets: [{ ...item, relativePath: valid }, { ...item, relativePath: padded, sourceProjectId: source.id }] },
    }] });
    await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
    await writeFile(path.join(project.rootDir, 'interactive/story.json'), JSON.stringify({
      startNodeId: 'start', nodes: [{ id: 'start', media: { previousMedia: { posterPath: padded } } }],
    }));
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    await rm(source.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, valid)), png);
    const zip = await JSZip.loadAsync(buffer);
    const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
    const supported = filename === 'legacy.';
    assert.equal(zip.file(/\/assets\/shared\//).length, supported ? 1 : 0);
    assert.equal(zip.file(/\/assets\//).some(file => file.name.endsWith('/' + relativePath)), supported);
    assert.equal(relativePath in index, supported);
    if (supported) {
      assert.equal(imported.project.coverAssetPath, relativePath);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, relativePath)), png);
      const shared = imported.canvas.nodes[0].data.outputAssets![1].relativePath;
      assert.equal(index[shared].relativePath, shared);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, shared)), png);
    }
  });
}

test('padding cannot bring unsafe paths into the lightweight index', async t => {
  const { store, project } = await fixture(t);
  const unsafe = ['assets/../project.json', 'assets/./file.png', '/assets/file.png', 'assets/dir\\file.png'];
  await store.updateProject(project.id, {
    entities: unsafe.map((rel, i) => ({ ...entity('  ' + rel + '  '), id: String(i) })),
  });
  await store.updateAssetIndex(project, index => {
    for (const relativePath of unsafe) {
      index[relativePath] = {
        id: relativePath, relativePath, name: 'Image', kind: 'image', createdAt: project.createdAt,
        projectId: project.id, source: 'local',
      };
    }
  });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
  for (const rel of unsafe) assert.equal(rel in index, false);
});

for (const length of [254, 255, 256]) {
  test(`lightweight export tolerates padding on a ${length}-byte filename`, async t => {
    const { store, project } = await fixture(t);
    const rel = 'assets/' + 'a'.repeat(length - 4) + '.png';
    if (length <= 255) await writeFile(path.join(project.rootDir, rel), 'image');
    await store.updateProject(project.id, { entities: [entity(rel + ' ')] });
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const zip = await JSZip.loadAsync(buffer);
    if (length > 255) {
      assert.equal(zip.file(/\.png$/).length, 0);
      return;
    }
    assert.equal(await zip.file(/\.png$/)[0].async('string'), 'image');
    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.project.entities?.[0].refAssetPath, rel);
    assert.equal(await readFile(path.join(imported.project.rootDir, rel), 'utf8'), 'image');
  });
}

test('a stale entity path below a regular file does not abort lightweight export', async t => {
  const { store, project } = await fixture(t);
  await writeFile(path.join(project.rootDir, 'assets/cover.png'), 'cover');
  await store.updateProject(project.id, {
    coverAssetPath: 'assets/cover.png', entities: [entity('assets/cover.png/gone.png ')],
  });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(await zip.file(/\/cover\.png$/)[0].async('string'), 'cover');
});

const mask = { relativePath: 'assets/mask.png', imageCount: 1, route: 'relay' };
const picture = { x: 0, y: 0, width: 1, height: 1 };

/** The run check itself. Archives drop the mask route, so put one back to reach the source comparison. */
async function editInputs(store: ProjectStore, projectId: string, data: CanvasNodeData, ref: AssetRef) {
  const file = await store.resolveAssetAbsolutePath(ref.sourceProjectId ?? projectId, ref.relativePath);
  const node = { id: 'edit', type: 'image' as const, position: { x: 0, y: 0 },
    data: { ...data, imageMask: data.imageMask && { ...data.imageMask, route: mask.route } } };
  return resolveEditInputs(store, projectId, node, { path: file, ref }, new Set([file]));
}

async function editFixture(t: TestContext, shared: boolean, relativePath: string, file = relativePath) {
  const { store, project, canvas } = await fixture(t);
  const source = shared ? (await store.createProject({ name: 'Source' })).project : project;
  const png = makeValidPng(0, 128, 255);
  await writeFile(path.join(source.rootDir, file), png);
  await writeFile(path.join(project.rootDir, mask.relativePath), makeValidPng(0, 0, 0));
  const ref: AssetRef = { id: 'hero', name: 'Hero', kind: 'image', relativePath, createdAt: source.createdAt,
    ...(shared && { sourceProjectId: source.id }) };
  const save = (settings: Partial<CanvasNodeData>, connected = false) => store.updateCanvas(project.id, canvas.id, {
    nodes: [
      { id: 'edit', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Edit', nodeType: 'image', status: 'idle',
        providerId: 'relay', model: 'edit', mode: 'image-to-image', ...(!connected && { inputAssets: [ref] }), ...settings } },
      ...(connected ? [{ id: 'hero', type: 'image' as const, position: { x: 0, y: 0 },
        data: { label: 'Hero', nodeType: 'image' as const, status: 'completed' as const, outputAssets: [ref] } }] : []),
    ],
    edges: connected ? [{ id: 'link', source: 'hero', target: 'edit' }] : [],
  });
  return { store, project, source, ref, png, save };
}

for (const setting of ['mask', 'expansion'] as const) {
  for (const [name, shared, relativePath, file, connected] of [
    ['a leading space', false, ' assets/hero.png', 'assets/hero.png', false],
    ['a trailing space', false, 'assets/hero.png ', 'assets/hero.png', false],
    ['a shared image', true, 'assets/hero.png', 'assets/hero.png', false],
    ['a padded shared image', true, ' assets/hero.png ', 'assets/hero.png', false],
    ['a renamed file', false, 'assets/desktop.ini', 'assets/desktop.ini', false],
    ['a renamed shared file', true, 'assets/desktop.ini', 'assets/desktop.ini', false],
    ['a renamed file from a connected node', false, 'assets/desktop.ini', 'assets/desktop.ini', true],
  ] as const) {
    test(`lightweight ${setting} follows its first input through two exports: ${name}`, async t => {
      const { store, project, source, png, save } = await editFixture(t, shared, relativePath, file);
      await save(setting === 'mask'
        ? { imageMask: { ...mask, source: relativePath, ...(shared && { sourceProjectId: source.id }) } }
        : { imageExpand: { source: relativePath, picture } }, connected);
      let current = project;
      for (let round = 0; round < 2; round++) {
        const { buffer } = await exportProjectZip(store, current.id, { mode: 'lightweight' });
        if (shared && !round) await rm(source.rootDir, { recursive: true });
        await rm(current.rootDir, { recursive: true });
        const imported = await importProjectZip(store, buffer);
        current = imported.project;
        const [{ data }, upstream] = imported.canvas.nodes;
        const first = (connected ? upstream.data.outputAssets : data.inputAssets)![0];
        assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(current.id, first.relativePath)), png);
        const { resolvedMask, expandInput } = await editInputs(store, current.id, data, first);
        if (setting === 'mask') {
          assert.equal(data.imageMask?.source, first.relativePath);
          assert.deepEqual(await readFile(resolvedMask!.path), makeValidPng(0, 0, 0));
        } else {
          assert.deepEqual(expandInput?.expand, { source: first.relativePath, picture });
        }
      }
    });
  }
}

for (const [name, shared, relativePath] of [
  ['padded', false, ' assets/hero.png '], ['shared', true, 'assets/hero.png'], ['renamed', false, 'assets/desktop.ini'],
] as const) {
  test(`lightweight exports keep rejecting edit sources that never matched a ${name} first input`, async t => {
    const { store, project, save } = await editFixture(t, shared, relativePath, relativePath.trim());
    const source = 'assets/other.png';
    await writeFile(path.join(project.rootDir, source), makeValidPng(255, 0, 0));
    await save({ imageMask: { ...mask, source }, imageExpand: { source, picture } });
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    assert.equal((await JSZip.loadAsync(buffer)).file(/\/other\.png$/).length, 0);
    const { project: { id }, canvas: { nodes: [{ data }] } } = await importProjectZip(store, buffer);
    assert.equal(data.imageExpand?.source, source);
    await assert.rejects(editInputs(store, id, data, data.inputAssets![0]), /reattach the PNG mask/);
    const { expandInput } = await editInputs(store, id, { ...data, imageMask: undefined }, data.inputAssets![0]);
    assert.equal(expandInput, undefined);
  });
}

test('a mask drawn for another project\'s image does not attach to a local file with the same path', async t => {
  const { store, project, ref, save } = await editFixture(t, false, 'assets/hero.png');
  const { project: other } = await store.createProject({ name: 'Other' });
  await writeFile(path.join(other.rootDir, ref.relativePath), makeValidPng(255, 0, 0));
  await save({ imageMask: { ...mask, source: ref.relativePath, sourceProjectId: other.id } });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const { project: { id }, canvas: { nodes: [{ data }] } } = await importProjectZip(store, buffer);
  await assert.rejects(editInputs(store, id, data, data.inputAssets![0]), /reattach the PNG mask/);
});

test('a mask for a missing shared image does not attach to a local file with the same path', async t => {
  const { store, project, canvas } = await fixture(t);
  const { project: other } = await store.createProject({ name: 'Other' });
  const relativePath = 'assets/hero.png';
  await writeFile(path.join(project.rootDir, relativePath), makeValidPng(255, 0, 0));
  await writeFile(path.join(project.rootDir, mask.relativePath), makeValidPng(0, 0, 0));
  const local: AssetRef = { id: 'hero', name: 'Hero', kind: 'image', relativePath, createdAt: project.createdAt };
  await store.updateCanvas(project.id, canvas.id, { nodes: [{ id: 'edit', type: 'image', position: { x: 0, y: 0 }, data: {
    label: 'Edit', nodeType: 'image', status: 'idle', providerId: 'relay', model: 'edit', mode: 'image-to-image',
    inputAssets: [{ ...local, sourceProjectId: other.id }, local],
    imageMask: { ...mask, source: relativePath, sourceProjectId: other.id },
  } }] });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const { project: { id }, canvas: { nodes: [{ data }] } } = await importProjectZip(store, buffer);
  await assert.rejects(editInputs(store, id, data, local), /reattach the PNG mask/);
});

for (const edges of [{}, [null]]) {
  test('malformed edges do not stop an export with edit settings: ' + JSON.stringify(edges), async t => {
    const { store, project, save } = await editFixture(t, false, 'assets/desktop.ini');
    await save({ imageExpand: { source: 'assets/desktop.ini', picture } });
    const file = path.join(project.rootDir, project.canvases![0].file);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), edges }));
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const { data } = (await importProjectZip(store, buffer)).canvas.nodes[0];
    assert.equal(data.imageExpand?.source, data.inputAssets![0].relativePath);
  });
}
