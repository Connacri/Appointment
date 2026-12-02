import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const lockManager = readFileSync(new URL('../src/locks/lockManager.ts', import.meta.url), 'utf8');
const inspector = readFileSync(new URL('../src/components/IndexedDbInspectorModal.tsx', import.meta.url), 'utf8');

function section(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  assert.notEqual(startIndex, -1, `missing section start: ${start}`);
  const endIndex = source.indexOf(end, startIndex);
  assert.notEqual(endIndex, -1, `missing section end: ${end}`);
  return source.slice(startIndex, endIndex);
}

test('CardLock import validates and resolves the old hotel identity before committing', () => {
  const apply = section(
    lockManager,
    '  public async importMdbSnapshot(snapshot: MdbSnapshot): Promise<MdbSnapshot> {',
    '  public getMdbSnapshot(): MdbSnapshot | null {',
  );
  const structuralValidation = apply.indexOf('if (snapshot.buildings.length === 0 && snapshot.rooms.length === 0)');
  const previousSnapshot = apply.indexOf('const previousSnapshot = this.mdbSnapshot;');
  const identityDecision = apply.indexOf('const decision = resolveCardLockImport({');
  const refusal = apply.indexOf('if (decision.blocked)');
  const commit = apply.indexOf('this.mdbSnapshot = snapshot;');

  assert.ok(structuralValidation >= 0, 'empty source must be rejected before commit');
  assert.ok(previousSnapshot > structuralValidation, 'the current hotel identity must be captured after source validation');
  assert.ok(identityDecision > previousSnapshot, 'the identity guard must use the captured current hotel');
  assert.ok(refusal > identityDecision, 'a refused import must be rejected before mutation');
  assert.ok(commit > refusal, 'active state must change only after all refusal checks pass');
});

test('CardLock MDB preview does not mutate active state or persistence', () => {
  const preview = section(
    lockManager,
    '  public async previewMdb(file: File): Promise<MdbSnapshot> {',
    '  public async importMdb(file: File): Promise<MdbSnapshot> {',
  );

  assert.match(preview, /parseCardLockMdb\(data, file\.name\)/);
  assert.doesNotMatch(preview, /this\.mdbSnapshot|this\.issuedCards|localStorage\.(?:setItem|removeItem)|saveMdbSnapshot|saveIssuedCards/);
});

test('the data inspector commits a previewed MDB only after explicit confirmation', () => {
  const previewIndex = inspector.indexOf('lockManager.previewMdb(file)');
  const confirmationIndex = inspector.indexOf('const importNow = window.confirm', previewIndex);
  const commitIndex = inspector.indexOf('await lockManager.importMdbSnapshot(snapshot)', confirmationIndex);
  const confirmationBlockStart = inspector.lastIndexOf('if (importNow)', commitIndex);

  assert.ok(previewIndex >= 0, 'inspector must use the read-only preview API');
  assert.ok(confirmationIndex > previewIndex, 'user confirmation must follow the preview');
  assert.ok(commitIndex > confirmationIndex, 'snapshot commit must follow confirmation');
  assert.ok(confirmationBlockStart > confirmationIndex, 'snapshot commit must be inside the confirmation branch');
});
