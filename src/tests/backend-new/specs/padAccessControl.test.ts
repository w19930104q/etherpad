import {describe, it, expect, beforeEach} from 'vitest';
import * as pac from '../../../node/utils/PadAccessControl';

const N_DOCS = 100000;

describe('PadAccessControl core', () => {
  beforeEach(() => {
    pac.resetStoreForTests();
    pac.setGrantSecretForTests('unit-test-secret');
  });

  it('leaves uncontrolled documents open with an indefinitely valid link', () => {
    const decision = pac.checkAccess('never_configured', 'whatever');
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe('no_policy');
    expect(decision.accessStatus).toBe('grant');
    expect(pac.getAccessStatus('never_configured').controlled).toBe(false);
  });

  it('accepts the correct password and rejects missing/wrong credentials', () => {
    pac.setPolicy('doc1', {password: 'reviewer-pw'});
    expect(pac.checkAccess('doc1', 'reviewer-pw').allowed).toBe(true);
    expect(pac.checkAccess('doc1', 'reviewer-pw').authenticatedBy).toBe('password');

    const wrong = pac.checkAccess('doc1', 'bad');
    expect(wrong.allowed).toBe(false);
    expect(wrong.reason).toBe('wrong_password');
    expect(wrong.accessStatus).toBe('deny');

    const missing = pac.checkAccess('doc1');
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toBe('missing_credentials');
  });

  it('explicitly denies expired policies at the effective moment', () => {
    const now = 1_000_000_000_000;
    pac.setPolicy('doc-exp', {password: 'pw', expiresAt: now + 60_000, now});
    expect(pac.checkAccess('doc-exp', {password: 'pw', now: now + 59_999}).allowed).toBe(true);
    const atDeadline = pac.checkAccess('doc-exp', {password: 'pw', now: now + 60_000});
    expect(atDeadline.allowed).toBe(false);
    expect(atDeadline.reason).toBe('expired');
    const after = pac.checkAccess('doc-exp', {password: 'pw', now: now + 60_001});
    expect(after.reason).toBe('expired');
    // Expiry can be extended; the new deadline is judged on the next check.
    pac.setPolicy('doc-exp', {expiresAt: now + 120_000, now: now + 60_001});
    expect(pac.checkAccess('doc-exp', {password: 'pw', now: now + 60_001}).allowed).toBe(true);
  });

  it('applies password rotation immediately and bumps the revision', () => {
    const first = pac.setPolicy('doc-rot', {password: 'old'});
    expect(first.revision).toBe(1);
    const token = pac.createGrantToken('doc-rot', first.revision, first.expiresAt);

    const second = pac.setPolicy('doc-rot', {password: 'new'});
    expect(second.revision).toBe(2);
    expect(pac.checkAccess('doc-rot', 'old').reason).toBe('wrong_password');
    expect(pac.checkAccess('doc-rot', 'new').allowed).toBe(true);
    // A grant minted for revision 1 must not survive the rotation.
    expect(pac.checkAccess('doc-rot', {grant: token}).reason).toBe('invalid_grant');
    // A fresh grant for revision 2 works.
    const token2 = pac.createGrantToken('doc-rot', second.revision, second.expiresAt);
    expect(pac.checkAccess('doc-rot', {grant: token2}).allowed).toBe(true);
  });

  it('clears a policy so the original link is open again', () => {
    pac.setPolicy('doc-clear', {password: 'pw'});
    expect(pac.clearPolicy('doc-clear')).toBe(true);
    expect(pac.checkAccess('doc-clear').reason).toBe('no_policy');
    expect(pac.clearPolicy('doc-clear')).toBe(false);
  });

  it('never exposes the password in the safe status', () => {
    pac.setPolicy('doc-secret', {password: 'super-secret-value'});
    const status = pac.getAccessStatus('doc-secret');
    expect(status.hasPassword).toBe(true);
    expect(JSON.stringify(status)).not.toContain('super-secret-value');
  });

  it('parses epoch-second and ISO expiry inputs', () => {
    const now = Date.now();
    const sec = pac.normalizeExpiresAt(Math.floor(now / 1000), now);
    expect(sec).not.toBeNull();
    expect(Math.abs((sec as number) - Math.floor(now / 1000) * 1000)).toBeLessThan(1000);
    const iso = pac.normalizeExpiresAt(new Date(now + 5000).toISOString(), now);
    expect(iso).not.toBeNull();
    expect(Math.abs((iso as number) - (now + 5000))).toBeLessThan(100);
    expect(pac.normalizeExpiresAt(null, now)).toBeNull();
  });

  it('keeps password and expiry fields consistent under concurrent updates and checks', async () => {
    const padId = 'doc-concurrent';
    pac.setPolicy(padId, {password: 'pw-0'});
    const revisionPasswords = new Map<number, string>([[1, 'pw-0']]);
    let writerDone = false;
    let readerErrors = 0;
    let allowedChecks = 0;

    const writer = (async () => {
      for (let r = 1; r <= 300; r++) {
        const pw = `pw-${r}`;
        const snapshot = pac.setPolicy(padId, {password: pw});
        revisionPasswords.set(snapshot.revision, pw);
        // Yield to the reader frequently so updates overlap with checks.
        if (r % 3 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
      writerDone = true;
    })();

    const reader = (async () => {
      for (let i = 0; i < 3000; i++) {
        const rev = 1 + (i % 301);
        const candidate = revisionPasswords.get(rev) ?? 'pw-0';
        const decision = pac.checkAccess(padId, candidate);
        if (decision.allowed && decision.authenticatedBy === 'password') {
          allowedChecks++;
          // Linearizability invariant: the verdict's revision is the exact
          // snapshot the password was compared against, so the presented
          // password must equal that revision's password.
          if (revisionPasswords.get(decision.revision!) !== candidate) readerErrors++;
        }
        if (i % 7 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    await Promise.all([writer, reader]);
    expect(writerDone).toBe(true);
    expect(readerErrors).toBe(0);
    expect(allowedChecks).toBeGreaterThan(0);
    // After the storm, the final revision is authoritative.
    const finalStatus = pac.getAccessStatus(padId);
    expect(finalStatus.revision).toBe(301);
    expect(pac.checkAccess(padId, 'pw-300').allowed).toBe(true);
    expect(pac.checkAccess(padId, 'pw-299').reason).toBe('wrong_password');
  });

  it('keeps the 100k controlled-document validation overhead within 2x', () => {
    for (let i = 0; i < N_DOCS; i++) {
      pac.setPolicy(`perf-doc-${i}`, {password: `password-${i}`});
    }
    const ids = Array.from({length: N_DOCS}, (_, i) => `perf-doc-${i}`);
    const uncontrolledIds = Array.from({length: N_DOCS}, (_, i) => `perf-open-${i}`);
    const passwordFor = (i: number) => `password-${i}`;

    const median = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const time = (fn: () => void, rounds = 5): number[] => {
      fn(); // warmup
      const samples: number[] = [];
      for (let r = 0; r < rounds; r++) {
        const start = performance.now();
        fn();
        samples.push(performance.now() - start);
      }
      return samples;
    };

    // Baseline: the same checkAccess call on 100k documents that have no
    // policy (the pre-feature behaviour: lookup miss -> open). This isolates
    // the cost added by loading and verifying a controlled document.
    const baselineSamples = time(() => {
      for (let i = 0; i < N_DOCS; i++) {
        const decision = pac.checkAccess(uncontrolledIds[i]);
        if (!decision.allowed || decision.reason !== 'no_policy') throw new Error('baseline changed');
      }
    });
    // Reference floor: a bare O(1) index lookup. Reported for visibility.
    const lookupSamples = time(() => {
      for (let i = 0; i < N_DOCS; i++) {
        if (pac.getPolicy(ids[i]) == null) throw new Error('missing seed');
      }
    });
    const controlledSamples = time(() => {
      for (let i = 0; i < N_DOCS; i++) {
        const decision = pac.checkAccess(ids[i], passwordFor(i));
        if (!decision.allowed) throw new Error(`check failed for ${ids[i]}: ${decision.reason}`);
      }
    });

    const baseline = median(baselineSamples);
    const controlled = median(controlledSamples);
    const ratio = controlled / baseline;
    const lookupRatio = controlled / median(lookupSamples);
    // eslint-disable-next-line no-console
    console.log(`[padAccess perf] N=${N_DOCS} open-check=${baseline.toFixed(2)}ms ` +
        `controlled=${controlled.toFixed(2)}ms overheadRatio=${ratio.toFixed(2)} ` +
        `vsBareLookup=${lookupRatio.toFixed(2)}`);
    expect(controlled).toBeLessThan(2000); // absolute guard against pathology
    expect(ratio).toBeLessThanOrEqual(2);
  }, 60000);
});
