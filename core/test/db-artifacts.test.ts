import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GENERAL_AGENT_ID, Store } from '../src/db.ts';
import { ArtifactStore } from '../src/db-artifacts.ts';

let store: Store;
let a: ArtifactStore;
beforeEach(() => {
  store = new Store(':memory:');
  a = new ArtifactStore(store);
});
afterEach(() => store.close());

const html = (t: string) => `<!doctype html><h1>${t}</h1>`;

describe('artifacts', () => {
  it('creates, lists without html, updates with versions and reverts', () => {
    const x = a.createArtifact({ agentId: GENERAL_AGENT_ID, title: 'Tracker', html: html('v1') });
    expect(x).toMatchObject({ title: 'Tracker', html: html('v1'), versions: 0 });
    expect(a.listArtifacts()).toEqual([expect.not.objectContaining({ html: expect.anything() })]);
    expect(a.listArtifacts()[0]).toMatchObject({ id: x.id, title: 'Tracker', agentId: GENERAL_AGENT_ID });
    a.updateArtifact(x.id, html('v2'), 'Study tracker');
    expect(a.getArtifact(x.id)).toMatchObject({ title: 'Study tracker', html: html('v2'), versions: 1 });
    expect(a.revertArtifact(x.id)).toBe(true);
    expect(a.getArtifact(x.id)).toMatchObject({ title: 'Tracker', html: html('v1'), versions: 0 });
    expect(a.revertArtifact(x.id)).toBe(false);
  });

  it('keeps at most 20 old versions', () => {
    const x = a.createArtifact({ agentId: null, title: 'T', html: html('0') });
    for (let i = 1; i <= 25; i++) a.updateArtifact(x.id, html(String(i)));
    expect(a.getArtifact(x.id)!.versions).toBe(20);
  });

  it('edits by find and replace, refusing missing or repeated text', () => {
    const x = a.createArtifact({ agentId: null, title: 'T', html: '<p>a</p><p>a</p><b>z</b>' });
    expect(a.editArtifact(x.id, 'zz', 'y')).toBe('missing');
    expect(a.editArtifact(x.id, '<p>a</p>', '<p>b</p>')).toBe('ambiguous');
    expect(a.getArtifact(x.id)!.versions).toBe(0);
    expect(a.editArtifact(x.id, '<b>z</b>', '<b>y</b>')).toBe('ok');
    expect(a.getArtifact(x.id)).toMatchObject({ html: '<p>a</p><p>a</p><b>y</b>', versions: 1 });
    expect(a.editArtifact('nope', 'a', 'b')).toBe('not_found');
  });

  it('refuses html that is too large', () => {
    expect(() => a.createArtifact({ agentId: null, title: 'T', html: 'x'.repeat(500_001) })).toThrow(/too large/);
  });

  it('keeps private data per artifact, with limits, and deletes it with the artifact', () => {
    const x = a.createArtifact({ agentId: null, title: 'T', html: 'h' });
    const y = a.createArtifact({ agentId: null, title: 'U', html: 'h' });
    a.setData(x.id, 'ticks', [1, 2]);
    a.setData(y.id, 'ticks', ['other']);
    expect(a.getData(x.id, 'ticks')).toEqual([1, 2]);
    expect(a.getData(x.id, 'missing')).toBeNull();
    expect(a.allData(x.id)).toEqual({ ticks: [1, 2] });
    a.removeData(x.id, 'ticks');
    expect(a.allData(x.id)).toEqual({});
    expect(() => a.setData(x.id, 'k'.repeat(201), 1)).toThrow(/key/);
    expect(() => a.setData(x.id, 'big', 'x'.repeat(100_001))).toThrow(/100 KB/);
    for (let i = 0; i < 10; i++) a.setData(x.id, `k${i}`, 'x'.repeat(99_000));
    expect(() => a.setData(x.id, 'k10', 'x'.repeat(99_000))).toThrow(/1 MB/);
    a.setData(x.id, 'k0', 'small'); // replacing a value frees its space
    expect(() => a.setData('nope', 'k', 1)).toThrow(/not found/);
    a.updateArtifact(x.id, 'h2');
    expect(a.deleteArtifact(x.id)).toBe(true);
    expect(a.getArtifact(x.id)).toBeUndefined();
    expect(store.db.prepare('SELECT count(*) AS n FROM artifact_data WHERE artifact_id = ?').get(x.id)).toEqual({ n: 0 });
    expect(store.db.prepare('SELECT count(*) AS n FROM artifact_versions WHERE artifact_id = ?').get(x.id)).toEqual({ n: 0 });
    expect(a.allData(y.id)).toEqual({ ticks: ['other'] });
  });

  it('messages carry artifact cards', () => {
    const conv = store.threadFor(GENERAL_AGENT_ID);
    const m = store.addMessage({ conversationId: conv.id, role: 'assistant', content: 'Here', artifacts: [{ id: 'a1', title: 'Tracker' }] });
    expect(m.artifacts).toEqual([{ id: 'a1', title: 'Tracker' }]);
    expect(store.pageMessages(conv.id).messages[0].artifacts).toEqual([{ id: 'a1', title: 'Tracker' }]);
  });
});
