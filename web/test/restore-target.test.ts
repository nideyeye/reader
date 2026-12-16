import { describe, expect, it } from 'vitest';
import { chooseRestoreTarget } from '../src/ui/restore-target.ts';

describe('chooseRestoreTarget', () => {
  it('local ahead opens locally without dialog', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.9, updatedAt: 2 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    );
    expect(d.target!.locator).toBe('l1');
    expect(d.askUser).toBe(false);
  });

  it('server ahead asks user', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.23, updatedAt: 2 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    );
    expect(d.target!.percentage).toBe(0.8);
    expect(d.askUser).toBe(true);
  });

  it('no candidates opens page one', () => {
    expect(chooseRestoreTarget(undefined, undefined, undefined).target).toBeNull();
  });

  it('no dialog when gap within epsilon', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.798, updatedAt: 2 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
    );
    expect(d.askUser).toBe(false);
  });

  it('furthest wins over current when another device read ahead', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.23, updatedAt: 2 },
      { locator: 'l2', percentage: 0.5, updatedAt: 1 },
      { locator: 'l3', percentage: 0.8, updatedAt: 1 },
    );
    expect(d.target!.locator).toBe('l3');
    expect(d.askUser).toBe(true);
  });

  it('ties break by the newer updatedAt', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.8, updatedAt: 3 },
      { locator: 'l2', percentage: 0.8, updatedAt: 1 },
      { locator: 'l3', percentage: 0.8, updatedAt: 2 },
    );
    expect(d.target!.locator).toBe('l1');
    expect(d.askUser).toBe(false);
  });

  it('local behind without a furthest record still asks', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0.1, updatedAt: 3 },
      { locator: 'l2', percentage: 0.9, updatedAt: 2 },
      undefined,
    );
    expect(d.target!.locator).toBe('l2');
    expect(d.askUser).toBe(true);
  });

  it('a device still at the start follows the server without a question', () => {
    const d = chooseRestoreTarget(
      { locator: 'l1', percentage: 0, updatedAt: 30 },
      { locator: 'l2', percentage: 0.5, updatedAt: 20 },
      undefined,
    );
    expect(d.target!.percentage).toBe(0.5);
    expect(d.askUser).toBe(false);
  });
});
