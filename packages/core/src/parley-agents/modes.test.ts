import { describe, expect, it } from 'vitest';
import { AGENT_MODES_READY } from './modes.js';

describe('AGENT_MODES_READY', () => {
  it('contains all three modes once own is enabled', () => {
    expect(AGENT_MODES_READY).toEqual(['reads', 'session', 'own']);
  });
});
