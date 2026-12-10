import { describe, expect, it } from 'vitest';
import { AGENT_MODES_READY } from './modes.js';

describe('AGENT_MODES_READY', () => {
  it('contains reads and session, but not own in this release', () => {
    expect(AGENT_MODES_READY).toEqual(['reads', 'session']);
  });
});
