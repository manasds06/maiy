import { describe, expect, it } from 'vitest';
import { partialString } from '../src/partial-json.ts';

describe('partialString', () => {
  it('reads a finished field', () => {
    expect(partialString('{"title":"T","html":"<p>hi</p>"}', 'html')).toBe('<p>hi</p>');
    expect(partialString('{"title":"T","html":"<p>hi</p>"}', 'title')).toBe('T');
  });

  it('reads a field that is still being written', () => {
    expect(partialString('{"title":"T","html":"<div class=\\"a', 'html')).toBe('<div class="a');
    expect(partialString('{"title":"T","ht', 'html')).toBeUndefined();
    expect(partialString('{"title":"T","html":', 'html')).toBeUndefined();
    expect(partialString('{"title":"T","html":"', 'html')).toBe('');
  });

  it('never splits an escape that has only partly arrived', () => {
    expect(partialString('{"html":"a\\', 'html')).toBe('a');
    expect(partialString('{"html":"a\\u00', 'html')).toBe('a');
    expect(partialString('{"html":"a\\u00e9b', 'html')).toBe('aéb');
    expect(partialString('{"html":"x\\ny\\t\\\\z\\/', 'html')).toBe('x\ny\t\\z/');
  });

  it('only matches the field itself, not text inside another value', () => {
    const json = '{"title":"my \\"html\\": \\"oops","html":"<b>real</b>"}';
    expect(partialString(json, 'html')).toBe('<b>real</b>');
    expect(partialString('{"meta":{"html":"inner"},"html":"outer"}', 'html')).toBe('outer');
    expect(partialString('{"n":12,"ok":true,"html":"x"}', 'html')).toBe('x');
  });

  it('is calm about garbage', () => {
    expect(partialString('', 'html')).toBeUndefined();
    expect(partialString('nonsense', 'html')).toBeUndefined();
    expect(partialString('{"html":123}', 'html')).toBeUndefined();
  });
});
