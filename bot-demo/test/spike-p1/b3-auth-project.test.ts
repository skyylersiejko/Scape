// B3 (PLAN §5.2, AGENT-RULES): an app config with projectId demo-scape-p1-spike
// signs up users. In which Auth project do they land, and can an agent find and
// delete exactly its own again by email?
import { afterAll, describe, expect, it } from 'vitest';
import { createUserWithEmailAndPassword, signInWithEmailAndPassword } from 'firebase/auth';
import { AUTH_EMU, DB_EMU, PASSWORD, PROJECT, authAdmin, closeAll, deleteTrackedUsers, newEmail, nsFor, realClient, track } from './helpers';

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('B3 where Auth users land', () => {
  const find = async (project: string, email: string): Promise<string[]> => {
    const res = await authAdmin(project, 'lookup', { email: [email] });
    expect(res.ok).toBe(true);
    return (((await res.json()) as { users?: Array<{ localId: string }> }).users ?? []).map((u) => u.localId);
  };

  it('they land in demo-scape whatever projectId the app has; lookup by email and delete by uid remove just that one', async () => {
    const c = realClient(nsFor('b3'), 'b3');
    const [mine, other] = [newEmail(), newEmail()];
    const { user: u1 } = await createUserWithEmailAndPassword(c.auth, mine, PASSWORD);
    const aud1 = await track(u1);
    const { user: u2 } = await createUserWithEmailAndPassword(c.auth, other, PASSWORD);
    const aud2 = await track(u2);
    expect(c.app.options.projectId).toBe(PROJECT);
    expect([aud1, aud2]).toEqual(['demo-scape', 'demo-scape']);
    console.log(`[B3] app projectId ${c.app.options.projectId}; token aud ${aud1}; found in demo-scape: ${(await find('demo-scape', mine)).length}, in ${PROJECT}: ${(await find(PROJECT, mine)).length}`);
    expect(await find('demo-scape', mine)).toEqual([u1.uid]);
    expect(await find(PROJECT, mine)).toEqual([]);
    // Deleting through the app's own project id does nothing there.
    expect((await authAdmin(PROJECT, 'delete', { localId: u1.uid })).ok).toBe(false);
    expect(await find('demo-scape', mine)).toEqual([u1.uid]);
    // Cleanup by email, then by uid, in demo-scape.
    const [found] = await find('demo-scape', mine);
    expect((await authAdmin('demo-scape', 'delete', { localId: found })).ok).toBe(true);
    expect([await find('demo-scape', mine), await find('demo-scape', other)]).toEqual([[], [u2.uid]]);
    await expect(signInWithEmailAndPassword(c.auth, mine, PASSWORD)).rejects.toThrow(/user-not-found|invalid-credential|invalid-login-credentials/i);
  }, 20_000);
});
