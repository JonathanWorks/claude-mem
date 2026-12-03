import { describe, expect, it } from 'bun:test';
import { isLocalEndpointUrl, isLocalObserverBackend } from '../../src/shared/local-endpoint.js';

describe('isLocalObserverBackend', () => {
  it('is true for a local/ model whatever the endpoint', () => {
    expect(isLocalObserverBackend('local/memory', undefined)).toBe(true);
    expect(isLocalObserverBackend('local/memory', 'https://router.example.com')).toBe(true);
    expect(isLocalObserverBackend('local/memory', 'http://100.64.0.7:8002')).toBe(true);
  });

  it('is true for a local endpoint whatever the model', () => {
    expect(isLocalObserverBackend('claude-sonnet-4-5', 'http://127.0.0.1:8002')).toBe(true);
    expect(isLocalObserverBackend('claude-sonnet-4-5', 'http://192.168.1.8:8002')).toBe(true);
    expect(isLocalObserverBackend('claude-sonnet-4-5', 'http://localhost:8002')).toBe(true);
  });

  it('is false for a hosted model on a hosted or unset endpoint', () => {
    expect(isLocalObserverBackend('claude-sonnet-4-5', undefined)).toBe(false);
    expect(isLocalObserverBackend('claude-sonnet-4-5', 'https://api.anthropic.com')).toBe(false);
    expect(isLocalObserverBackend(undefined, undefined)).toBe(false);
    expect(isLocalObserverBackend('claude-sonnet-4-5', 'not a url')).toBe(false);
  });

  it('does not take a model that merely contains local for a local one', () => {
    expect(isLocalObserverBackend('vendor/local/model', 'https://api.example.com')).toBe(false);
  });
});

describe('isLocalEndpointUrl', () => {
  it('stays the single predicate behind both checks', () => {
    expect(isLocalEndpointUrl('http://10.0.0.5')).toBe(true);
    expect(isLocalEndpointUrl('https://api.openai.com/v1')).toBe(false);
  });
});
